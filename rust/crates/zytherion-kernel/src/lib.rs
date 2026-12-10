#![forbid(unsafe_code)]

//! DeepSeek Harness Cordis-faithful plugin, dependency injection, scope isolation,
//! fiber lifecycle, LIFO reversible effects, and typed event bus runtime.

pub mod bundle;
pub mod context;
pub mod error;
pub mod events;
pub mod fiber;
pub mod plugin;

pub use bundle::{BundleLayer, BundleManifest, PatchOp, PatchRow, ProfileComposition, ResolvedPluginRow};
pub use context::{Context, IsolateLabel, ScopeKey};
pub use error::KernelError;
pub use events::{DispatchOutcome, EventFilter, EventOptions, EventsService, ListenerHandle, WaterfallNext};
pub use fiber::{Disposer, EffectMeta, FiberHandle, FiberId, FiberState};
pub use plugin::{InjectSpec, Plugin, PluginDescriptor, PluginFuture, ServiceDescriptor};
