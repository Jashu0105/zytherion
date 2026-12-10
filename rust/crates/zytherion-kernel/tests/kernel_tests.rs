#![forbid(unsafe_code)]

use std::sync::{Arc, Mutex};
use serde_json::{json, Value};
use zytherion_kernel::{
    BundleLayer, Context, EventOptions, EventsService, FiberState, InjectSpec, KernelError, Plugin,
    PluginDescriptor, PluginFuture, ProfileComposition, ScopeKey,
};

#[derive(Debug)]
struct DatabaseService {
    dsn: String,
}

struct ProducerPlugin;
impl Plugin for ProducerPlugin {
    fn descriptor(&self) -> PluginDescriptor {
        PluginDescriptor::new("db-producer").with_provide(["database"])
    }

    fn apply(&self, ctx: Context, config: Value) -> PluginFuture {
        Box::pin(async move {
            let dsn = config
                .get("dsn")
                .and_then(|v| v.as_str())
                .unwrap_or("memory://default")
                .to_string();
            let _ = ctx.provide("database", DatabaseService { dsn });
            Ok(())
        })
    }
}

#[tokio::test]
async fn test_reactive_pending_to_active_and_cascade_dispose() {
    let root = Context::root();
    let seen_dsn: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let seen_clone = seen_dsn.clone();
    let disposed_log: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
    let log_clone = disposed_log.clone();

    // Consumer mounts BEFORE producer -> stays Pending
    let consumer_handle = root
        .inject(
            InjectSpec::require(["database"]),
            "db-consumer",
            move |ctx, _| {
                let seen_inner = seen_clone.clone();
                let log_inner = log_clone.clone();
                async move {
                    let db = ctx.get::<DatabaseService>("database")?;
                    *seen_inner.lock().unwrap() = Some(db.dsn.clone());
                    ctx.effect("cleanup-consumer", move || async move {
                        log_inner.lock().unwrap().push("consumer-disposed");
                    });
                    Ok(())
                }
            },
        )
        .await
        .unwrap();

    assert_eq!(consumer_handle.state().await, FiberState::Pending);
    assert!(seen_dsn.lock().unwrap().is_none());

    // Mount producer -> activates consumer reactively!
    let producer_handle = root
        .plugin(ProducerPlugin, json!({ "dsn": "atlas://cluster0" }))
        .await
        .unwrap();

    assert_eq!(producer_handle.state().await, FiberState::Active);
    assert_eq!(consumer_handle.state().await, FiberState::Active);
    assert_eq!(seen_dsn.lock().unwrap().as_deref(), Some("atlas://cluster0"));

    // Dispose producer -> removes "database" service, cascading dependent back to Pending & unwinding effects
    root.dispose_fiber(producer_handle.id()).await.unwrap();
    assert_eq!(producer_handle.state().await, FiberState::Disposed);
    assert_eq!(consumer_handle.state().await, FiberState::Pending);
    assert!(!root.has_service("database"));
    assert_eq!(*disposed_log.lock().unwrap(), vec!["consumer-disposed"]);
}

