#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::Arc;
use serde_json::Value;
use zytherion_kernel::{Context, EventOptions};
use zytherion_prompt::{
    section_orders, PromptContextSpec, PromptSectionSpec, SystemPromptService,
};

#[tokio::test]
async fn test_prompt_ordering_complete_override_waterfall_and_dispose() {
    let root = Context::root();
    let svc = SystemPromptService::new();

    svc.set_variable(&root, "AGENT_NAME", "Zytherion Core");

    svc.register_section(
        &root,
        PromptSectionSpec {
            name: "identity".into(),
            order: section_orders::HARNESS_IDENTITY,
            complete: false,
            interpolate: true,
            content: Arc::new(|_| Some("Identity: {{AGENT_NAME}}".into())),
        },
    );

    let svc_child = svc.clone();
    let child = root
        .inject(
            zytherion_kernel::InjectSpec::none(),
            "child-snippet",
            move |c, _| {
                let s = svc_child.clone();
                async move {
                    s.register_section(
                        &c,
                        PromptSectionSpec {
                            name: "literal-snippet".into(),
                            order: section_orders::WORKSPACE_CONTEXT,
                            complete: false,
                            interpolate: false,
                            content: Arc::new(|_| Some("Keep literal {{AGENT_NAME}}".into())),
                        },
                    );
                    Ok(())
                }
            },
        )
        .await
        .unwrap();

    svc.register_context(
        &root,
        PromptContextSpec {
            name: "Runtime Env".into(),
            required: true,
            interpolate: true,
            content: Arc::new(|_| Some("Running on {{ENV}}".into())),
        },
    );

    root.on_waterfall("system-prompt/assemble", EventOptions::default(), |_c, mut val, next| async move {
        if let Some(vars) = val.get_mut("variables").and_then(Value::as_object_mut) {
            vars.insert("ENV".into(), serde_json::json!("Rust-Native"));
        }
        next(val).await
    });

    let mut extra = BTreeMap::new();
    extra.insert("ENV".into(), "pending".into());
    let assembled = svc.assemble(&root, extra.clone(), vec![], true).await.unwrap();

    assert!(assembled.rendered_system_prompt.contains("Identity: Zytherion Core"));
    assert!(assembled.rendered_system_prompt.contains("Keep literal {{AGENT_NAME}}"));
    assert!(assembled
        .rendered_developer_context
        .as_deref()
        .unwrap()
        .contains("Running on Rust-Native"));

    // Dispose child fiber -> literal-snippet section automatically disappears
    root.dispose_fiber(child.id()).await.unwrap();
    let after_dispose = svc.assemble(&root, extra, vec![], true).await.unwrap();
    assert!(!after_dispose.rendered_system_prompt.contains("Keep literal"));
}
