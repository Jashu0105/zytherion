#![forbid(unsafe_code)]

//! DeepSeek Harness System Prompt assembly service (`@deepseek-ai/dsh-system-prompt`):
//! ordered sections, dynamic runtime contexts, `{{VAR}}` template interpolation,
//! `system-prompt/assemble` Cordis waterfall hook, and epoch update emission.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, RwLock};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;
use zytherion_kernel::Context;
use zytherion_session::{LlmMessage, MessageBlock, MessageRole};

#[derive(Debug, Error)]
pub enum PromptError {
    #[error("system-prompt/assemble waterfall failed: {0}")]
    AssembleFailed(String),
}

/// Standard upstream section order anchors (`packages/core/system-prompt/src/index.ts`).
pub mod section_orders {
    pub const HARNESS_IDENTITY: i32 = -1000;
    pub const DEPLOYMENT_PERSONA_PREFIX: i32 = 0;
    pub const PLAN_POLICY: i32 = 500;
    pub const TEAM_POLICY: i32 = 600;
    pub const PTC_ONLY: i32 = 800;
    pub const FILE_REFERENCE: i32 = 900;
    pub const TOOL_BASE: i32 = 1000;
    pub const WORKSPACE_CONTEXT: i32 = 1500;
    pub const MEMORY: i32 = 2000;
}

pub type SectionContentFn = Arc<dyn Fn(&BTreeMap<String, String>) -> Option<String> + Send + Sync>;

#[derive(Clone)]
pub struct PromptSectionSpec {
    pub name: String,
    pub order: i32,
    pub complete: bool,
    pub interpolate: bool,
    pub content: SectionContentFn,
}

