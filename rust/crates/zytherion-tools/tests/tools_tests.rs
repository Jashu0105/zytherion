#![forbid(unsafe_code)]

use std::collections::BTreeSet;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::time::{sleep, Duration};
use tokio_util::sync::CancellationToken;
use zytherion_kernel::Context;
use zytherion_tools::builtin::register_builtin_capabilities;
use zytherion_tools::{
    CapabilityTool, ExecutionMode, ToolBatchCall, ToolCallerPolicy, ToolError, ToolExecContext,
    ToolRegistry, ToolRestriction,
};

struct CounterExclusiveTool {
    active: Arc<AtomicUsize>,
    max_seen_concurrent: Arc<AtomicUsize>,
}

#[async_trait]
impl CapabilityTool for CounterExclusiveTool {
    fn id(&self) -> &str {
        "exclusive_op"
    }
    fn category(&self) -> &str {
        "test"
    }
    fn display_name(&self) -> &str {
        "Exclusive Op"
    }
    fn description(&self) -> &str {
        "Must never overlap concurrent executions"
    }
    fn execution_mode(&self) -> ExecutionMode {
        ExecutionMode::Exclusive
    }
    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {} })
    }
    async fn execute(&self, _args: Value, _exec: &ToolExecContext, _cancel: CancellationToken) -> Result<Value, ToolError> {
        let cur = self.active.fetch_add(1, Ordering::SeqCst) + 1;
        self.max_seen_concurrent.fetch_max(cur, Ordering::SeqCst);
        sleep(Duration::from_millis(15)).await;
        self.active.fetch_sub(1, Ordering::SeqCst);
        Ok(json!({ "text": "ok" }))
    }
}

#[tokio::test]
async fn test_builtin_tools_schema_permissions_and_exclusive_barrier() {
    let ctx = Context::root();
    let reg = ToolRegistry::new();
    register_builtin_capabilities(&reg, &ctx).unwrap();

    let active = Arc::new(AtomicUsize::new(0));
    let max_seen = Arc::new(AtomicUsize::new(0));
    reg.register(
        &ctx,
        Arc::new(CounterExclusiveTool {
            active: active.clone(),
            max_seen_concurrent: max_seen.clone(),
        }),
    )
    .unwrap();

    let policy = ToolCallerPolicy::default();
    let defs = reg.list_definitions(&ctx, &policy);
    assert!(defs.iter().any(|d| d.name == "web_search"));

    // Restrict web_search in Deny list
    let deny: BTreeSet<String> = ["web_search".into()].into_iter().collect();
    reg.restrict(&ctx, ToolRestriction::Deny(deny));
    let defs_after = reg.list_definitions(&ctx, &policy);
    assert!(!defs_after.iter().any(|d| d.name == "web_search"));

    let exec_ctx = ToolExecContext {
        call_id: "c1".into(),
        policy,
        attachment_texts: vec![json!({ "filename": "report.pdf", "text": "Q4 revenue up 20%" })],
        project_snapshot: Some(json!({ "name": "Alpha" })),
        metrics_snapshot: None,
        http_client: reqwest::Client::new(),
        tavily_api_key: None,
        serper_api_key: None,
    };

    let outputs = reg
        .execute_batch(
            &ctx,
            vec![
                ToolBatchCall {
                    call_id: "1".into(),
                    name: "attachment_reader".into(),
                    arguments: json!({}),
                },
                ToolBatchCall {
                    call_id: "2".into(),
                    name: "exclusive_op".into(),
                    arguments: json!({}),
                },
                ToolBatchCall {
                    call_id: "3".into(),
                    name: "exclusive_op".into(),
                    arguments: json!({}),
                },
            ],
            &exec_ctx,
            CancellationToken::new(),
        )
        .await;

    assert_eq!(outputs.len(), 3);
    assert!(outputs[0].ok);
    assert!(outputs[0].content.contains("Q4 revenue"));
    assert_eq!(max_seen.load(Ordering::SeqCst), 1);
}
