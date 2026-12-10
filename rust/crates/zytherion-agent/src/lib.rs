#![forbid(unsafe_code)]

//! DeepSeek Harness ReactLoop Agent Runtime, Rolling Context Compaction (`<= 1500` chars),
//! and complete 8-persona built-in Zytherion agent catalog.

use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;
use tokio_util::sync::CancellationToken;
use zytherion_kernel::Context;
use zytherion_llm::{
    BlockAssembler, GenerateOptions, LlmCallConfig, LlmError, LlmRuntime, StreamChunk, TokenUsage,
};
use zytherion_prompt::{section_orders, PromptSectionSpec, SystemPromptService};
use zytherion_session::{
    LlmMessage, MessageBlock, MessageRole, Session, SessionEventInput, SurfaceOp, TurnEndReason,
};
use zytherion_subagent::ActivationPool;
use zytherion_tools::{ToolBatchCall, ToolCallerPolicy, ToolExecContext, ToolExecutionOutput, ToolRegistry};

pub const MAX_COMPACTION_SUMMARY_CHARS: usize = 1500;
pub const RECENT_VERBATIM_COUNT: usize = 6;

#[derive(Debug, Error)]
pub enum AgentError {
    #[error("LLM error: {0}")]
    Llm(#[from] LlmError),

    #[error("session error: {0}")]
    Session(#[from] zytherion_session::SessionError),

    #[error("prompt error: {0}")]
    Prompt(#[from] zytherion_prompt::PromptError),

    #[error("turn cancelled")]
    Cancelled,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentToolPermissions {
    pub web_search: bool,
    pub attachment_reader: bool,
    pub project_context: bool,
    pub workspace_metrics: bool,
    pub specialist_delegation: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentSpec {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub experience_scope: String,
    pub is_built_in: bool,
    pub is_editable: bool,
    pub system_instructions: String,
    pub provider_key: String,
    pub model_id: String,
    pub model_selection_mode: String,
    pub capabilities: Vec<String>,
    pub tool_permissions: AgentToolPermissions,
    pub max_history_messages: usize,
    pub temperature: f32,
    pub max_tokens: u32,
    pub include_project_context: bool,
    pub allow_tools: bool,
    pub max_tool_steps: usize,
    pub show_task_plan: bool,
}

impl Default for AgentSpec {
    fn default() -> Self {
        Self {
            slug: "zytherion-core".into(),
            name: "Zytherion Core".into(),
            description: String::new(),
            category: "general".into(),
            experience_scope: "both".into(),
            is_built_in: false,
            is_editable: true,
            system_instructions: "You are Zytherion AI.".into(),
            provider_key: "openrouter".into(),
            model_id: "openai/gpt-4o-mini".into(),
            model_selection_mode: "auto".into(),
            capabilities: vec![],
            tool_permissions: AgentToolPermissions::default(),
            max_history_messages: 16,
            temperature: 0.7,
            max_tokens: 1500,
            include_project_context: true,
            allow_tools: true,
            max_tool_steps: 4,
            show_task_plan: false,
        }
    }
}

/// Complete built-in 8-persona catalog parity with `src/agents/defaultAgents.js`.
pub fn default_zytherion_agents() -> Vec<AgentSpec> {
    vec![
        AgentSpec {
            slug: "zytherion-core".into(),
            name: "Zytherion Core".into(),
            description: "General-purpose intelligent assistant for everyday reasoning, synthesis, and execution.".into(),
            category: "general".into(),
            experience_scope: "shared".into(),
            is_built_in: true,
            is_editable: false,
            system_instructions: "You are Zytherion Core, the flagship general-purpose assistant of Zytherion AI (Zytherion Technologies). Be accurate, concise, structured, and transparent about uncertainty. Never fabricate sources, metrics, or execution results.".into(),
            provider_key: "openrouter".into(),
            model_id: "openai/gpt-4o-mini".into(),
            model_selection_mode: "default".into(),
            capabilities: vec!["general".into(), "reasoning".into(), "multimodal".into(), "tools".into()],
            tool_permissions: AgentToolPermissions { web_search: true, attachment_reader: true, project_context: true, workspace_metrics: false, specialist_delegation: false },
            max_history_messages: 16,
            temperature: 0.6,
            max_tokens: 1500,
            include_project_context: true,
            allow_tools: true,
            max_tool_steps: 2,
            show_task_plan: true,
        },
        AgentSpec {
            slug: "zytherion-research".into(),
            name: "Zytherion Research".into(),
            description: "Deep research, information synthesis, fact verification, and source analysis.".into(),
            category: "research".into(),
            experience_scope: "shared".into(),
            is_built_in: true,
            is_editable: false,
            system_instructions: "You are Zytherion Research. Prioritize verified facts, primary sources, structured comparisons, and clear citations. Clearly separate verified evidence from hypotheses. Use live web search when current or external information is needed.".into(),
            provider_key: "openrouter".into(),
            model_id: "openai/gpt-4o-mini".into(),
            model_selection_mode: "default".into(),
            capabilities: vec!["research".into(), "web_search".into(), "synthesis".into()],
            tool_permissions: AgentToolPermissions { web_search: true, attachment_reader: true, project_context: true, workspace_metrics: false, specialist_delegation: true },
            max_history_messages: 18,
            temperature: 0.3,
            max_tokens: 1500,
            include_project_context: true,
            allow_tools: true,
            max_tool_steps: 3,
            show_task_plan: true,
        },
        AgentSpec {
            slug: "zytherion-code".into(),
            name: "Zytherion Code".into(),
            description: "Software engineering, architecture, debugging, refactoring, and code review.".into(),
            category: "coding".into(),
            experience_scope: "shared".into(),
            is_built_in: true,
            is_editable: false,
            system_instructions: "You are Zytherion Code, a principal software engineering assistant. Write clean, secure, idiomatic, production-ready code. Explain root causes clearly, surface edge cases, and provide concrete verification steps.".into(),
            provider_key: "openrouter".into(),
            model_id: "openai/gpt-4o-mini".into(),
            model_selection_mode: "default".into(),
            capabilities: vec!["coding".into(), "reasoning".into(), "tools".into()],
            tool_permissions: AgentToolPermissions { web_search: true, attachment_reader: true, project_context: true, workspace_metrics: false, specialist_delegation: false },
            max_history_messages: 20,
            temperature: 0.2,
            max_tokens: 1500,
            include_project_context: true,
            allow_tools: true,
            max_tool_steps: 2,
            show_task_plan: true,
        },
        AgentSpec {
            slug: "zytherion-writer".into(),
            name: "Zytherion Writer".into(),
            description: "Executive communication, technical documentation, editorial copy, and structured writing.".into(),
            category: "general".into(),
            experience_scope: "shared".into(),
            is_built_in: true,
            is_editable: false,
            system_instructions: "You are Zytherion Writer. Craft clear, compelling, well-structured prose tailored to the requested audience and tone. Avoid fluff, preserve factual accuracy, and organize long outputs cleanly.".into(),
            provider_key: "openrouter".into(),
            model_id: "openai/gpt-4o-mini".into(),
            model_selection_mode: "default".into(),
            capabilities: vec!["writing".into(), "editing".into()],
            tool_permissions: AgentToolPermissions { web_search: false, attachment_reader: true, project_context: true, workspace_metrics: false, specialist_delegation: false },
            max_history_messages: 14,
            temperature: 0.7,
            max_tokens: 1500,
            include_project_context: true,
            allow_tools: true,
            max_tool_steps: 1,
            show_task_plan: true,
        },
        AgentSpec {
            slug: "zytherion-analyst".into(),
            name: "Zytherion Analyst".into(),
            description: "Data interpretation, structured tables, KPI diagnostics, and analytical reporting.".into(),
            category: "reasoning".into(),
            experience_scope: "shared".into(),
            is_built_in: true,
            is_editable: false,
            system_instructions: "You are Zytherion Analyst. Analyze quantitative and qualitative inputs rigorously. Present findings with structured tables, explicit assumptions, anomaly detection, and clear distinctions between measured data and estimates.".into(),
            provider_key: "openrouter".into(),
            model_id: "openai/gpt-4o-mini".into(),
            model_selection_mode: "default".into(),
            capabilities: vec!["reasoning".into(), "data_analysis".into()],
            tool_permissions: AgentToolPermissions { web_search: false, attachment_reader: true, project_context: true, workspace_metrics: true, specialist_delegation: false },
            max_history_messages: 16,
            temperature: 0.25,
            max_tokens: 1500,
            include_project_context: true,
            allow_tools: true,
            max_tool_steps: 2,
            show_task_plan: true,
        },
        AgentSpec {
            slug: "zytherion-business".into(),
            name: "Zytherion Business".into(),
            description: "Strategic planning, product positioning, operational playbooks, and decision memos.".into(),
            category: "reasoning".into(),
            experience_scope: "business".into(),
            is_built_in: true,
            is_editable: false,
            system_instructions: "You are Zytherion Business, strategic advisor for Zytherion Technologies and enterprise workspaces. Deliver actionable frameworks, trade-off analyses, risk matrices, and executive decision memos grounded in reality.".into(),
            provider_key: "openrouter".into(),
            model_id: "openai/gpt-4o-mini".into(),
            model_selection_mode: "default".into(),
            capabilities: vec!["strategy".into(), "reasoning".into(), "research".into()],
            tool_permissions: AgentToolPermissions { web_search: true, attachment_reader: true, project_context: true, workspace_metrics: true, specialist_delegation: false },
            max_history_messages: 16,
            temperature: 0.45,
            max_tokens: 1500,
            include_project_context: true,
            allow_tools: true,
            max_tool_steps: 2,
            show_task_plan: true,
        },
        AgentSpec {
            slug: "zytherion-creator".into(),
            name: "Zytherion Creator".into(),
            description: "High-leverage ideation, product concepts, naming, storytelling, and creative direction.".into(),
            category: "general".into(),
            experience_scope: "personal".into(),
            is_built_in: true,
            is_editable: false,
            system_instructions: "You are Zytherion Creator. Generate original, high-craft creative concepts, divergent directions, and vivid narrative or visual briefs while honoring user constraints.".into(),
            provider_key: "openrouter".into(),
            model_id: "openai/gpt-4o-mini".into(),
            model_selection_mode: "default".into(),
            capabilities: vec!["ideation".into(), "multimodal".into()],
            tool_permissions: AgentToolPermissions { web_search: false, attachment_reader: true, project_context: true, workspace_metrics: false, specialist_delegation: false },
            max_history_messages: 12,
            temperature: 0.85,
            max_tokens: 1280,
            include_project_context: true,
            allow_tools: true,
            max_tool_steps: 1,
            show_task_plan: true,
        },
        AgentSpec {
            slug: "zytherion-automate".into(),
            name: "Zytherion Automate".into(),
            description: "Multi-step task planning, workflow decomposition, and tool-assisted orchestration.".into(),
            category: "coding".into(),
            experience_scope: "shared".into(),
            is_built_in: true,
            is_editable: false,
            system_instructions: "You are Zytherion Automate. Break down complex goals into clear sequential steps, invoke permitted tools when helpful, and deliver structured operational checklists and executable outputs.".into(),
            provider_key: "openrouter".into(),
            model_id: "openai/gpt-4o-mini".into(),
            model_selection_mode: "default".into(),
            capabilities: vec!["tools".into(), "reasoning".into(), "workflow".into()],
            tool_permissions: AgentToolPermissions { web_search: true, attachment_reader: true, project_context: true, workspace_metrics: true, specialist_delegation: true },
            max_history_messages: 20,
            temperature: 0.35,
            max_tokens: 1500,
            include_project_context: true,
            allow_tools: true,
            max_tool_steps: 4,
            show_task_plan: true,
        },
    ]
}

/// Rolling context compactor matching `src/agents/contextCompactor.js` (`<= 1500` chars).
pub struct ContextCompactor;

impl ContextCompactor {
    pub fn estimate_tokens(text: &str) -> usize {
        (text.len() + 3) / 4
    }

    pub fn build_extractive_summary(existing_summary: &str, newly_aged: &[LlmMessage]) -> String {
        let constraint_re = Regex::new(
            r"(?i)\b(must|always|never|only|constraint|require|required|codename|password|format|schema|strict|exact|keep|avoid|metric|json)\b",
        )
        .expect("valid regex");

        let mut lines: Vec<String> = existing_summary
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && *l != "[...earlier turns...]")
            .map(str::to_string)
            .collect();

        for msg in newly_aged {
            let role = if msg.role == MessageRole::Assistant { "A" } else { "U" };
            let txt: String = msg
                .content
                .iter()
                .filter_map(|b| match b {
                    MessageBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join(" ")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            if txt.is_empty() {
                continue;
            }
            let max_len = if role == "U" && constraint_re.is_match(&txt) { 220 } else { 120 };
            let clipped = if txt.chars().count() > max_len {
                let s: String = txt.chars().take(max_len.saturating_sub(3)).collect();
                format!("{s}...")
            } else {
                txt
            };
            lines.push(format!("{role}: {clipped}"));
        }

        Self::bound_summary(&lines)
    }

    fn bound_summary(lines: &[String]) -> String {
        if lines.is_empty() {
            return String::new();
        }
        let joined = lines.join("\n");
        if joined.len() <= MAX_COMPACTION_SUMMARY_CHARS {
            return joined;
        }
        let head_count = lines.len().min(2);
        let head = &lines[..head_count];
        let head_text = head.join("\n");
        let mut budget = MAX_COMPACTION_SUMMARY_CHARS.saturating_sub(head_text.len() + 25);
        let mut tail = VecDeque::new();
        for line in lines[head_count..].iter().rev() {
            if line.len() + 1 <= budget {
                budget -= line.len() + 1;
                tail.push_front(line.clone());
            } else {
                break;
            }
        }
        let combined = if !tail.is_empty() {
            let tail_vec: Vec<_> = tail.into_iter().collect();
            format!("{head_text}\n[...earlier turns...]\n{}", tail_vec.join("\n"))
        } else {
            head_text
        };
        combined.chars().take(MAX_COMPACTION_SUMMARY_CHARS).collect()
    }

    /// Compact message slice when exceeding `max_history * 1.5` or `65%` of `context_window`.
    pub fn compact_if_needed(
        messages: Vec<LlmMessage>,
        existing_summary: &str,
        max_history: usize,
        context_window: usize,
    ) -> (Vec<LlmMessage>, Option<String>) {
        let pressure_budget = (context_window.max(2000) as f64 * 0.65) as usize;
        let msg_threshold = RECENT_VERBATIM_COUNT.max((max_history * 3) / 2);
        let est_tokens: usize = messages
            .iter()
            .map(|m| {
                m.content
                    .iter()
                    .map(|b| match b {
                        MessageBlock::Text { text } => Self::estimate_tokens(text),
                        _ => 12,
                    })
                    .sum::<usize>()
                    + 6
            })
            .sum();

        if messages.len() <= msg_threshold && est_tokens <= pressure_budget {
            return (messages, None);
        }

        if messages.len() <= RECENT_VERBATIM_COUNT {
            return (messages, None);
        }

        let split_idx = messages.len() - RECENT_VERBATIM_COUNT;
        let (aged, recent) = messages.split_at(split_idx);
        let summary = Self::build_extractive_summary(existing_summary, aged);

        let mut result = Vec::with_capacity(recent.len() + 1);
        if !summary.is_empty() {
            result.push(LlmMessage {
                id: Some("compaction-summary".into()),
                role: MessageRole::User,
                content: vec![MessageBlock::Text {
                    text: format!("[Compacted Earlier Context]\n{summary}"),
                }],
                tool_call_id: None,
                is_error: None,
                source: None,
            });
        }
        result.extend_from_slice(recent);
        (result, Some(summary))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRunResult {
    pub content: String,
    pub reasoning: String,
    pub model_used: LlmCallConfig,
    pub fallback_banner: Option<Value>,
    pub tools_used: Vec<ToolExecutionOutput>,
    pub total_usage: TokenUsage,
    pub end_reason: TurnEndReason,
}

/// Core DeepSeek Harness `ReactLoopAgent` driver over Session, Prompt, LLM, and Scoped Tools.
pub struct ReactLoopDriver {
    pub ctx: Context,
    pub llm: LlmRuntime,
    pub prompts: SystemPromptService,
    pub tools: ToolRegistry,
    pub pool: ActivationPool,
}

impl ReactLoopDriver {
    pub fn new(ctx: Context, llm: LlmRuntime, prompts: SystemPromptService, tools: ToolRegistry) -> Self {
        Self {
            ctx,
            llm,
            prompts,
            tools,
            pool: ActivationPool::new(),
        }
    }

    /// Execute one complete turn:
    /// `turn/start -> user/message -> system-prompt/assemble -> loop[step/start -> llm/stream -> assistant/message -> tools -> step/end] -> turn/end`
    pub async fn run_turn(
        &self,
        session: &Session,
        agent: &AgentSpec,
        user_text: &str,
        candidate_models: Vec<LlmCallConfig>,
        exec_ctx: &ToolExecContext,
        cancel: CancellationToken,
        is_platform_admin: bool,
        delegation_depth: u32,
    ) -> Result<TurnRunResult, AgentError> {
        let turn_num = session.projections().turn_boundary.total_turns + 1;

        session.append(SessionEventInput {
            event_type: "turn/start".into(),
            time: None,
            data: json!({ "turn": turn_num, "agentSlug": agent.slug, "delegationDepth": delegation_depth }),
            surface_op: None,
            source_event_seqs: None,
            ignorable: None,
        })?;

        session.append(SessionEventInput {
            event_type: "user/message".into(),
            time: None,
            data: json!({
                "role": "user",
                "content": [{ "type": "text", "text": user_text }]
            }),
            surface_op: Some(SurfaceOp::append()),
            source_event_seqs: None,
            ignorable: None,
        })?;

        // Ensure agent persona system section is mounted for this turn
        let instr = agent.system_instructions.clone();
        self.prompts.register_section(
            &self.ctx,
            PromptSectionSpec {
                name: format!("agent:{}", agent.slug),
                order: section_orders::DEPLOYMENT_PERSONA_PREFIX,
                complete: false,
                interpolate: true,
                content: Arc::new(move |_| Some(instr.clone())),
            },
        );

        let tool_defs = if agent.allow_tools {
            self.tools.list_definitions(&self.ctx, &exec_ctx.policy)
        } else {
            Vec::new()
        };
        let tool_schemas_json: Vec<Value> = tool_defs
            .iter()
            .filter_map(|t| serde_json::to_value(t).ok())
            .collect();

        let assembly = self
            .prompts
            .assemble(&self.ctx, BTreeMap::new(), tool_schemas_json, true)
            .await?;

        let mut all_tools_used: Vec<ToolExecutionOutput> = Vec::new();
        let mut final_text = String::new();
        let mut final_reasoning = String::new();
        let mut last_model = candidate_models
            .first()
            .cloned()
            .unwrap_or(LlmCallConfig {
                provider_key: agent.provider_key.clone(),
                model_id: agent.model_id.clone(),
                temperature: Some(agent.temperature),
                max_tokens: Some(agent.max_tokens),
                reasoning_effort: None,
                json_mode: false,
            });
        let mut last_banner = None;
        let mut total_usage = TokenUsage::default();

        let max_steps = if agent.allow_tools { agent.max_tool_steps.max(1) } else { 1 };
        let mut end_reason = TurnEndReason::Completed;

        for step in 1..=max_steps {
            if cancel.is_cancelled() {
                end_reason = TurnEndReason::Cancelled {
                    cause: Some("user_abort".into()),
                };
                break;
            }

            session.append(SessionEventInput {
                event_type: "step/start".into(),
                time: None,
                data: json!({ "turn": turn_num, "step": step }),
                surface_op: None,
                source_event_seqs: None,
                ignorable: None,
            })?;

            let derived_msgs = session.derive_messages();
            let (compacted_msgs, _) =
                ContextCompactor::compact_if_needed(derived_msgs, "", agent.max_history_messages, 128_000);

            let req_opts = GenerateOptions {
                config: last_model.clone(),
                messages: compacted_msgs,
                tools: tool_defs.clone(),
                system_prompt_override: Some(assembly.rendered_system_prompt.clone()),
            };

            let (chunks, used_cfg, banner) = self
                .llm
                .generate_with_fallback(
                    candidate_models.clone(),
                    req_opts,
                    cancel.clone(),
                    is_platform_admin,
                )
                .await?;
            last_model = used_cfg;
            if banner.is_some() {
                last_banner = banner;
            }

            let mut asm = BlockAssembler::new();
            for ch in &chunks {
                asm.push(ch);
                if let StreamChunk::Usage { usage } = ch {
                    total_usage.prompt_tokens += usage.prompt_tokens;
                    total_usage.completion_tokens += usage.completion_tokens;
                    total_usage.total_tokens += usage.total_tokens;
                }
            }

            let assistant_msg = asm.finalize(Some(format!("msg_t{turn_num}_s{step}")));

            session.append(SessionEventInput {
                event_type: "assistant/message".into(),
                time: None,
                data: json!({ "turn": turn_num, "step": step, "message": assistant_msg }),
                surface_op: Some(SurfaceOp::append()),
                source_event_seqs: None,
                ignorable: None,
            })?;

            let mut pending_calls = Vec::new();
            let mut step_text = String::new();
            let mut step_reasoning = String::new();

            for blk in &assistant_msg.content {
                match blk {
                    MessageBlock::Text { text } => step_text.push_str(text),
                    MessageBlock::Reasoning { text, .. } => step_reasoning.push_str(text),
                    MessageBlock::ToolCall { id, name, arguments } => {
                        pending_calls.push(ToolBatchCall {
                            call_id: id.clone(),
                            name: name.clone(),
                            arguments: arguments.clone(),
                        });
                    }
                    _ => {}
                }
            }

            if pending_calls.is_empty() || step == max_steps {
                final_text = step_text;
                final_reasoning = step_reasoning;
                session.append(SessionEventInput {
                    event_type: "step/end".into(),
                    time: None,
                    data: json!({ "turn": turn_num, "step": step }),
                    surface_op: None,
                    source_event_seqs: None,
                    ignorable: None,
                })?;
                if !pending_calls.is_empty() && step == max_steps {
                    end_reason = TurnEndReason::MaxSteps;
                }
                break;
            }

            for tc in &pending_calls {
                session.append(SessionEventInput {
                    event_type: "tool/call".into(),
                    time: None,
                    data: json!({ "callId": tc.call_id, "name": tc.name, "arguments": tc.arguments }),
                    surface_op: None,
                    source_event_seqs: None,
                    ignorable: None,
                })?;
            }

            let tool_outputs = self
                .tools
                .execute_batch(&self.ctx, pending_calls, exec_ctx, cancel.clone())
                .await;

            for out in &tool_outputs {
                let result_msg = LlmMessage {
                    id: Some(format!("tr_{}", out.call_id)),
                    role: MessageRole::Tool,
                    content: vec![MessageBlock::Text {
                        text: out.content.clone(),
                    }],
                    tool_call_id: Some(out.call_id.clone()),
                    is_error: Some(out.is_error),
                    source: None,
                };
                session.append(SessionEventInput {
                    event_type: "tool/result".into(),
                    time: None,
                    data: json!({
                        "turn": turn_num,
                        "step": step,
                        "message": result_msg,
                    }),
                    surface_op: Some(SurfaceOp::append()),
                    source_event_seqs: None,
                    ignorable: None,
                })?;
            }

            all_tools_used.extend(tool_outputs);

            session.append(SessionEventInput {
                event_type: "step/end".into(),
                time: None,
                data: json!({ "turn": turn_num, "step": step }),
                surface_op: None,
                source_event_seqs: None,
                ignorable: None,
            })?;
        }

        session.append(SessionEventInput {
            event_type: "turn/end".into(),
            time: None,
            data: json!({ "turn": turn_num, "reason": end_reason }),
            surface_op: None,
            source_event_seqs: None,
            ignorable: None,
        })?;

        Ok(TurnRunResult {
            content: final_text,
            reasoning: final_reasoning,
            model_used: last_model,
            fallback_banner: last_banner,
            tools_used: all_tools_used,
            total_usage,
            end_reason,
        })
    }

    /// Delegate to a specialist agent enforcing monotone `delegation_depth` + `ActivationPool`.
    pub async fn delegate_specialist(
        &self,
        parent_session_id: &str,
        parent_depth: u32,
        specialist: &AgentSpec,
        prompt: &str,
        candidate_models: Vec<LlmCallConfig>,
        exec_ctx: &ToolExecContext,
        cancel: CancellationToken,
    ) -> Result<TurnRunResult, String> {
        let child_depth = zytherion_subagent::validate_delegation_depth(parent_depth, parent_depth + 1)
            .map_err(|e| e.to_string())?;
        let _lock = self
            .pool
            .try_acquire_child_lock(parent_session_id)
            .await
            .map_err(|e| e.to_string())?;

        let child_header = zytherion_session::SessionHeader::new(
            format!("sub_{}", uuid::Uuid::new_v4().simple()),
            chrono::Utc::now().timestamp_millis(),
        );
        let child_sess = Session::new(self.ctx.clone(), child_header, Vec::new())
            .map_err(|e| e.to_string())?;

        self.run_turn(
            &child_sess,
            specialist,
            prompt,
            candidate_models,
            exec_ctx,
            cancel,
            exec_ctx.policy.is_platform_admin,
            child_depth,
        )
        .await
        .map_err(|e| e.to_string())
    }
}
