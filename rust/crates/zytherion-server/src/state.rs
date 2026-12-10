#![forbid(unsafe_code)]

use std::sync::Arc;
use std::time::Duration;
use zytherion_agent::ReactLoopDriver;
use zytherion_db::Database;
use zytherion_kernel::Context;
use zytherion_llm::LlmRuntime;
use zytherion_prompt::SystemPromptService;
use zytherion_security::RuntimeConfig;
use zytherion_session::SessionStore;
use zytherion_tools::builtin::register_builtin_capabilities;
use zytherion_tools::ToolRegistry;

use crate::middleware::RateLimiter;

#[derive(Clone)]
pub struct AppState {
    pub config: RuntimeConfig,
    pub db: Database,
    pub kernel: Context,
    pub sessions: SessionStore,
    pub llm: LlmRuntime,
    pub tools: ToolRegistry,
    pub driver: Arc<ReactLoopDriver>,
    pub frontend_dir: Option<std::path::PathBuf>,
    pub auth_limiter: RateLimiter,
    pub chat_limiter: RateLimiter,
    pub admin_limiter: RateLimiter,
}

impl AppState {
    pub fn build(config: RuntimeConfig, db: Database, frontend_dir: Option<std::path::PathBuf>) -> Self {
        let kernel = Context::root();
        let sessions = SessionStore::new(kernel.clone());
        let llm = LlmRuntime::new(kernel.clone());
        llm.register_default_adapters();
        if let Some(key) = &config.openrouter_api_key {
            llm.set_credentials(zytherion_llm::AdapterCredentials {
                provider_key: "openrouter".into(),
                api_key: key.clone(),
                base_url: None,
                organization_header: None,
                attribution_referer: Some(config.frontend_url.clone()),
                attribution_title: Some("Zytherion AI".into()),
            });
        }

        let prompts = SystemPromptService::new();
        let tools = ToolRegistry::new();
        let _ = register_builtin_capabilities(&tools, &kernel);
        let driver = Arc::new(ReactLoopDriver::new(
            kernel.clone(),
            llm.clone(),
            prompts,
            tools.clone(),
        ));

        Self {
            config,
            db,
            kernel,
            sessions,
            llm,
            tools,
            driver,
            frontend_dir,
            auth_limiter: RateLimiter::new(Duration::from_secs(15 * 60), 20),
            chat_limiter: RateLimiter::new(Duration::from_secs(60), 60),
            admin_limiter: RateLimiter::new(Duration::from_secs(60), 30),
        }
    }
}
