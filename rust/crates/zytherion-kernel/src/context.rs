#![forbid(unsafe_code)]

use std::any::Any;
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use serde_json::Value;

use crate::error::KernelError;
use crate::events::{EventFilter, EventOptions, EventsService, ListenerFn, ListenerHandle, WaterfallFn};
use crate::fiber::{Disposer, FiberHandle, FiberId, FiberInner, FiberState};
use crate::plugin::{InjectSpec, Plugin};

/// Unique scope isolation symbol mirroring JS `Symbol(name)` in Cordis `Context.isolate`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct IsolateLabel(pub u64);

/// Generic caller scope key (`Agent`, `Preset`, or global scope).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ScopeKey(pub String);

struct ServiceSlot {
    fiber_id: FiberId,
    label: IsolateLabel,
    instance: Arc<dyn Any + Send + Sync>,
}

struct RegisteredFiberRecord {
    handle: FiberHandle,
    parent_ctx: Context,
    plugin: Arc<dyn Plugin>,
    config: Value,
    inject: InjectSpec,
}

struct KernelRuntime {
    next_id: AtomicU64,
    next_scope_label: AtomicU64,
    services: Mutex<HashMap<(String, IsolateLabel), ServiceSlot>>,
    fibers: Mutex<HashMap<FiberId, RegisteredFiberRecord>>,
    events: EventsService,
}

impl KernelRuntime {
    fn new() -> Self {
        Self {
            next_id: AtomicU64::new(2), // 1 reserved for root fiber
            next_scope_label: AtomicU64::new(1),
            services: Mutex::new(HashMap::new()),
            fibers: Mutex::new(HashMap::new()),
            events: EventsService::new(),
        }
    }

    fn alloc_fiber_id(&self) -> FiberId {
        FiberId(self.next_id.fetch_add(1, Ordering::SeqCst))
    }

    fn alloc_isolate_label(&self) -> IsolateLabel {
        IsolateLabel(self.next_scope_label.fetch_add(1, Ordering::SeqCst))
    }
}

/// Cordis-faithful dependency container, service locator, isolation realm,
/// intercept stack, and reversible effect owner.
#[derive(Clone)]
pub struct Context {
    runtime: Arc<KernelRuntime>,
    fiber: FiberHandle,
    isolate_map: BTreeMap<String, IsolateLabel>,
    intercept_stack: Vec<BTreeMap<String, Value>>,
    inject_metadata: BTreeMap<String, Value>,
    scope_key: Option<ScopeKey>,
}

impl Context {
    /// Create the root Cordis `Context`.
    pub fn root() -> Self {
        let runtime = Arc::new(KernelRuntime::new());
        let root_fiber = FiberHandle {
            inner: Arc::new(FiberInner::new(FiberId(1), "root", FiberState::Active)),
        };
        Self {
            runtime,
            fiber: root_fiber,
            isolate_map: BTreeMap::new(),
            intercept_stack: Vec::new(),
            inject_metadata: BTreeMap::new(),
            scope_key: None,
        }
    }

    pub fn fiber(&self) -> &FiberHandle {
        &self.fiber
    }

    pub fn events(&self) -> &EventsService {
        &self.runtime.events
    }

    pub fn scope_key(&self) -> Option<&ScopeKey> {
        self.scope_key.as_ref()
    }

    /// Derive a child context carrying an optional `ScopeKey` (e.g. an Agent scope).
    pub fn with_scope(&self, key: ScopeKey) -> Self {
        let mut next = self.clone();
        next.scope_key = Some(key);
        next
    }

    /// Return the effective isolation label for `service_name` (`IsolateLabel(0)` = global root scope).
    pub fn isolate_label_of(&self, service_name: &str) -> IsolateLabel {
        self.isolate_map
            .get(service_name)
            .copied()
            .unwrap_or(IsolateLabel(0))
    }

    /// Create a child context with an independent service scope for `service_name` (`ctx.isolate()`).
    pub fn isolate(&self, service_name: impl Into<String>, label: Option<IsolateLabel>) -> Self {
        let mut next = self.clone();
        let lbl = label.unwrap_or_else(|| self.runtime.alloc_isolate_label());
        next.isolate_map.insert(service_name.into(), lbl);
        next
    }

    /// Attach intercept metadata merged in lowest-to-highest precedence order (`ctx.intercept()`).
    pub fn intercept(&self, service_name: impl Into<String>, config: Value) -> Self {
        let mut next = self.clone();
        let mut layer = BTreeMap::new();
        layer.insert(service_name.into(), config);
        next.intercept_stack.push(layer);
        next
    }

