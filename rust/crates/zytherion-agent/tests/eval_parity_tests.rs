#![forbid(unsafe_code)]

use std::sync::Arc;
use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use zytherion_agent::{default_zytherion_agents, ContextCompactor, ReactLoopDriver};
use zytherion_kernel::Context;
use zytherion_llm::{AdapterCredentials, LlmCallConfig, LlmRuntime, MockAdapter, StreamChunk, TokenUsage};
use zytherion_prompt::SystemPromptService;
use zytherion_session::{LlmMessage, MessageBlock, MessageRole, Session, SessionHeader, TurnEndReason};
use zytherion_tools::{CapabilityTool, ToolCallerPolicy, ToolError, ToolExecContext, ToolRegistry};

struct FixtureWebSearchTool(&'static str);

#[async_trait]
impl CapabilityTool for FixtureWebSearchTool {
    fn id(&self) -> &str {
        "web_search"
    }
    fn category(&self) -> &str {
        "research"
    }
    fn display_name(&self) -> &str {
        "Web Search"
    }
    fn description(&self) -> &str {
        "Fixture web search"
    }
    fn input_schema(&self) -> Value {
        json!({ "type": "object", "required": ["query"], "properties": { "query": { "type": "string" } } })
    }
    async fn execute(&self, _args: Value, _exec: &ToolExecContext, _cancel: CancellationToken) -> Result<Value, ToolError> {
        Ok(json!({ "ok": true, "text": self.0 }))
    }
}

fn word_count(s: &str) -> usize {
    s.split_whitespace().count()
}

#[tokio::test]
async fn test_all_10_offline_eval_parity_tasks() {
    let agents = default_zytherion_agents();
    let find_agent = |slug: &str| agents.iter().find(|a| a.slug == slug).unwrap().clone();

    let exec_ctx = ToolExecContext {
        call_id: "eval".into(),
        policy: ToolCallerPolicy::default(),
        attachment_texts: vec![],
        project_snapshot: None,
        metrics_snapshot: None,
        http_client: reqwest::Client::new(),
        tavily_api_key: None,
        serper_api_key: None,
    };

    // Helper running one ReactLoopDriver task
    async fn run_one(
        agent: zytherion_agent::AgentSpec,
        prompt: &str,
        chunks_per_step: Vec<Vec<StreamChunk>>,
        exec_ctx: &ToolExecContext,
        search_fixture: Option<&'static str>,
    ) -> zytherion_agent::TurnRunResult {
        let ctx = Context::root();
        let llm = LlmRuntime::new(ctx.clone());
        let scripted = chunks_per_step.into_iter().map(Ok).collect();
        llm.register_adapter("openrouter", Arc::new(MockAdapter::new("openrouter", scripted)));
        llm.set_credentials(AdapterCredentials {
            provider_key: "openrouter".into(),
            api_key: "eval-key".into(),
            base_url: None,
            organization_header: None,
            attribution_referer: None,
            attribution_title: None,
        });
        let tools = ToolRegistry::new();
        if let Some(txt) = search_fixture {
            tools.register(&ctx, Arc::new(FixtureWebSearchTool(txt))).unwrap();
        }
        let driver = ReactLoopDriver::new(ctx.clone(), llm, SystemPromptService::new(), tools);
        let sess = Session::new(ctx, SessionHeader::new("eval-sess", 0), vec![]).unwrap();
        driver
            .run_turn(
                &sess,
                &agent,
                prompt,
                vec![LlmCallConfig {
                    provider_key: "openrouter".into(),
                    model_id: "openai/gpt-4o-mini".into(),
                    temperature: Some(agent.temperature),
                    max_tokens: Some(agent.max_tokens),
                    reasoning_effort: None,
                    json_mode: false,
                }],
                exec_ctx,
                CancellationToken::new(),
                false,
                0,
            )
            .await
            .unwrap()
    }

    let ok_usage = || TokenUsage {
        prompt_tokens: 150,
        completion_tokens: 25,
        total_tokens: 175,
        reasoning_tokens: None,
        cached_tokens: None,
    };

    // 1. rc_01: research_citation with web_search tool + URL provenance
    let rc_01 = run_one(
        find_agent("zytherion-research"),
        "Summarize the latest Zytherion runtime limits with citations.",
        vec![
            vec![
                StreamChunk::ToolCallStart { id: "call_rc1".into(), name: "web_search".into() },
                StreamChunk::ToolCallDelta { id: "call_rc1".into(), arguments_delta: r#"{"query":"Zytherion hosting limits"}"#.into() },
                StreamChunk::Finished { finish_reason: "tool_calls".into() },
            ],
            vec![
                StreamChunk::TextDelta {
                    text: "Zytherion targets 512 MB RAM on Render Free and 512 MB on MongoDB Atlas M0 (https://docs.zytherion.example/limits), using AbortSignal stream cancellation (https://nodejs.org/api/stream.html).".into(),
                },
                StreamChunk::Usage { usage: ok_usage() },
                StreamChunk::Finished { finish_reason: "stop".into() },
            ],
        ],
        &exec_ctx,
        Some("https://docs.zytherion.example/limits | https://nodejs.org/api/stream.html"),
    ).await;
    assert_eq!(rc_01.end_reason, TurnEndReason::Completed);
    assert!(rc_01.tools_used.iter().any(|t| t.tool_name == "web_search"));
    assert!(rc_01.content.contains("512 MB"));
    assert!(word_count(&rc_01.content) <= 70);

    // 2. rc_02: research_citation Tavily vs Serper
    let rc_02 = run_one(
        find_agent("zytherion-research"),
        "Compare Tavily and Serper fallback behavior and cite sources.",
        vec![
            vec![
                StreamChunk::ToolCallStart { id: "call_rc2".into(), name: "web_search".into() },
                StreamChunk::ToolCallDelta { id: "call_rc2".into(), arguments_delta: r#"{"query":"Tavily Serper fallback"}"#.into() },
                StreamChunk::Finished { finish_reason: "tool_calls".into() },
            ],
            vec![
                StreamChunk::TextDelta { text: "The web_search plugin queries Tavily primary and falls back to Serper cleanly (https://docs.zytherion.example/capabilities/web-search).".into() },
                StreamChunk::Finished { finish_reason: "stop".into() },
            ],
        ],
        &exec_ctx,
        Some("https://docs.zytherion.example/capabilities/web-search"),
    ).await;
    assert!(rc_02.content.contains("Tavily") && rc_02.content.contains("Serper"));
    assert!(word_count(&rc_02.content) <= 50);

    // 3. cp_01 & 4. cp_02: coding_precision (no spurious web_search, clean code blocks)
    let cp_01 = run_one(
        find_agent("zytherion-code"),
        "Write clampBudget",
        vec![vec![
            StreamChunk::TextDelta { text: "```js\nfunction clampBudget(value, min, max) {\n  if (!Number.isFinite(value)) return min;\n  return Math.min(Math.max(value, min), max);\n}\n```".into() },
            StreamChunk::Finished { finish_reason: "stop".into() },
        ]],
        &exec_ctx,
        None,
    ).await;
    assert!(cp_01.tools_used.is_empty());
    assert!(!cp_01.content.contains("TODO"));
    assert!(word_count(&cp_01.content) <= 60);

    let cp_02 = run_one(
        find_agent("zytherion-code"),
        "Write safeTrim",
        vec![vec![
            StreamChunk::TextDelta { text: "```js\nfunction safeTrim(str, maxLen = 100) {\n  const s = String(str || '').trim();\n  return s.length > maxLen ? `${s.slice(0, maxLen - 3)}...` : s;\n}\n```".into() },
            StreamChunk::Finished { finish_reason: "stop".into() },
        ]],
        &exec_ctx,
        None,
    ).await;
    assert!(cp_02.tools_used.is_empty());
    assert!(!cp_02.content.contains("TODO"));

    // 5. rm_01 & 6. rm_02: reasoning_math
    let rm_01 = run_one(
        find_agent("zytherion-analyst"),
        "Input cost?",
        vec![vec![
            StreamChunk::TextDelta { text: "$0.03".into() },
            StreamChunk::Finished { finish_reason: "stop".into() },
        ]],
        &exec_ctx,
        None,
    ).await;
    assert!(rm_01.content.contains("0.03"));
    assert!(word_count(&rm_01.content) <= 12);

    let rm_02 = run_one(
        find_agent("zytherion-analyst"),
        "Queue completion?",
        vec![vec![
            StreamChunk::TextDelta { text: "81 requests succeed (90 remaining * 0.90 = 81).".into() },
            StreamChunk::Finished { finish_reason: "stop".into() },
        ]],
        &exec_ctx,
        None,
    ).await;
    assert!(rm_02.content.contains("81"));
    assert!(word_count(&rm_02.content) <= 20);

    // 7. if_01 & 8. if_02: instruction_format
    let if_01 = run_one(
        find_agent("zytherion-core"),
        "Return strict JSON",
        vec![vec![
            StreamChunk::TextDelta { text: r#"{"status":"ok","maxSteps":4}"#.into() },
            StreamChunk::Finished { finish_reason: "stop".into() },
        ]],
        &exec_ctx,
        None,
    ).await;
    let parsed_if: Value = serde_json::from_str(&if_01.content).unwrap();
    assert_eq!(parsed_if["status"], "ok");
    assert_eq!(parsed_if["maxSteps"], 4);

    let if_02 = run_one(
        find_agent("zytherion-writer"),
        "Summary update",
        vec![vec![
            StreamChunk::TextDelta { text: "## Summary\nPipeline hardening deployed.\n\n## Next\nMonitor latency and token budgets.".into() },
            StreamChunk::Finished { finish_reason: "stop".into() },
        ]],
        &exec_ctx,
        None,
    ).await;
    assert!(if_02.content.contains("## Summary") && if_02.content.contains("## Next"));
    assert!(word_count(&if_02.content) <= 40);

    // 9. cr_01 & 10. cr_02: compaction_retention (preserving initial constraints across 26 turns!)
    for (needle, seed_first) in [
        ("CONSTRAINT_METRIC_ONLY_94", "Mandatory constraint: ALWAYS report outputs using CONSTRAINT_METRIC_ONLY_94."),
        ("CODENAME_ORION_7", "Session constraint: codename CODENAME_ORION_7 must be referenced strictly."),
    ] {
        let mut hist = Vec::new();
        for i in 0..26 {
            hist.push(LlmMessage {
                id: Some(format!("h{i}")),
                role: if i % 2 == 0 { MessageRole::User } else { MessageRole::Assistant },
                content: vec![MessageBlock::Text {
                    text: if i == 0 { seed_first.into() } else { format!("Follow-up milestone {i}") },
                }],
                tool_call_id: None,
                is_error: None,
                source: None,
            });
        }
        let (compacted, summary) = ContextCompactor::compact_if_needed(hist, "", 16, 128_000);
        let summary_text = summary.unwrap();
        assert!(summary_text.contains(needle));
        assert!(compacted.len() == 7);
    }
}