#[derive(Clone)]
pub struct PromptContextSpec {
    pub name: String,
    pub required: bool,
    pub interpolate: bool,
    pub content: SectionContentFn,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AssembledSection {
    pub order: i32,
    pub name: String,
    pub text: String,
    pub complete: bool,
    pub interpolate: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AssembledContext {
    pub name: String,
    pub text: String,
    pub required: bool,
    pub interpolate: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PromptPresentation {
    pub sections: Vec<AssembledSection>,
    pub contexts: Vec<AssembledContext>,
    pub variables: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PromptAssembly {
    pub presentation: PromptPresentation,
    pub rendered_system_prompt: String,
    pub rendered_developer_context: Option<String>,
    pub tools: Vec<Value>,
}

impl PromptAssembly {
    /// Produce canonical `system/message` & optional `developer/message` LlmMessages.
    pub fn to_messages(&self) -> Vec<LlmMessage> {
        let mut out = Vec::new();
        if !self.rendered_system_prompt.trim().is_empty() {
            out.push(LlmMessage {
                id: None,
                role: MessageRole::System,
                content: vec![MessageBlock::Text {
                    text: self.rendered_system_prompt.clone(),
                }],
                tool_call_id: None,
                is_error: None,
                source: None,
            });
        }
        if let Some(dev) = &self.rendered_developer_context {
            if !dev.trim().is_empty() {
                out.push(LlmMessage {
                    id: None,
                    role: MessageRole::Developer,
                    content: vec![MessageBlock::Text { text: dev.clone() }],
                    tool_call_id: None,
                    is_error: None,
                    source: None,
                });
            }
        }
        out
    }
}

/// Variable template interpolation replacing `{{KEY}}` markers when enabled.
pub fn interpolate_template(template: &str, vars: &BTreeMap<String, String>) -> String {
    let re = Regex::new(r"\{\{([A-Za-z0-9_.-]+)\}\}").expect("valid regex");
    re.replace_all(template, |caps: &regex::Captures| {
        let key = &caps[1];
        vars.get(key)
            .cloned()
            .unwrap_or_else(|| caps[0].to_string())
    })
    .into_owned()
}

/// Cordis-integrated prompt registry allowing plugins to register reversible sections/variables.
#[derive(Clone, Default)]
pub struct SystemPromptService {
    inner: Arc<RwLock<PromptRegistryState>>,
}

#[derive(Default)]
struct PromptRegistryState {
    next_id: u64,
    sections: BTreeMap<u64, PromptSectionSpec>,
    contexts: BTreeMap<u64, PromptContextSpec>,
    variables: HashMap<String, String>,
}

impl SystemPromptService {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_section(&self, ctx: &Context, spec: PromptSectionSpec) -> u64 {
        let id = {
            let mut guard = self.inner.write().unwrap();
            guard.next_id += 1;
            let id = guard.next_id;
            guard.sections.insert(id, spec);
            id
        };
        let state = self.inner.clone();
        ctx.effect(format!("prompt.section({id})"), move || async move {
            state.write().unwrap().sections.remove(&id);
        });
        id
    }

    pub fn register_context(&self, ctx: &Context, spec: PromptContextSpec) -> u64 {
        let id = {
            let mut guard = self.inner.write().unwrap();
            guard.next_id += 1;
            let id = guard.next_id;
            guard.contexts.insert(id, spec);
            id
        };
        let state = self.inner.clone();
        ctx.effect(format!("prompt.context({id})"), move || async move {
            state.write().unwrap().contexts.remove(&id);
        });
        id
    }

    pub fn set_variable(&self, ctx: &Context, key: impl Into<String>, value: impl Into<String>) {
        let key = key.into();
        let value = value.into();
        self.inner.write().unwrap().variables.insert(key.clone(), value);
        let state = self.inner.clone();
        ctx.effect(format!("prompt.var({key})"), move || async move {
            state.write().unwrap().variables.remove(&key);
        });
    }

    /// Collect sections/contexts, invoke `system-prompt/assemble` waterfall, handle `complete` superseding,
    /// and render interpolated markdown output.
    pub async fn assemble(
        &self,
        ctx: &Context,
        extra_vars: BTreeMap<String, String>,
        tools: Vec<Value>,
        include_optional_context: bool,
    ) -> Result<PromptAssembly, PromptError> {
        let (vars, mut sections, contexts) = {
            let guard = self.inner.read().unwrap();
            let mut merged_vars: BTreeMap<String, String> =
                guard.variables.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
            for (k, v) in extra_vars {
                merged_vars.insert(k, v);
            }

            let mut raw_sections: Vec<AssembledSection> = guard
                .sections
                .values()
                .filter_map(|s| {
                    (s.content)(&merged_vars).map(|text| AssembledSection {
                        order: s.order,
                        name: s.name.clone(),
                        text,
                        complete: s.complete,
                        interpolate: s.interpolate,
                    })
                })
                .collect();
            raw_sections.sort_by(|a, b| a.order.cmp(&b.order).then(a.name.cmp(&b.name)));

            let raw_contexts: Vec<AssembledContext> = guard
                .contexts
                .values()
                .filter(|c| include_optional_context || c.required)
                .filter_map(|c| {
                    (c.content)(&merged_vars).map(|text| AssembledContext {
                        name: c.name.clone(),
                        text,
                        required: c.required,
                        interpolate: c.interpolate,
                    })
                })
                .collect();

            (merged_vars, raw_sections, raw_contexts)
        };

        // Respect `complete = true`: latest complete section supersedes all prior sections
        if let Some(last_complete_idx) = sections.iter().rposition(|s| s.complete) {
            sections = sections.split_off(last_complete_idx);
        }

        let initial_presentation = PromptPresentation {
            sections,
            contexts,
            variables: vars,
        };

        let val = serde_json::to_value(&initial_presentation)
            .map_err(|e| PromptError::AssembleFailed(e.to_string()))?;

        let transformed_val = ctx
            .events()
            .waterfall("system-prompt/assemble", val, Some(ctx), None, |v| {
                Box::pin(async move { Ok(v) })
            })
            .await
            .map_err(|e| PromptError::AssembleFailed(e.to_string()))?;

        let presentation: PromptPresentation = serde_json::from_value(transformed_val)
            .map_err(|e| PromptError::AssembleFailed(e.to_string()))?;

        let rendered_system_prompt = presentation
            .sections
            .iter()
            .map(|s| {
                if s.interpolate {
                    interpolate_template(&s.text, &presentation.variables)
                } else {
                    s.text.clone()
                }
            })
            .filter(|t| !t.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");

        let dev_parts: Vec<String> = presentation
            .contexts
            .iter()
            .map(|c| {
                let txt = if c.interpolate {
                    interpolate_template(&c.text, &presentation.variables)
                } else {
                    c.text.clone()
                };
                format!("## {}\n{}", c.name, txt)
            })
            .filter(|t| !t.trim().is_empty())
            .collect();

        let rendered_developer_context = (!dev_parts.is_empty()).then(|| dev_parts.join("\n\n"));

        let _event_meta = json!({
            "sectionCount": presentation.sections.len(),
            "contextCount": presentation.contexts.len(),
        });

        Ok(PromptAssembly {
            presentation,
            rendered_system_prompt,
            rendered_developer_context,
            tools,
        })
    }
}
