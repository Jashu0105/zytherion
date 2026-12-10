#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCapabilities {
    pub streaming: bool,
    pub tools: bool,
    pub vision: bool,
    pub reasoning: bool,
    pub json_mode: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPricing {
    pub input_per_1m: Option<f64>,
    pub output_per_1m: Option<f64>,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub provider_key: String,
    pub model_identifier: String,
    pub display_name: String,
    pub description: String,
    pub categories: Vec<String>,
    pub capabilities: ModelCapabilities,
    pub context_window: u32,
    pub max_output_tokens: u32,
    pub pricing: ModelPricing,
    pub is_default: bool,
    pub sort_order: i32,
}

#[derive(Debug, Clone, Default)]
pub struct RoutingHints {
    pub preferred_category: Option<String>,
    pub requires_vision: bool,
    pub requires_tools: bool,
    pub requires_reasoning: bool,
    pub estimated_prompt_tokens: u32,
    pub prefer_low_cost: bool,
}

/// Complete default model catalog matching `src/providers/modelRegistry.js`
/// with `$0` free OpenRouter models + `openai/gpt-4o-mini` budget-safe default.
pub fn default_model_catalog() -> Vec<CatalogModel> {
    vec![
        CatalogModel {
            provider_key: "openrouter".into(),
            model_identifier: "openai/gpt-4o-mini".into(),
            display_name: "GPT-4o Mini (via OpenRouter)".into(),
            description: "Fast, budget-safe general and coding model with vision and tool support.".into(),
            categories: vec!["general".into(), "fast".into(), "coding".into(), "multimodal".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: true, reasoning: false, json_mode: true },
            context_window: 128_000,
            max_output_tokens: 16_384,
            pricing: ModelPricing { input_per_1m: Some(0.15), output_per_1m: Some(0.60), source: "configured".into() },
            is_default: true,
            sort_order: 5,
        },
        CatalogModel {
            provider_key: "openrouter".into(),
            model_identifier: "deepseek/deepseek-r1-0528:free".into(),
            display_name: "DeepSeek R1 Agent (Free)".into(),
            description: "Free DeepSeek R1 reasoning and autonomous coding/research agent model via OpenRouter.".into(),
            categories: vec!["reasoning".into(), "coding".into(), "research".into(), "general".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: false, reasoning: true, json_mode: true },
            context_window: 163_840,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(0.0), output_per_1m: Some(0.0), source: "configured".into() },
            is_default: false,
            sort_order: 7,
        },
        CatalogModel {
            provider_key: "openrouter".into(),
            model_identifier: "deepseek/deepseek-chat-v3-0324:free".into(),
            display_name: "DeepSeek V3 Agent (Free)".into(),
            description: "Free DeepSeek V3 fast general, tool-calling, and coding agent model via OpenRouter.".into(),
            categories: vec!["general".into(), "coding".into(), "fast".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: false, reasoning: false, json_mode: true },
            context_window: 163_840,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(0.0), output_per_1m: Some(0.0), source: "configured".into() },
            is_default: false,
            sort_order: 8,
        },
        CatalogModel {
            provider_key: "openrouter".into(),
            model_identifier: "openrouter/free".into(),
            display_name: "OpenRouter Free Auto-Router".into(),
            description: "Automatically routes to a working $0 free OpenRouter model with tool/vision support.".into(),
            categories: vec!["general".into(), "fast".into(), "coding".into(), "research".into(), "reasoning".into(), "multimodal".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: true, reasoning: true, json_mode: true },
            context_window: 200_000,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(0.0), output_per_1m: Some(0.0), source: "configured".into() },
            is_default: false,
            sort_order: 10,
        },
        CatalogModel {
            provider_key: "openrouter".into(),
            model_identifier: "google/gemma-4-31b-it:free".into(),
            display_name: "Google Gemma 4 31B (Free)".into(),
            description: "Free multimodal Gemma 4 31B model with vision, tool use, and 262K context.".into(),
            categories: vec!["general".into(), "coding".into(), "research".into(), "multimodal".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: true, reasoning: false, json_mode: true },
            context_window: 262_144,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(0.0), output_per_1m: Some(0.0), source: "configured".into() },
            is_default: false,
            sort_order: 20,
        },
        CatalogModel {
            provider_key: "openrouter".into(),
            model_identifier: "google/gemma-4-26b-a4b-it:free".into(),
            display_name: "Google Gemma 4 26B A4B (Free)".into(),
            description: "Fast $0 MoE Gemma 4 model supporting vision, tool calls, and 262K context.".into(),
            categories: vec!["general".into(), "fast".into(), "coding".into(), "multimodal".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: true, reasoning: false, json_mode: true },
            context_window: 262_144,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(0.0), output_per_1m: Some(0.0), source: "configured".into() },
            is_default: false,
            sort_order: 30,
        },
        CatalogModel {
            provider_key: "openrouter".into(),
            model_identifier: "nvidia/nemotron-3-ultra-550b-a55b:free".into(),
            display_name: "NVIDIA Nemotron 3 Ultra (Free)".into(),
            description: "Free 1M-context reasoning and agent orchestration model from NVIDIA.".into(),
            categories: vec!["reasoning".into(), "research".into(), "coding".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: false, reasoning: true, json_mode: true },
            context_window: 1_000_000,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(0.0), output_per_1m: Some(0.0), source: "configured".into() },
            is_default: false,
            sort_order: 40,
        },
        CatalogModel {
            provider_key: "openrouter".into(),
            model_identifier: "nvidia/nemotron-3.5-lightning:free".into(),
            display_name: "NVIDIA Nemotron 3.5 Lightning (Free)".into(),
            description: "High-speed $0 1M-context model tuned for responsive agent and tool workflows.".into(),
            categories: vec!["general".into(), "fast".into(), "coding".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: false, reasoning: false, json_mode: true },
            context_window: 1_000_000,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(0.0), output_per_1m: Some(0.0), source: "configured".into() },
            is_default: false,
            sort_order: 50,
        },
        CatalogModel {
            provider_key: "openrouter".into(),
            model_identifier: "baidu/ernie-5.5-flash-preview:free".into(),
            display_name: "Baidu ERNIE 5.5 Flash (Free)".into(),
            description: "Free 1M-context coding, research, and fast synthesis model with tool calling.".into(),
            categories: vec!["coding".into(), "research".into(), "general".into(), "fast".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: false, reasoning: true, json_mode: true },
            context_window: 1_024_000,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(0.0), output_per_1m: Some(0.0), source: "configured".into() },
            is_default: false,
            sort_order: 60,
        },
        CatalogModel {
            provider_key: "openrouter".into(),
            model_identifier: "recursive/flint-v1.1:free".into(),
            display_name: "Recursive Flint (Free)".into(),
            description: "Free 262K-context agentic coding and tool-use specialist model.".into(),
            categories: vec!["coding".into(), "reasoning".into(), "general".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: false, reasoning: true, json_mode: true },
            context_window: 262_144,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(0.0), output_per_1m: Some(0.0), source: "configured".into() },
            is_default: false,
            sort_order: 70,
        },
        CatalogModel {
            provider_key: "openai".into(),
            model_identifier: "gpt-4o-mini".into(),
            display_name: "GPT-4o Mini (Direct OpenAI)".into(),
            description: "Direct OpenAI endpoint for low-latency multimodal and tool workflows.".into(),
            categories: vec!["general".into(), "fast".into(), "coding".into(), "multimodal".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: true, reasoning: false, json_mode: true },
            context_window: 128_000,
            max_output_tokens: 16_384,
            pricing: ModelPricing { input_per_1m: Some(0.15), output_per_1m: Some(0.60), source: "configured".into() },
            is_default: false,
            sort_order: 110,
        },
        CatalogModel {
            provider_key: "anthropic".into(),
            model_identifier: "claude-3-5-sonnet-latest".into(),
            display_name: "Claude 3.5 Sonnet (Direct Anthropic)".into(),
            description: "Direct Anthropic model for nuanced analysis, coding, and executive writing.".into(),
            categories: vec!["general".into(), "coding".into(), "research".into(), "reasoning".into(), "multimodal".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: true, reasoning: true, json_mode: false },
            context_window: 200_000,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(3.0), output_per_1m: Some(15.0), source: "configured".into() },
            is_default: false,
            sort_order: 210,
        },
        CatalogModel {
            provider_key: "gemini".into(),
            model_identifier: "gemini-2.5-flash".into(),
            display_name: "Gemini 2.5 Flash (Direct Google)".into(),
            description: "High-speed Google Gemini model with massive context and multimodal input.".into(),
            categories: vec!["general".into(), "fast".into(), "research".into(), "multimodal".into()],
            capabilities: ModelCapabilities { streaming: true, tools: true, vision: true, reasoning: true, json_mode: true },
            context_window: 1_000_000,
            max_output_tokens: 8_192,
            pricing: ModelPricing { input_per_1m: Some(0.15), output_per_1m: Some(0.60), source: "configured".into() },
            is_default: false,
            sort_order: 310,
        },
    ]
}

