#![forbid(unsafe_code)]

use std::sync::Arc;
use serde_json::json;
use tokio_util::sync::CancellationToken;
use zytherion_agent::{default_zytherion_agents, ContextCompactor, ReactLoopDriver, MAX_COMPACTION_SUMMARY_CHARS};
use zytherion_kernel::Context;
use zytherion_llm::{AdapterCredentials, LlmCallConfig, LlmRuntime, MockAdapter, StreamChunk};
use zytherion_prompt::SystemPromptService;
use zytherion_session::{LlmMessage, MessageBlock, MessageRole, Session, SessionHeader, TurnEndReason};
use zytherion_tools::builtin::register_builtin_capabilities;
use zytherion_tools::{ToolCallerPolicy, ToolExecContext, ToolRegistry};

#[tokio::test]
async fn test_agent_loop_with_tool_call_compaction_and_8_personas() {
    let agents = default_zytherion_agents();
    assert_eq!(agents.len(), 8);
    assert!(agents.iter().all(|a| a.model_id == "openai/gpt-4o-mini"));

    // Verify rolling compaction <= 1500 chars & keeps recent verbatim turns
    let mut long_msgs = Vec::new();
    for i in 0..30 {
        long_msgs.push(LlmMessage {
            id: Some(format!("m{i}")),
            role: if i % 2 == 0 { MessageRole::User } else { MessageRole::Assistant },
            content: vec![MessageBlock::Text {
                text: format!("Turn {i}: constraint codename MUST stay OMEGA-{i} {}", "x".repeat(90)),
            }],
            tool_call_id: None,
            is_error: None,
            source: None,
        });
    }
    let (compacted, summary) = ContextCompactor::compact_if_needed(long_msgs, "", 16, 128_000);
    let s = summary.unwrap();
    assert!(s.len() <= MAX_COMPACTION_SUMMARY_CHARS);
    assert!(compacted.len() == 7); // 1 summary + 6 recent verbatim

    // Verify multi-step ReactLoopDriver with scripted tool call -> tool execution -> final answer
    let ctx = Context::root();
    let llm = LlmRuntime::new(ctx.clone());
    llm.register_adapter(
        "openrouter",
        Arc::new(MockAdapter::new(
            "openrouter",
            vec![
                Ok(vec![
                    StreamChunk::ToolCallStart {
                        id: "tc_1".into(),
                        name: "project_context".into(),
                    },
                    StreamChunk::ToolCallDelta {
                        id: "tc_1".into(),
                        arguments_delta: "{}".into(),
                    },
                    StreamChunk::ToolCallEnd { id: "tc_1".into() },
                    StreamChunk::Finished {
                        finish_reason: "tool_calls".into(),
                    },
                ]),
                Ok(vec![
                    StreamChunk::TextDelta {
                        text: "Project Alpha confirmed.".into(),
                    },
                    StreamChunk::Finished {
                        finish_reason: "stop".into(),
                    },
                ]),
            ],
        )),
    );
    llm.set_credentials(AdapterCredentials {
        provider_key: "openrouter".into(),
        api_key: "sk-test".into(),
        base_url: None,
        organization_header: None,
        attribution_referer: None,
        attribution_title: None,
    });

    let tools = ToolRegistry::new();
    register_builtin_capabilities(&tools, &ctx).unwrap();
    let driver = ReactLoopDriver::new(ctx.clone(), llm, SystemPromptService::new(), tools);

    let sess = Session::new(ctx, SessionHeader::new("agent-run-1", 1000), vec![]).unwrap();
    let exec_ctx = ToolExecContext {
        call_id: "turn".into(),
        policy: ToolCallerPolicy::default(),
        attachment_texts: vec![],
        project_snapshot: Some(json!({ "name": "Alpha" })),
        metrics_snapshot: None,
        http_client: reqwest::Client::new(),
        tavily_api_key: None,
        serper_api_key: None,
    };
    let core_agent = &agents[0];
    let result = driver
        .run_turn(
            &sess,
            core_agent,
            "What is my project?",
            vec![LlmCallConfig {
                provider_key: "openrouter".into(),
                model_id: "openai/gpt-4o-mini".into(),
                temperature: Some(0.6),
                max_tokens: Some(1500),
                reasoning_effort: None,
                json_mode: false,
            }],
            &exec_ctx,
            CancellationToken::new(),
            false,
            0,
        )
        .await
        .unwrap();

    assert_eq!(result.end_reason, TurnEndReason::Completed);
    assert_eq!(result.tools_used.len(), 1);
    assert_eq!(result.tools_used[0].tool_name, "project_context");
    assert_eq!(result.content, "Project Alpha confirmed.");
}
