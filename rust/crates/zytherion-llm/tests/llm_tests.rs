#![forbid(unsafe_code)]

use std::sync::Arc;
use serde_json::json;
use tokio_util::sync::CancellationToken;
use zytherion_kernel::Context;
use zytherion_llm::{
    default_model_catalog, select_automatic_model, AdapterCredentials, BlockAssembler,
    GenerateOptions, LlmCallConfig, LlmError, LlmRuntime, MockAdapter, ProviderErrorCode,
    RoutingHints, StreamChunk, TokenUsage, NON_ADMIN_UNAVAILABLE_MSG,
    OPENROUTER_MAX_TOKENS_CAP,
};
use zytherion_session::{LlmMessage, MessageBlock, MessageRole};

#[test]
fn test_openrouter_max_tokens_cap_and_free_catalog_selection() {
    let cfg = LlmCallConfig {
        provider_key: "openrouter".into(),
        model_id: "openai/gpt-4o-mini".into(),
        temperature: Some(0.5),
        max_tokens: Some(4096),
        reasoning_effort: None,
        json_mode: false,
    };
    assert_eq!(cfg.effective_max_tokens(), OPENROUTER_MAX_TOKENS_CAP);

    let catalog = default_model_catalog();
    assert!(catalog.iter().any(|m| m.model_identifier == "openrouter/free"));
    assert!(catalog.iter().any(|m| m.model_identifier == "google/gemma-4-31b-it:free"));

    let chosen = select_automatic_model(
        &catalog,
        &["openrouter"],
        &RoutingHints {
            preferred_category: Some("general".into()),
            requires_tools: true,
            prefer_low_cost: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(chosen.provider_key, "openrouter");
    assert_eq!(chosen.model_identifier, "openai/gpt-4o-mini");
}

#[test]
fn test_block_assembler_reconstructs_text_reasoning_and_tool_calls() {
    let mut asm = BlockAssembler::new();
    asm.push(&StreamChunk::ReasoningDelta {
        text: "Thinking... ".into(),
    });
    asm.push(&StreamChunk::TextDelta {
        text: "Hello ".into(),
    });
    asm.push(&StreamChunk::TextDelta {
        text: "world!".into(),
    });
    asm.push(&StreamChunk::ToolCallStart {
        id: "call_1".into(),
        name: "web_search".into(),
    });
    asm.push(&StreamChunk::ToolCallDelta {
        id: "call_1".into(),
        arguments_delta: r#"{"query":"zytherion"}"#.into(),
    });
    asm.push(&StreamChunk::ToolCallEnd {
        id: "call_1".into(),
    });

    let msg = asm.finalize(Some("msg_1".into()));
    assert_eq!(msg.content.len(), 3);
    assert!(matches!(&msg.content[0], MessageBlock::Reasoning { text, .. } if text == "Thinking... "));
    assert!(matches!(&msg.content[1], MessageBlock::Text { text } if text == "Hello world!"));
    match &msg.content[2] {
        MessageBlock::ToolCall { id, name, arguments } => {
            assert_eq!(id, "call_1");
            assert_eq!(name, "web_search");
            assert_eq!(arguments, &json!({ "query": "zytherion" }));
        }
        other => panic!("unexpected block {other:?}"),
    }
}

#[tokio::test]
async fn test_fallback_on_http_402_and_role_safe_masking() {
    let ctx = Context::root();
    let rt = LlmRuntime::new(ctx);

    let failing_adapter = MockAdapter::new(
        "expensive",
        vec![Err(LlmError::new(
            "expensive",
            ProviderErrorCode::InsufficientCredits,
            "OpenRouter HTTP 402: Requested 3072 tokens, can afford 2385",
        ))],
    );
    let working_adapter = MockAdapter::new(
        "openrouter",
        vec![Ok(vec![
            StreamChunk::TextDelta {
                text: "Fallback answer!".into(),
            },
            StreamChunk::Usage {
                usage: TokenUsage {
                    prompt_tokens: 10,
                    completion_tokens: 5,
                    total_tokens: 15,
                    reasoning_tokens: None,
                    cached_tokens: None,
                },
            },
            StreamChunk::Finished {
                finish_reason: "stop".into(),
            },
        ])],
    );

    rt.register_adapter("expensive", Arc::new(failing_adapter));
    rt.register_adapter("openrouter", Arc::new(working_adapter));
    rt.set_credentials(AdapterCredentials {
        provider_key: "expensive".into(),
        api_key: "sk-1".into(),
        base_url: None,
        organization_header: None,
        attribution_referer: None,
        attribution_title: None,
    });
    rt.set_credentials(AdapterCredentials {
        provider_key: "openrouter".into(),
        api_key: "sk-2".into(),
        base_url: None,
        organization_header: None,
        attribution_referer: None,
        attribution_title: None,
    });

    let opts = GenerateOptions {
        config: LlmCallConfig {
            provider_key: "expensive".into(),
            model_id: "anthropic/claude-sonnet-5.5".into(),
            temperature: None,
            max_tokens: Some(1500),
            reasoning_effort: None,
            json_mode: false,
        },
        messages: vec![LlmMessage {
            id: None,
            role: MessageRole::User,
            content: vec![MessageBlock::Text { text: "Hi".into() }],
            tool_call_id: None,
            is_error: None,
            source: None,
        }],
        tools: vec![],
        system_prompt_override: None,
    };

    let (chunks, used, banner) = rt
        .generate_with_fallback(
            vec![
                opts.config.clone(),
                LlmCallConfig {
                    provider_key: "openrouter".into(),
                    model_id: "openai/gpt-4o-mini".into(),
                    temperature: None,
                    max_tokens: Some(1500),
                    reasoning_effort: None,
                    json_mode: false,
                },
            ],
            opts.clone(),
            CancellationToken::new(),
            false,
        )
        .await
        .unwrap();

    assert_eq!(used.model_id, "openai/gpt-4o-mini");
    assert!(banner.is_some());
    assert!(chunks
        .iter()
        .any(|c| matches!(c, StreamChunk::TextDelta { text } if text == "Fallback answer!")));
    assert_eq!(rt.meter.snapshot().total_tokens, 15);

    // Non-admin user error masking check
    let masked = LlmError::new(
        "openrouter",
        ProviderErrorCode::InsufficientCredits,
        "secret balance leak",
    )
    .apply_role_safe(false);
    assert_eq!(masked.public_message, NON_ADMIN_UNAVAILABLE_MSG);
}
