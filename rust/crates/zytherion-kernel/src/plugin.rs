#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use serde_json::Value;

use crate::context::Context;
use crate::error::KernelError;

/// Future returned by a Cordis plugin `apply()` lifecycle method.
pub type PluginFuture = Pin<Box<dyn Future<Output = Result<(), KernelError>> + Send>>;

/// Normalized dependency injection declaration matching Cordis `Inject`.
///
/// Maps required service name -> optional intercept metadata (`Value::Null` when none).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct InjectSpec {
    pub deps: BTreeMap<String, Value>,
}

impl InjectSpec {
    pub fn none() -> Self {
        Self::default()
    }

    pub fn require<I, S>(names: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut deps = BTreeMap::new();
        for name in names {
            deps.insert(name.into(), Value::Null);
        }
        Self { deps }
    }

    pub fn with_intercept(mut self, name: impl Into<String>, metadata: Value) -> Self {
        self.deps.insert(name.into(), metadata);
        self
    }
}

/// Service registration metadata attached when providing a service onto `Context`.
pub trait ServiceDescriptor: Send + Sync + 'static {
    const SERVICE_NAME: &'static str;
}

/// Static plugin metadata mirroring Cordis `Plugin.Base`.
#[derive(Debug, Clone)]
pub struct PluginDescriptor {
    pub name: String,
    pub inject: InjectSpec,
    pub provide: Vec<String>,
    pub intercept: Vec<String>,
}

impl PluginDescriptor {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            inject: InjectSpec::none(),
            provide: Vec::new(),
            intercept: Vec::new(),
        }
    }

    pub fn with_inject(mut self, inject: InjectSpec) -> Self {
        self.inject = inject;
        self
    }

    pub fn with_provide<I, S>(mut self, services: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.provide = services.into_iter().map(Into::into).collect();
        self
    }
}

/// Core Cordis plugin entrypoint implemented by every subsystem in Zytherion.
pub trait Plugin: Send + Sync + 'static {
    fn descriptor(&self) -> PluginDescriptor;

    /// Validate configuration before starting the fiber.
    fn validate_config(&self, _config: &Value) -> Result<(), KernelError> {
        Ok(())
    }

    /// Initialize plugin on `ctx` and register services, hooks, and reversible `ctx.effect()` disposers.
    fn apply(&self, ctx: Context, config: Value) -> PluginFuture;
}

/// Wrap an async closure into a Cordis `Plugin` cleanly.
pub struct FnPlugin<F> {
    desc: PluginDescriptor,
    func: Arc<F>,
}

impl<F, Fut> FnPlugin<F>
where
    F: Fn(Context, Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<(), KernelError>> + Send + 'static,
{
    pub fn new(desc: PluginDescriptor, func: F) -> Self {
        Self {
            desc,
            func: Arc::new(func),
        }
    }
}

impl<F, Fut> Plugin for FnPlugin<F>
where
    F: Fn(Context, Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<(), KernelError>> + Send + 'static,
{
    fn descriptor(&self) -> PluginDescriptor {
        self.desc.clone()
    }

    fn apply(&self, ctx: Context, config: Value) -> PluginFuture {
        let f = self.func.clone();
        Box::pin(async move { f(ctx, config).await })
    }
}
