#![forbid(unsafe_code)]

use std::any::Any;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use serde_json::Value;

use crate::context::Context;
use crate::error::KernelError;
use crate::fiber::FiberId;

/// Event dispatch modes matching `vendor/cordis/src/events.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DispatchMode {
    Emit,
    Parallel,
    Serial,
    Bail,
    Waterfall,
}

/// Optional registration options for `ctx.on()` / `ctx.once()`.
#[derive(Debug, Clone, Copy, Default)]
pub struct EventOptions {
    pub prepend: bool,
    pub global: bool,
}

/// Context filter callback matching Cordis `[Context.filter]`.
pub type EventFilter = Arc<dyn Fn(&Context, &Context) -> bool + Send + Sync>;

/// Outcome returned by `serial`, `bail`, or `waterfall`.
#[derive(Debug, Clone, PartialEq)]
pub enum DispatchOutcome {
    None,
    Value(Value),
    Vetoed,
}

pub type TypedPayload = Arc<dyn Any + Send + Sync>;
pub type ListenerFuture = Pin<Box<dyn Future<Output = Result<Option<Value>, KernelError>> + Send>>;
pub type ListenerFn = Arc<dyn Fn(Context, Value) -> ListenerFuture + Send + Sync>;

pub type WaterfallNext = Box<
    dyn FnOnce(Value) -> Pin<Box<dyn Future<Output = Result<Value, KernelError>> + Send>> + Send,
>;
pub type WaterfallFn = Arc<
    dyn Fn(Context, Value, WaterfallNext) -> Pin<Box<dyn Future<Output = Result<Value, KernelError>> + Send>>
        + Send
        + Sync,
>;

#[derive(Clone)]
pub(crate) struct HookEntry {
    pub id: u64,
    pub fiber_id: FiberId,
    pub ctx: Context,
    pub options: EventOptions,
    pub once: bool,
    pub callback: ListenerFn,
}

#[derive(Clone)]
pub(crate) struct WaterfallEntry {
    pub id: u64,
    pub fiber_id: FiberId,
    pub ctx: Context,
    pub options: EventOptions,
    pub callback: WaterfallFn,
}

/// Handle returned when subscribing to an event; invoking `dispose()` removes the listener.
#[derive(Clone)]
pub struct ListenerHandle {
    pub(crate) id: u64,
    pub(crate) event: String,
    pub(crate) bus: Arc<EventsInner>,
}

impl ListenerHandle {
    pub fn remove(&self) -> bool {
        self.bus.remove_listener(&self.event, self.id)
    }
}

pub(crate) struct EventsInner {
    next_id: AtomicU64,
    hooks: Mutex<std::collections::HashMap<String, Vec<HookEntry>>>,
    waterfalls: Mutex<std::collections::HashMap<String, Vec<WaterfallEntry>>>,
}

impl EventsInner {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            hooks: Mutex::new(std::collections::HashMap::new()),
            waterfalls: Mutex::new(std::collections::HashMap::new()),
        }
    }

    pub fn add_listener(
        &self,
        event: &str,
        fiber_id: FiberId,
        ctx: Context,
        options: EventOptions,
        once: bool,
        callback: ListenerFn,
    ) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let entry = HookEntry {
            id,
            fiber_id,
            ctx,
            options,
            once,
            callback,
        };
        let mut guard = self.hooks.lock().expect("events mutex poisoned");
        let list = guard.entry(event.to_string()).or_default();
        if options.prepend {
            list.insert(0, entry);
        } else {
            list.push(entry);
        }
        id
    }

    pub fn add_waterfall(
        &self,
        event: &str,
        fiber_id: FiberId,
        ctx: Context,
        options: EventOptions,
        callback: WaterfallFn,
    ) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let entry = WaterfallEntry {
            id,
            fiber_id,
            ctx,
            options,
            callback,
        };
        let mut guard = self.waterfalls.lock().expect("waterfall mutex poisoned");
        let list = guard.entry(event.to_string()).or_default();
        if options.prepend {
            list.insert(0, entry);
        } else {
            list.push(entry);
        }
        id
    }

    pub fn remove_listener(&self, event: &str, id: u64) -> bool {
        let mut removed = false;
        {
            let mut guard = self.hooks.lock().expect("events mutex poisoned");
            if let Some(list) = guard.get_mut(event) {
                let before = list.len();
                list.retain(|e| e.id != id);
                removed |= list.len() != before;
            }
        }
        {
            let mut guard = self.waterfalls.lock().expect("waterfall mutex poisoned");
            if let Some(list) = guard.get_mut(event) {
                let before = list.len();
                list.retain(|e| e.id != id);
                removed |= list.len() != before;
            }
        }
        removed
    }

    fn matching_hooks(&self, event: &str, this_ctx: Option<&Context>, filter: Option<&EventFilter>) -> Vec<HookEntry> {
        let mut guard = self.hooks.lock().expect("events mutex poisoned");
        let Some(list) = guard.get_mut(event) else {
            return Vec::new();
        };
        let mut matched = Vec::new();
        let mut remove_ids = Vec::new();
        for item in list.iter() {
            let allowed = if item.options.global {
                true
            } else if let (Some(target), Some(f)) = (this_ctx, filter) {
                f(target, &item.ctx)
            } else {
                true
            };
            if allowed {
                matched.push(item.clone());
                if item.once {
                    remove_ids.push(item.id);
                }
            }
        }
        if !remove_ids.is_empty() {
            list.retain(|e| !remove_ids.contains(&e.id));
        }
        matched
    }

    fn matching_waterfalls(
        &self,
        event: &str,
        this_ctx: Option<&Context>,
        filter: Option<&EventFilter>,
    ) -> Vec<WaterfallEntry> {
        let guard = self.waterfalls.lock().expect("waterfall mutex poisoned");
        let Some(list) = guard.get(event) else {
            return Vec::new();
        };
        list.iter()
            .filter(|item| {
                if item.options.global {
                    true
                } else if let (Some(target), Some(f)) = (this_ctx, filter) {
                    f(target, &item.ctx)
                } else {
                    true
                }
            })
            .cloned()
            .collect()
    }
}