/// Deterministic budget-safe automatic model selection prioritizing enabled providers, capabilities, and cost.
pub fn select_automatic_model<'a>(
    models: &'a [CatalogModel],
    enabled_providers: &[&str],
    hints: &RoutingHints,
) -> Option<&'a CatalogModel> {
    let mut candidates: Vec<&CatalogModel> = models
        .iter()
        .filter(|m| enabled_providers.contains(&m.provider_key.as_str()))
        .filter(|m| !hints.requires_vision || m.capabilities.vision)
        .filter(|m| !hints.requires_tools || m.capabilities.tools)
        .filter(|m| !hints.requires_reasoning || m.capabilities.reasoning)
        .filter(|m| m.context_window >= hints.estimated_prompt_tokens)
        .collect();

    if candidates.is_empty() {
        return None;
    }

    candidates.sort_by_key(|m| {
        let cat_match = hints
            .preferred_category
            .as_deref()
            .is_some_and(|c| m.categories.iter().any(|mc| mc == c));
        let cost = m.pricing.input_per_1m.unwrap_or(99.0) + m.pricing.output_per_1m.unwrap_or(99.0);
        let cost_rank = if hints.prefer_low_cost {
            (cost * 1000.0) as i64
        } else {
            0
        };
        (!cat_match, !m.is_default, cost_rank, m.sort_order)
    });

    candidates.into_iter().next()
}

pub fn compute_estimated_cost(model: Option<&CatalogModel>, prompt_tokens: u64, completion_tokens: u64) -> f64 {
    let Some(m) = model else { return 0.0 };
    let in_rate = m.pricing.input_per_1m.unwrap_or(0.0);
    let out_rate = m.pricing.output_per_1m.unwrap_or(0.0);
    ((prompt_tokens as f64) * in_rate + (completion_tokens as f64) * out_rate) / 1_000_000.0
}
