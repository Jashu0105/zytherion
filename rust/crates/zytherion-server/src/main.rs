#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::path::PathBuf;
use clap::{Parser, Subcommand};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;
use zytherion_agent::{default_zytherion_agents, ReactLoopDriver};
use zytherion_db::Database;
use zytherion_kernel::{BundleLayer, Context, ProfileComposition};
use zytherion_llm::{LlmCallConfig, LlmRuntime};
use zytherion_prompt::SystemPromptService;
use zytherion_security::RuntimeConfig;
use zytherion_session::{Session, SessionHeader};
use zytherion_tools::builtin::register_builtin_capabilities;
use zytherion_tools::{ToolCallerPolicy, ToolExecContext, ToolRegistry};
use zytherion_server::create_router;
use zytherion_server::state::AppState;

#[derive(Parser)]
#[command(name = "zytherion", about = "Zytherion AI Native Rust Server & DeepSeek Harness CLI")]
struct Cli {
    #[arg(long, default_value = "base")]
    profile: String,

    #[arg(long, env = "PORT", default_value_t = 3000)]
    port: u16,

    #[arg(long)]
    frontend_dir: Option<PathBuf>,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the production HTTP + SSE API server
    Serve,
    /// Evaluate profile bundle layers and emit resolved plugin table JSON without secrets
    DumpConfig,
    /// Run a single headless agent turn using DeepSeek Harness ReactLoopDriver
    Headless {
        #[arg(long)]
        prompt: String,
        #[arg(long, default_value = "zytherion-core")]
        agent: String,
    },
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _ = dotenvy::dotenv();
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("info".parse()?))
        .init();

    let cli = Cli::parse();
    let mut cfg = RuntimeConfig::from_env()?;
    cfg.port = cli.port;

    match cli.command.unwrap_or(Commands::Serve) {
        Commands::DumpConfig => {
            let mut comp = ProfileComposition::new();
            let base = format!(
                "- insert:\n    - id: core-session\n      name: \"zytherion-session\"\n    - id: core-agent\n      name: \"zytherion-agent\"\n      config:\n        profile: \"{}\"\n",
                cli.profile
            );
            comp.apply_layer(&BundleLayer {
                layer_name: cli.profile,
                operations: ProfileComposition::parse_yaml_ops(&base)?,
            })?;
            println!("{}", serde_json::to_string_pretty(&comp.active_rows())?);
        }
        Commands::Headless { prompt, agent } => {
            let ctx = Context::root();
            let llm = LlmRuntime::new(ctx.clone());
            llm.register_default_adapters();
            if let Some(key) = &cfg.openrouter_api_key {
                llm.set_credentials(zytherion_llm::AdapterCredentials {
                    provider_key: "openrouter".into(),
                    api_key: key.clone(),
                    base_url: None,
                    organization_header: None,
                    attribution_referer: Some(cfg.frontend_url.clone()),
                    attribution_title: Some("Zytherion AI".into()),
                });
            }
            let prompts = SystemPromptService::new();
            let tools = ToolRegistry::new();
            register_builtin_capabilities(&tools, &ctx)?;
            let driver = ReactLoopDriver::new(ctx.clone(), llm, prompts, tools);
            let agents = default_zytherion_agents();
            let spec = agents
                .into_iter()
                .find(|a| a.slug == agent)
                .unwrap_or_else(|| default_zytherion_agents().into_iter().next().unwrap());
            let sess = Session::new(ctx, SessionHeader::new("headless", 0), vec![])?;
            let exec_ctx = ToolExecContext {
                call_id: "headless".into(),
                policy: ToolCallerPolicy::default(),
                attachment_texts: vec![],
                project_snapshot: None,
                metrics_snapshot: None,
                http_client: reqwest::Client::new(),
                tavily_api_key: cfg.tavily_api_key.clone(),
                serper_api_key: cfg.serper_api_key.clone(),
            };
            let res = driver
                .run_turn(
                    &sess,
                    &spec,
                    &prompt,
                    vec![LlmCallConfig {
                        provider_key: spec.provider_key.clone(),
                        model_id: spec.model_id.clone(),
                        temperature: Some(spec.temperature),
                        max_tokens: Some(spec.max_tokens),
                        reasoning_effort: None,
                        json_mode: false,
                    }],
                    &exec_ctx,
                    CancellationToken::new(),
                    true,
                    0,
                )
                .await?;
            println!("{}", res.content);
        }
        Commands::Serve => {
            let db = Database::connect(&cfg).await?;
            if let Err(e) = zytherion_db::bootstrap::bootstrap_zytherion_organization(&db, &cfg).await {
                tracing::warn!("Startup organization bootstrap skipped: {e}");
            }
            let db_mode = db.mode();
            let fe_dir = cli.frontend_dir.or_else(|| {
                let wasm_dist = PathBuf::from("../dist");
                if wasm_dist.exists() {
                    Some(wasm_dist)
                } else if PathBuf::from("./dist").exists() {
                    Some(PathBuf::from("./dist"))
                } else {
                    None
                }
            });
            let state = AppState::build(cfg.clone(), db, fe_dir);
            let app = create_router(state);
            let addr = SocketAddr::from(([0, 0, 0, 0], cfg.port));
            tracing::info!("Zytherion AI Rust Core listening on http://{addr} (db={db_mode})");
            let listener = TcpListener::bind(addr).await?;
            axum::serve(listener, app)
                .with_graceful_shutdown(shutdown_signal())
                .await?;
        }
    }

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => { tracing::info!("SIGINT received, shutting down gracefully..."); }
        _ = terminate => { tracing::info!("SIGTERM received, shutting down gracefully..."); }
    }
}
