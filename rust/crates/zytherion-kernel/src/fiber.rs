#![forbid(unsafe_code)]

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::RwLock;

/// Unique identifier of one plugin Fiber instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FiberId(pub u64);

impl fmt::Display for FiberId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "fiber#{}", self.0)
    }
}

/// Cordis `FiberState` lifecycle matching `vendor/cordis/src/fiber.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FiberState {
    /// Waiting for declared `inject` service dependencies.
    Pending,
    /// Plugin `apply()` callback is running.
    Loading,
    /// Loaded and providing services/hooks in its scope.
    Active,
    /// Startup or config validation failed; registered effects already rolled back.
    Failed,
    /// Disposers are running in LIFO reverse registration order.
    Unloading,
    /// Permanently removed and cannot restart.
    Disposed,
}

/// Tree node used to expose nested effect labels for diagnostics (`Context.effect`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectMeta {
    pub label: String,
    pub children: Vec<EffectMeta>,
}

/// Reversible resource cleanup callback (sync or async) executed in LIFO order.
pub type Disposer = Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send>;

struct TaggedDisposer {
    id: u64,
    label: String,
    func: Disposer,
}

pub(crate) struct FiberInner {
    pub id: FiberId,
    pub name: String,
    pub state: RwLock<FiberState>,
    disposers: Mutex<Vec<TaggedDisposer>>,
    next_disposer_id: AtomicU64,
}

impl FiberInner {
    pub fn new(id: FiberId, name: impl Into<String>, initial: FiberState) -> Self {
        Self {
            id,
            name: name.into(),
            state: RwLock::new(initial),
            disposers: Mutex::new(Vec::new()),
            next_disposer_id: AtomicU64::new(1),
        }
    }

    pub fn push_disposer(&self, label: impl Into<String>, func: Disposer) -> u64 {
        let did = self.next_disposer_id.fetch_add(1, Ordering::SeqCst);
        let mut guard = self.disposers.lock().expect("fiber disposer mutex poisoned");
        guard.push(TaggedDisposer {
            id: did,
            label: label.into(),
            func,
        });
        did
    }

    pub fn remove_disposer(&self, did: u64) -> Option<Disposer> {
        let mut guard = self.disposers.lock().expect("fiber disposer mutex poisoned");
        if let Some(pos) = guard.iter().position(|d| d.id == did) {
            Some(guard.remove(pos).func)
        } else {
            None
        }
    }

    /// Snapshot effect tree labels in registration order.
    pub fn effect_meta(&self) -> EffectMeta {
        let guard = self.disposers.lock().expect("fiber disposer mutex poisoned");
        EffectMeta {
            label: self.name.clone(),
            children: guard
                .iter()
                .map(|d| EffectMeta {
                    label: d.label.clone(),
                    children: Vec::new(),
                })
                .collect(),
        }
    }

    /// Unwind all registered disposers strictly in reverse (LIFO) order, clearing list first.
    pub async fn unwind_effects(&self) {
        let items: Vec<TaggedDisposer> = {
            let mut guard = self.disposers.lock().expect("fiber disposer mutex poisoned");
            std::mem::take(&mut *guard)
        };
        for item in items.into_iter().rev() {
            (item.func)().await;
        }
    }
}

/// Public handle to a plugin's runtime Fiber.
#[derive(Clone)]
pub struct FiberHandle {
    pub(crate) inner: Arc<FiberInner>,
}

impl FiberHandle {
    pub fn id(&self) -> FiberId {
        self.inner.id
    }

    pub fn name(&self) -> &str {
        &self.inner.name
    }

    pub async fn state(&self) -> FiberState {
        *self.inner.state.read().await
    }

    pub fn effect_meta(&self) -> EffectMeta {
        self.inner.effect_meta()
    }
}