    /// Resolve merged intercept metadata for `service_name` (ancestor intercepts + injected metadata).
    pub fn resolve_intercept(&self, service_name: &str) -> Value {
        let mut merged = serde_json::Map::new();
        for layer in &self.intercept_stack {
            if let Some(Value::Object(obj)) = layer.get(service_name) {
                for (k, v) in obj {
                    merged.insert(k.clone(), v.clone());
                }
            }
        }
        if let Some(Value::Object(obj)) = self.inject_metadata.get(service_name) {
            for (k, v) in obj {
                merged.insert(k.clone(), v.clone());
            }
        }
        Value::Object(merged)
    }

    /// Context filter matching Cordis `[Context.filter]` isolation boundaries.
    pub fn isolation_filter(service_name: String) -> EventFilter {
        Arc::new(move |a: &Context, b: &Context| {
            a.isolate_label_of(&service_name) == b.isolate_label_of(&service_name)
        })
    }

    /// Register a reversible disposer on the owning fiber; automatically runs in LIFO order on unload.
    pub fn effect<F, Fut>(&self, label: impl Into<String>, disposer: F) -> u64
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.fiber
            .inner
            .push_disposer(label, Box::new(move || Box::pin(disposer())))
    }

    /// Provide a service onto this context's resolved scope and register its automatic removal effect.
    pub fn provide<T: Any + Send + Sync + 'static>(
        &self,
        name: impl Into<String>,
        instance: T,
    ) -> Result<Arc<T>, KernelError> {
        let name = name.into();
        let label = self.isolate_label_of(&name);
        let arc_inst = Arc::new(instance);
        {
            let mut guard = self.runtime.services.lock().expect("services mutex poisoned");
            let key = (name.clone(), label);
            if guard.contains_key(&key) {
                return Err(KernelError::DuplicateService(name));
            }
            guard.insert(
                key,
                ServiceSlot {
                    fiber_id: self.fiber.id(),
                    label,
                    instance: arc_inst.clone(),
                },
            );
        }
        let rt = self.runtime.clone();
        let svc_name = name.clone();
        let fid = self.fiber.id();
        self.effect(format!("ctx.provide(\"{svc_name}\")"), move || async move {
            {
                let mut guard = rt.services.lock().expect("services mutex poisoned");
                if let Some(slot) = guard.get(&(svc_name.clone(), label)) {
                    if slot.fiber_id == fid && slot.label == label {
                        guard.remove(&(svc_name.clone(), label));
                    }
                }
            }
            // Re-evaluate dependent fibers so any fiber relying on the removed service transitions cleanly
            reconcile_dependents(rt, &svc_name, label).await;
        });

        Ok(arc_inst)
    }

    /// Resolve a service from this context's isolated scope.
    pub fn get<T: Any + Send + Sync + 'static>(&self, name: &str) -> Result<Arc<T>, KernelError> {
        let label = self.isolate_label_of(name);
        let slot_inst = {
            let guard = self.runtime.services.lock().expect("services mutex poisoned");
            guard.get(&(name.to_string(), label)).map(|s| s.instance.clone())
        };
        let Some(inst) = slot_inst else {
            return Err(KernelError::ServiceUnavailable(name.to_string()));
        };
        inst.downcast::<T>()
            .map_err(|_| KernelError::ServiceUnavailable(name.to_string()))
    }

    /// Check if `name` is currently available in this context's isolated scope.
    pub fn has_service(&self, name: &str) -> bool {
        let label = self.isolate_label_of(name);
        let guard = self.runtime.services.lock().expect("services mutex poisoned");
        guard.contains_key(&(name.to_string(), label))
    }

    /// Register a listener owned by the current fiber; automatically disposed when fiber unloads.
    pub fn on<F, Fut>(&self, event: impl Into<String>, options: EventOptions, cb: F) -> ListenerHandle
    where
        F: Fn(Context, Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Option<Value>, KernelError>> + Send + 'static,
    {
        self.register_hook(event.into(), options, false, cb)
    }

    /// Single-shot listener owned by the current fiber.
    pub fn once<F, Fut>(&self, event: impl Into<String>, options: EventOptions, cb: F) -> ListenerHandle
    where
        F: Fn(Context, Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Option<Value>, KernelError>> + Send + 'static,
    {
        self.register_hook(event.into(), options, true, cb)
    }

    fn register_hook<F, Fut>(
        &self,
        event: String,
        options: EventOptions,
        once: bool,
        cb: F,
    ) -> ListenerHandle
    where
        F: Fn(Context, Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Option<Value>, KernelError>> + Send + 'static,
    {
        let wrapped: ListenerFn = Arc::new(move |c, v| Box::pin(cb(c, v)));
        let id = self.runtime.events.inner.add_listener(
            &event,
            self.fiber.id(),
            self.clone(),
            options,
            once,
            wrapped,
        );
        let bus = self.runtime.events.inner.clone();
        let ev_copy = event.clone();
        self.effect(format!("ctx.on(\"{ev_copy}\")"), move || async move {
            bus.remove_listener(&ev_copy, id);
        });
        ListenerHandle {
            id,
            event,
            bus: self.runtime.events.inner.clone(),
        }
    }

    /// Register a `waterfall` middleware owned by the current fiber.
    pub fn on_waterfall<F, Fut>(
        &self,
        event: impl Into<String>,
        options: EventOptions,
        cb: F,
    ) -> ListenerHandle
    where
        F: Fn(Context, Value, crate::events::WaterfallNext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, KernelError>> + Send + 'static,
    {
        let event = event.into();
        let wrapped: WaterfallFn = Arc::new(move |c, v, n| Box::pin(cb(c, v, n)));
        let id = self.runtime.events.inner.add_waterfall(
            &event,
            self.fiber.id(),
            self.clone(),
            options,
            wrapped,
        );
        let bus = self.runtime.events.inner.clone();
        let ev_copy = event.clone();
        self.effect(format!("ctx.on_waterfall(\"{ev_copy}\")"), move || async move {
            bus.remove_listener(&ev_copy, id);
        });
        ListenerHandle {
            id,
            event,
            bus: self.runtime.events.inner.clone(),
        }
    }

    /// Mount a plugin in the current context, checking dependencies, validating config,
    /// running `apply()`, rolling back partial effects on startup failure, and waking pending peers.
    pub fn plugin<P: Plugin>(
        &self,
        plugin: P,
        config: Value,
    ) -> Pin<Box<dyn Future<Output = Result<FiberHandle, KernelError>> + Send + '_>> {
        let plugin_arc: Arc<dyn Plugin> = Arc::new(plugin);
        Box::pin(async move { start_plugin_internal(self.clone(), plugin_arc, config).await })
    }

    /// Convenience `ctx.inject(deps, callback)` shorthand matching Cordis `Context.inject`.
    pub fn inject<F, Fut>(
        &self,
        deps: InjectSpec,
        name: impl Into<String>,
        callback: F,
    ) -> Pin<Box<dyn Future<Output = Result<FiberHandle, KernelError>> + Send + '_>>
    where
        F: Fn(Context, Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), KernelError>> + Send + 'static,
    {
        let desc = crate::plugin::PluginDescriptor::new(name).with_inject(deps);
        let p = crate::plugin::FnPlugin::new(desc, callback);
        self.plugin(p, Value::Null)
    }

    /// Dispose a running fiber and cleanly unwind all its effects in LIFO reverse order.
    pub async fn dispose_fiber(&self, fiber_id: FiberId) -> Result<(), KernelError> {
        dispose_fiber_internal(self.runtime.clone(), fiber_id, true).await
    }
}

fn deps_satisfied(ctx: &Context, inject: &InjectSpec) -> bool {
    inject.deps.keys().all(|svc| ctx.has_service(svc))
}

fn build_plugin_ctx(parent: &Context, fiber: FiberHandle, inject: &InjectSpec) -> Context {
    Context {
        runtime: parent.runtime.clone(),
        fiber,
        isolate_map: parent.isolate_map.clone(),
        intercept_stack: parent.intercept_stack.clone(),
        inject_metadata: inject.deps.clone(),
        scope_key: parent.scope_key.clone(),
    }
}

async fn start_plugin_internal(
    parent_ctx: Context,
    plugin: Arc<dyn Plugin>,
    config: Value,
) -> Result<FiberHandle, KernelError> {
    let desc = plugin.descriptor();
    plugin.validate_config(&config)?;

    let fiber_id = parent_ctx.runtime.alloc_fiber_id();
    let initial_state = if deps_satisfied(&parent_ctx, &desc.inject) {
        FiberState::Loading
    } else {
        FiberState::Pending
    };
    let handle = FiberHandle {
        inner: Arc::new(FiberInner::new(fiber_id, desc.name.clone(), initial_state)),
    };

    {
        let mut guard = parent_ctx.runtime.fibers.lock().expect("fibers mutex poisoned");
        guard.insert(
            fiber_id,
            RegisteredFiberRecord {
                handle: handle.clone(),
                parent_ctx: parent_ctx.clone(),
                plugin: plugin.clone(),
                config: config.clone(),
                inject: desc.inject.clone(),
            },
        );
    }

    if initial_state == FiberState::Loading {
        run_fiber_activation(parent_ctx.runtime.clone(), fiber_id).await?;
    }

    Ok(handle)
}

fn run_fiber_activation(
    rt: Arc<KernelRuntime>,
    fiber_id: FiberId,
) -> Pin<Box<dyn Future<Output = Result<(), KernelError>> + Send>> {
    Box::pin(async move {
        let (handle, parent_ctx, plugin, config, inject) = {
            let guard = rt.fibers.lock().expect("fibers mutex poisoned");
            let Some(rec) = guard.get(&fiber_id) else {
                return Err(KernelError::FiberDisposed(fiber_id.0));
            };
            (
                rec.handle.clone(),
                rec.parent_ctx.clone(),
                rec.plugin.clone(),
                rec.config.clone(),
                rec.inject.clone(),
            )
        };

        {
            let mut st = handle.inner.state.write().await;
            if *st == FiberState::Disposed {
                return Err(KernelError::FiberDisposed(fiber_id.0));
            }
            *st = FiberState::Loading;
        }

        let plugin_ctx = build_plugin_ctx(&parent_ctx, handle.clone(), &inject);
        match plugin.apply(plugin_ctx, config).await {
            Ok(()) => {
                {
                    let mut st = handle.inner.state.write().await;
                    *st = FiberState::Active;
                }
                // Check if newly provided services wake any Pending sibling fibers
                wake_pending_fibers(rt).await;
                Ok(())
            }
            Err(err) => {
                {
                    let mut st = handle.inner.state.write().await;
                    *st = FiberState::Failed;
                }
                // Roll back any partial effects registered before error
                handle.inner.unwind_effects().await;
                Err(err)
            }
        }
    })
}

async fn wake_pending_fibers(rt: Arc<KernelRuntime>) {
    let candidates: Vec<(FiberId, Context, InjectSpec, FiberHandle)> = {
        let guard = rt.fibers.lock().expect("fibers mutex poisoned");
        guard
            .iter()
            .map(|(id, r)| (*id, r.parent_ctx.clone(), r.inject.clone(), r.handle.clone()))
            .collect()
    };
    for (fid, parent_ctx, inject, handle) in candidates {
        let is_pending = *handle.inner.state.read().await == FiberState::Pending;
        if is_pending && deps_satisfied(&parent_ctx, &inject) {
            if let Err(err) = run_fiber_activation(rt.clone(), fid).await {
                tracing::warn!(fiber = %fid, error = %err, "pending fiber failed activation");
            }
        }
    }
}

fn reconcile_dependents(
    rt: Arc<KernelRuntime>,
    removed_service: &str,
    removed_label: IsolateLabel,
) -> Pin<Box<dyn Future<Output = ()> + Send>> {
    let svc = removed_service.to_string();
    Box::pin(async move {
        let dependents: Vec<FiberId> = {
            let guard = rt.fibers.lock().expect("fibers mutex poisoned");
            guard
                .iter()
                .filter(|(_, r)| {
                    r.inject.deps.contains_key(&svc)
                        && r.parent_ctx.isolate_label_of(&svc) == removed_label
                })
                .map(|(id, _)| *id)
                .collect()
        };
        for fid in dependents {
            let _ = dispose_fiber_internal(rt.clone(), fid, false).await;
        }
    })
}

fn dispose_fiber_internal(
    rt: Arc<KernelRuntime>,
    fiber_id: FiberId,
    permanent: bool,
) -> Pin<Box<dyn Future<Output = Result<(), KernelError>> + Send>> {
    Box::pin(async move {
        let handle = {
            let guard = rt.fibers.lock().expect("fibers mutex poisoned");
            let Some(rec) = guard.get(&fiber_id) else {
                return Ok(());
            };
            rec.handle.clone()
        };

        {
            let mut st = handle.inner.state.write().await;
            if *st == FiberState::Disposed || *st == FiberState::Unloading {
                return Ok(());
            }
            *st = FiberState::Unloading;
        }

        handle.inner.unwind_effects().await;

        {
            let mut st = handle.inner.state.write().await;
            *st = if permanent {
                FiberState::Disposed
            } else {
                FiberState::Pending
            };
        }
        if permanent {
            let mut guard = rt.fibers.lock().expect("fibers mutex poisoned");
            guard.remove(&fiber_id);
        }
        Ok(())
    })
}