#[tokio::test]
async fn test_lifo_rollback_on_startup_failure() {
    let root = Context::root();
    let trace: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
    let trace_clone = trace.clone();

    struct FailingPlugin(Arc<Mutex<Vec<&'static str>>>);
    impl Plugin for FailingPlugin {
        fn descriptor(&self) -> PluginDescriptor {
            PluginDescriptor::new("failing-plugin")
        }
        fn apply(&self, ctx: Context, _config: Value) -> PluginFuture {
            let t = self.0.clone();
            Box::pin(async move {
                let t1 = t.clone();
                ctx.effect("step-1", move || async move {
                    t1.lock().unwrap().push("undo-1");
                });
                let t2 = t.clone();
                ctx.effect("step-2", move || async move {
                    t2.lock().unwrap().push("undo-2");
                });
                Err(KernelError::PluginStartupFailed(
                    "failing-plugin".into(),
                    "boom".into(),
                ))
            })
        }
    }

    let res = root.plugin(FailingPlugin(trace_clone), Value::Null).await;
    assert!(matches!(res, Err(KernelError::PluginStartupFailed(_, _))));
    // Must rollback in reverse LIFO order: undo-2 then undo-1
    assert_eq!(*trace.lock().unwrap(), vec!["undo-2", "undo-1"]);
}

#[tokio::test]
async fn test_isolate_and_intercept_and_event_filter() {
    let root = Context::root();
    let realm_a = root.isolate("llm", None).with_scope(ScopeKey("agent:a".into()));
    let realm_b = root.isolate("llm", None).with_scope(ScopeKey("agent:b".into()));

    realm_a.provide("llm", "model-alpha".to_string()).unwrap();
    realm_b.provide("llm", "model-beta".to_string()).unwrap();

    assert_eq!(realm_a.get::<String>("llm").unwrap().as_str(), "model-alpha");
    assert_eq!(realm_b.get::<String>("llm").unwrap().as_str(), "model-beta");
    assert!(!root.has_service("llm"));
    assert!(Context::isolation_filter("llm".into())(&realm_a, &realm_a));
    assert!(!Context::isolation_filter("llm".into())(&realm_a, &realm_b));

    let intercepted = root
        .intercept("llm", json!({ "temperature": 0.2, "maxTokens": 1500 }))
        .intercept("llm", json!({ "temperature": 0.7 }));
    let merged = intercepted.resolve_intercept("llm");
    assert_eq!(merged["temperature"], json!(0.7));
    assert_eq!(merged["maxTokens"], json!(1500));
}

#[tokio::test]
async fn test_events_emit_serial_bail_and_waterfall() {
    let root = Context::root();
    let ev: EventsService = root.events().clone();

    let order: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let o1 = order.clone();
    let h1 = root.on("step", EventOptions::default(), move |_, v| {
        let o = o1.clone();
        async move {
            o.lock().unwrap().push(format!("first:{v}"));
            Ok(None)
        }
    });
    let o2 = order.clone();
    root.on(
        "step",
        EventOptions {
            prepend: true,
            global: false,
        },
        move |_, v| {
            let o = o2.clone();
            async move {
                o.lock().unwrap().push(format!("prepended:{v}"));
                Ok(Some(json!("early-stop")))
            }
        },
    );

    let outcome = ev.serial("step", json!(42), Some(&root), None).await.unwrap();
    assert_eq!(outcome, Some(json!("early-stop")));
    // serial stops on first Some return value, and prepended ran first
    assert_eq!(*order.lock().unwrap(), vec!["prepended:42"]);

    // Verify waterfall wrapping + veto
    root.on_waterfall("transform", EventOptions::default(), |_c, mut v, next| async move {
        if let Some(obj) = v.as_object_mut() {
            obj.insert("outer".into(), json!(true));
        }
        let mut res = next(v).await?;
        if let Some(obj) = res.as_object_mut() {
            obj.insert("post".into(), json!(1));
        }
        Ok(res)
    });
    root.on_waterfall("transform", EventOptions::default(), |_c, v, next| async move {
        if v.get("veto").and_then(|b| b.as_bool()) == Some(true) {
            return Err(KernelError::ValidationError {
                plugin: "test-veto".into(),
                message: "vetoed".into(),
            });
        }
        next(v).await
    });

    let ok_res = ev
        .waterfall("transform", json!({ "x": 1 }), Some(&root), None, |v| {
            Box::pin(async move { Ok(v) })
        })
        .await
        .unwrap();
    assert_eq!(ok_res, json!({ "x": 1, "outer": true, "post": 1 }));

    let veto_res = ev
        .waterfall("transform", json!({ "veto": true }), Some(&root), None, |v| {
            Box::pin(async move { Ok(v) })
        })
        .await;
    assert!(matches!(veto_res, Err(KernelError::ValidationError { .. })));

    assert!(h1.remove());
}

#[test]
fn test_profile_composition_patch_layers() {
    let base_yaml = r#"
- insert:
    - id: core-agent
      name: "@dsh/agent-loop"
      config:
        maxSteps: 10
    - id: telemetry
      name: "@dsh/telemetry"
      config:
        enabled: true
"#;
    let override_yaml = r#"
- patch:
    - id: core-agent
      name: "@dsh/agent-loop"
      config:
        maxSteps: 20
- remove:
    - telemetry
"#;

    let mut comp = ProfileComposition::new();
    comp.apply_layer(&BundleLayer {
        layer_name: "base".into(),
        operations: ProfileComposition::parse_yaml_ops(base_yaml).unwrap(),
    })
    .unwrap();
    comp.apply_layer(&BundleLayer {
        layer_name: "override".into(),
        operations: ProfileComposition::parse_yaml_ops(override_yaml).unwrap(),
    })
    .unwrap();

    let active = comp.active_rows();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].id, "core-agent");
    assert_eq!(active[0].config, json!({ "maxSteps": 20 }));
    assert_eq!(active[0].source_layer, "override");
}