/// Cordis EventBus service supporting `emit`, `parallel`, `serial`, `bail`, and `waterfall`.
#[derive(Clone)]
pub struct EventsService {
    pub(crate) inner: Arc<EventsInner>,
}

impl EventsService {
    pub(crate) fn new() -> Self {
        Self {
            inner: Arc::new(EventsInner::new()),
        }
    }

    /// Fire-and-forget async dispatch (spawns matching listeners without blocking caller).
    pub fn emit(&self, event: &str, payload: Value, this_ctx: Option<&Context>, filter: Option<&EventFilter>) {
        let hooks = self.inner.matching_hooks(event, this_ctx, filter);
        for hook in hooks {
            let p = payload.clone();
            let c = hook.ctx.clone();
            let cb = hook.callback.clone();
            let ev_name = event.to_string();
            tokio::spawn(async move {
                if let Err(err) = (cb)(c, p).await {
                    tracing::warn!(event = %ev_name, error = %err, "emit listener failed");
                }
            });
        }
    }

    /// Await all matching listeners concurrently (`Promise.allSettled` aggregation).
    pub async fn parallel(
        &self,
        event: &str,
        payload: Value,
        this_ctx: Option<&Context>,
        filter: Option<&EventFilter>,
    ) -> Result<(), KernelError> {
        let hooks = self.inner.matching_hooks(event, this_ctx, filter);
        let futs = hooks.into_iter().map(|h| {
            let p = payload.clone();
            let c = h.ctx.clone();
            let cb = h.callback.clone();
            async move { (cb)(c, p).await }
        });
        let results = futures::future::join_all(futs).await;
        let errors: Vec<String> = results
            .into_iter()
            .filter_map(|r| r.err().map(|e| e.to_string()))
            .collect();
        if errors.is_empty() {
            Ok(())
        } else {
            Err(KernelError::EventFailure {
                event: event.to_string(),
                message: errors.join("; "),
            })
        }
    }

    /// Await listeners strictly in order until the first returns `Some(val)` (non-null/false/none).
    pub async fn serial(
        &self,
        event: &str,
        payload: Value,
        this_ctx: Option<&Context>,
        filter: Option<&EventFilter>,
    ) -> Result<Option<Value>, KernelError> {
        let hooks = self.inner.matching_hooks(event, this_ctx, filter);
        for hook in hooks {
            let res = (hook.callback)(hook.ctx.clone(), payload.clone()).await?;
            if let Some(val) = res {
                if !val.is_null() && val != Value::Bool(false) {
                    return Ok(Some(val));
                }
            }
        }
        Ok(None)
    }

    /// Alias of ordered bail dispatch for synchronous/async listeners stopping on first truthy value.
    pub async fn bail(
        &self,
        event: &str,
        payload: Value,
        this_ctx: Option<&Context>,
        filter: Option<&EventFilter>,
    ) -> Result<Option<Value>, KernelError> {
        self.serial(event, payload, this_ctx, filter).await
    }

    /// Compose waterfall middleware chain around an innermost `terminal` handler.
    pub async fn waterfall<F, Fut>(
        &self,
        event: &str,
        payload: Value,
        this_ctx: Option<&Context>,
        filter: Option<&EventFilter>,
        terminal: F,
    ) -> Result<Value, KernelError>
    where
        F: FnOnce(Value) -> Fut + Send + 'static,
        Fut: Future<Output = Result<Value, KernelError>> + Send + 'static,
    {
        let chain = self.inner.matching_waterfalls(event, this_ctx, filter);
        let mut next: WaterfallNext = Box::new(move |val| Box::pin(terminal(val)));
        for entry in chain.into_iter().rev() {
            let cb = entry.callback.clone();
            let ctx = entry.ctx.clone();
            let prev = next;
            next = Box::new(move |val| (cb)(ctx, val, prev));
        }
        next(payload).await
    }
}
