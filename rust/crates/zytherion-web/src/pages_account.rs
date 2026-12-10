#![forbid(unsafe_code)]

use leptos::prelude::*;
use leptos::task::spawn_local;
use serde_json::{json, Value};

use crate::api::{api_request, apply_theme, clear_session, current_theme, navigate_to};

#[component]
pub fn ProfilePage() -> impl IntoView {
    let (user, set_user) = signal::<Option<Value>>(None);
    let (cur_pw, set_cur_pw) = signal(String::new());
    let (new_pw, set_new_pw) = signal(String::new());
    let (status_msg, set_status_msg) = signal::<Option<String>>(None);

    spawn_local(async move {
        if let Ok(val) = api_request("GET", "/api/user/profile", None, true).await {
            set_user.set(Some(val["user"].clone()));
        }
    });

    let on_change_pw = move |ev: leptos::ev::SubmitEvent| {
        ev.prevent_default();
        let c = cur_pw.get();
        let n = new_pw.get();
        spawn_local(async move {
            let res = api_request(
                "POST",
                "/api/user/change-password",
                Some(json!({ "currentPassword": c, "newPassword": n })),
                true,
            )
            .await;
            set_status_msg.set(Some(match res {
                Ok(v) => v["message"].as_str().unwrap_or("Password changed").to_string(),
                Err(e) => e,
            }));
        });
    };

    view! {
        <div class="container">
            <header class="header-card">
                <div class="brand-mini">
                    <img src="/assets/logo.jpeg" alt="Zytherion AI" />
                    <div>
                        <h1 class="page-title">"Account & Organization Profile"</h1>
                        <div class="page-subtitle">"Zytherion AI • Identity & Access"</div>
                    </div>
                </div>
                <nav class="topbar-actions">
                    <a href="/" class="z-btn">"← Workspace"</a>
                    <a href="/settings.html" class="z-btn">"Settings"</a>
                    <button class="z-btn z-btn-danger" type="button" on:click=move |_| { clear_session(); navigate_to("/login.html"); }>"Sign Out"</button>
                </nav>
            </header>

            <section class="card">
                <div class="section-head">
                    <div>
                        <h2>"Identity & Workspace Membership"</h2>
                        <p>"Verified profile details linked to your active organization context."</p>
                    </div>
                    <span class="z-badge">
                        {move || user.get().and_then(|u| u["verified"].as_bool()).map(|v| if v { "Verified" } else { "Pending" }).unwrap_or("Loading...")}
                    </span>
                </div>
                <div class="kv-row">
                    <span class="kv-label">"Display Name"</span>
                    <span class="kv-val">{move || user.get().and_then(|u| u["name"].as_str().map(str::to_string)).unwrap_or_else(|| "Loading...".into())}</span>
                </div>
                <div class="kv-row">
                    <span class="kv-label">"Email"</span>
                    <span class="kv-val">{move || user.get().and_then(|u| u["email"].as_str().map(str::to_string)).unwrap_or_else(|| "Loading...".into())}</span>
                </div>
                <div class="kv-row">
                    <span class="kv-label">"Organization"</span>
                    <span class="kv-val">{move || user.get().and_then(|u| u["organizationName"].as_str().map(str::to_string)).unwrap_or_else(|| "Loading...".into())}</span>
                </div>
                <div class="kv-row">
                    <span class="kv-label">"Organization Role"</span>
                    <span class="kv-val">{move || user.get().and_then(|u| u["role"].as_str().map(str::to_string)).unwrap_or_else(|| "Loading...".into())}</span>
                </div>
            </section>

            <section class="card">
                <h2>"Security — Change Password"</h2>
                {move || status_msg.get().map(|m| view! { <div class="alert-box" style="display:block;margin:8px 0;">{m}</div> })}
                <form on:submit=on_change_pw>
                    <input class="z-input" type="password" placeholder="Current password" prop:value=move || cur_pw.get() on:input=move |ev| set_cur_pw.set(event_target_value(&ev)) style="margin-bottom:8px;" />
                    <input class="z-input" type="password" placeholder="New password" prop:value=move || new_pw.get() on:input=move |ev| set_new_pw.set(event_target_value(&ev)) style="margin-bottom:8px;" />
                    <button class="z-btn z-btn-primary" type="submit">"Update Password"</button>
                </form>
            </section>
        </div>
    }
}

#[component]
pub fn SettingsPage() -> impl IntoView {
    let (active_sec, set_active_sec) = signal("account".to_string());
    let (search, set_search) = signal(String::new());
    let (theme, set_theme) = signal(current_theme());
    let (user, set_user) = signal::<Option<Value>>(None);
    let (models, set_models) = signal::<Vec<Value>>(vec![]);
    let (providers, set_providers) = signal::<Vec<Value>>(vec![]);
    let (agents, set_agents) = signal::<Vec<Value>>(vec![]);
    let (prompts, set_prompts) = signal::<Vec<Value>>(vec![]);
    let (usage_summary, set_usage_summary) = signal::<Option<Value>>(None);
    let (usage_records, set_usage_records) = signal::<Vec<Value>>(vec![]);
    let (audit_logs, set_audit_logs) = signal::<Vec<Value>>(vec![]);
    let (notice, set_notice) = signal::<Option<(bool, String)>>(None);

    // Preferences state
    let (compact_mode, set_compact_mode) = signal(false);
    let (send_on_enter, set_send_on_enter) = signal(true);
    let (show_token_usage, set_show_token_usage) = signal(true);
    let (custom_instructions, set_custom_instructions) = signal(String::new());

    // Org settings state
    let (allow_custom_agents, set_allow_custom_agents) = signal(true);
    let (allow_web_search, set_allow_web_search) = signal(true);

    // Provider editing state
    let (edit_prov_key, set_edit_prov_key) = signal::<Option<String>>(None);
    let (edit_prov_api_key, set_edit_prov_api_key) = signal(String::new());
    let (edit_prov_base_url, set_edit_prov_base_url) = signal(String::new());

    // Prompt creation state
    let (new_prompt_title, set_new_prompt_title) = signal(String::new());
    let (new_prompt_cat, set_new_prompt_cat) = signal("general".to_string());
    let (new_prompt_content, set_new_prompt_content) = signal(String::new());

    // Account deletion state
    let (del_confirm_pw, set_del_confirm_pw) = signal(String::new());
    let (del_confirm_text, set_del_confirm_text) = signal(String::new());

    let reload_all = move || {
        spawn_local(async move {
            if let Ok(p) = api_request("GET", "/api/user/profile", None, true).await {
                let is_admin = p["user"]["isPlatformAdmin"].as_bool().unwrap_or(false);
                set_user.set(Some(p["user"].clone()));
                if is_admin {
                    if let Ok(pr) = api_request("GET", "/api/providers", None, true).await {
                        set_providers.set(pr["providers"].as_array().cloned().unwrap_or_default());
                    }
                    if let Ok(logs) = api_request("GET", "/api/org/audit-logs", None, true).await {
                        set_audit_logs.set(logs["logs"].as_array().cloned().unwrap_or_default());
                    }
                }
            }
            if let Ok(s) = api_request("GET", "/api/user/settings", None, true).await {
                let prefs = &s["settings"];
                if let Some(b) = prefs["compactMode"].as_bool() { set_compact_mode.set(b); }
                if let Some(b) = prefs["sendOnEnter"].as_bool() { set_send_on_enter.set(b); }
                if let Some(b) = prefs["showTokenUsage"].as_bool() { set_show_token_usage.set(b); }
                if let Some(ci) = prefs["customInstructions"].as_str() { set_custom_instructions.set(ci.to_string()); }
            }
            if let Ok(org) = api_request("GET", "/api/org", None, true).await {
                let os = &org["settings"];
                if let Some(b) = os["allowCustomAgents"].as_bool() { set_allow_custom_agents.set(b); }
                if let Some(b) = os["allowExternalWebSearch"].as_bool() { set_allow_web_search.set(b); }
            }
            if let Ok(m) = api_request("GET", "/api/models", None, true).await {
                set_models.set(m["models"].as_array().cloned().unwrap_or_default());
            }
            if let Ok(a) = api_request("GET", "/api/agents", None, true).await {
                set_agents.set(a["agents"].as_array().cloned().unwrap_or_default());
            }
            if let Ok(pr) = api_request("GET", "/api/user/prompts", None, true).await {
                set_prompts.set(pr["prompts"].as_array().cloned().unwrap_or_default());
            }
            if let Ok(u) = api_request("GET", "/api/usage/summary", None, true).await {
                set_usage_summary.set(Some(u["summary"].clone()));
                set_usage_records.set(u["records"].as_array().cloned().unwrap_or_default());
            }
        });
    };

    reload_all();

    let is_admin = move || {
        user.get()
            .and_then(|u| u["isPlatformAdmin"].as_bool())
            .unwrap_or(false)
    };

    view! {
        <div class="page-shell">
            <header class="topbar-card">
                <div class="brand-mini">
                    <img src="/assets/logo.jpeg" alt="Zytherion AI" />
                    <div>
                        <h1 class="page-title">"Settings & Controls"</h1>
                        <div class="page-subtitle">
                            {move || user.get().and_then(|u| u["organizationName"].as_str().map(str::to_string)).unwrap_or_else(|| "Zytherion Workspace".into())}
                        </div>
                    </div>
                </div>
                <nav class="topbar-actions">
                    <a href="/" class="z-btn">"← Workspace"</a>
                    <a href="/profile.html" class="z-btn">"Profile"</a>
                    <button type="button" class="z-btn z-btn-danger" on:click=move |_| { clear_session(); navigate_to("/login.html"); }>"Sign Out"</button>
                </nav>
            </header>

            {move || notice.get().map(|(ok, n)| {
                let cls = if ok { "alert-box success" } else { "alert-box error" };
                view! { <div class=cls style="display:block;margin-bottom:12px;">{n}</div> }
            })}

            <div class="settings-layout">
                <aside class="settings-nav-panel">
                    <div class="z-search-field">
                        <input
                            type="search"
                            class="z-input"
                            placeholder="Search settings..."
                            prop:value=move || search.get()
                            on:input=move |ev| set_search.set(event_target_value(&ev))
                        />
                    </div>
                    <nav class="settings-nav-list">
                        {[
                            ("account", "Account & Security", false),
                            ("appearance", "Preferences & Appearance", false),
                            ("ai-models", "AI Models & Routing", false),
                            ("providers", "Providers & API Keys", true),
                            ("agents", "Agents & Capabilities", false),
                            ("prompts", "Personalization & Prompts", false),
                            ("organization", "Organization & Audit Log", false),
                            ("usage", "Usage & Telemetry", false),
                        ].into_iter().map(|(id, label, admin_only)| {
                            let label_lower = label.to_lowercase();
                            view! {
                                <Show when=move || (!admin_only || is_admin()) && (search.get().trim().is_empty() || label_lower.contains(&search.get().to_lowercase()))>
                                    <button
                                        type="button"
                                        class=move || if active_sec.get() == id { "settings-nav-item active" } else { "settings-nav-item" }
                                        on:click=move |_| set_active_sec.set(id.to_string())
                                    >
                                        {label}
                                    </button>
                                </Show>
                            }
                        }).collect::<Vec<_>>()}
                    </nav>
                </aside>

                <main class="settings-content">
                    <Show when=move || active_sec.get() == "account">
                        <section class="settings-section active card">
                            <h2>"Account & Security"</h2>
                            <p>"Signed in as " {move || user.get().and_then(|u| u["email"].as_str().map(str::to_string)).unwrap_or_default()}</p>
                            <div style="margin-top:12px; display:flex; gap:8px;">
                                <button class="z-btn" type="button" on:click=move |_| {
                                    spawn_local(async move {
                                        let _ = api_request("POST", "/api/user/logout-all-devices", None, true).await;
                                        clear_session();
                                        navigate_to("/login.html");
                                    });
                                }>"Log Out All Devices"</button>
                            </div>
                            <hr style="margin:20px 0; border-color:rgba(255,255,255,0.1);" />
                            <h3 style="color:#ff5d6c;">"Danger Zone — Delete Account"</h3>
                            <p class="page-subtitle">"Type DELETE and enter your current password to permanently delete your account."</p>
                            <div style="display:grid; gap:8px; max-width:360px; margin-top:10px;">
                                <input class="z-input" placeholder="Type DELETE to confirm" prop:value=move || del_confirm_text.get() on:input=move |ev| set_del_confirm_text.set(event_target_value(&ev)) />
                                <input class="z-input" type="password" placeholder="Current password" prop:value=move || del_confirm_pw.get() on:input=move |ev| set_del_confirm_pw.set(event_target_value(&ev)) />
                                <button class="z-btn z-btn-danger" type="button" on:click=move |_| {
                                    if del_confirm_text.get().trim() != "DELETE" {
                                        set_notice.set(Some((false, "Type DELETE to confirm account deletion.".into())));
                                        return;
                                    }
                                    let pw = del_confirm_pw.get();
                                    spawn_local(async move {
                                        match api_request("DELETE", "/api/user/account", Some(json!({ "password": pw })), true).await {
                                            Ok(_) => {
                                                clear_session();
                                                navigate_to("/login.html");
                                            }
                                            Err(e) => set_notice.set(Some((false, e))),
                                        }
                                    });
                                }>"Permanently Delete Account"</button>
                            </div>
                        </section>
                    </Show>

                    <Show when=move || active_sec.get() == "appearance">
                        <section class="settings-section active card">
                            <h2>"Preferences & Appearance"</h2>
                            <div style="display:flex; gap:10px; margin-top:12px;">
                                <button class="z-btn" type="button" on:click=move |_| {
                                    apply_theme("dark");
                                    set_theme.set("dark".into());
                                    spawn_local(async move {
                                        let _ = api_request("PUT", "/api/user/settings", Some(json!({ "theme": "dark" })), true).await;
                                    });
                                    set_notice.set(Some((true, "Dark theme active.".into())));
                                }>"Midnight Dark"</button>
                                <button class="z-btn" type="button" on:click=move |_| {
                                    apply_theme("light");
                                    set_theme.set("light".into());
                                    spawn_local(async move {
                                        let _ = api_request("PUT", "/api/user/settings", Some(json!({ "theme": "light" })), true).await;
                                    });
                                    set_notice.set(Some((true, "Light theme active.".into())));
                                }>"Daylight Light"</button>
                                <span class="z-badge">{"Current: "}{move || theme.get()}</span>
                            </div>
                            <div style="display:grid; gap:10px; margin-top:16px; max-width:460px;">
                                <label style="display:flex; gap:8px; align-items:center;">
                                    <input type="checkbox" prop:checked=move || compact_mode.get() on:change=move |ev| set_compact_mode.set(event_target_checked(&ev)) />
                                    <span>"Compact message density"</span>
                                </label>
                                <label style="display:flex; gap:8px; align-items:center;">
                                    <input type="checkbox" prop:checked=move || send_on_enter.get() on:change=move |ev| set_send_on_enter.set(event_target_checked(&ev)) />
                                    <span>"Send message on Enter"</span>
                                </label>
                                <label style="display:flex; gap:8px; align-items:center;">
                                    <input type="checkbox" prop:checked=move || show_token_usage.get() on:change=move |ev| set_show_token_usage.set(event_target_checked(&ev)) />
                                    <span>"Show token usage metadata"</span>
                                </label>
                                <label>"Custom Instructions"</label>
                                <textarea class="z-input" rows="3" prop:value=move || custom_instructions.get() on:input=move |ev| set_custom_instructions.set(event_target_value(&ev)) />
                                <button class="z-btn z-btn-primary" type="button" on:click=move |_| {
                                    let body = json!({
                                        "compactMode": compact_mode.get(),
                                        "sendOnEnter": send_on_enter.get(),
                                        "showTokenUsage": show_token_usage.get(),
                                        "customInstructions": custom_instructions.get(),
                                    });
                                    spawn_local(async move {
                                        match api_request("PUT", "/api/user/settings", Some(body), true).await {
                                            Ok(_) => set_notice.set(Some((true, "Preferences saved.".into()))),
                                            Err(e) => set_notice.set(Some((false, e))),
                                        }
                                    });
                                }>"Save Preferences"</button>
                            </div>
                        </section>
                    </Show>

                    <Show when=move || active_sec.get() == "ai-models">
                        <section class="settings-section active card">
                            <h2>"AI Models & Routing"</h2>
                            <p>"Working models calibrated for your workspace:"</p>
                            <div style="margin-top:12px; display:grid; gap:8px;">
                                {move || models.get().into_iter().map(|m| {
                                    let mid = m["modelIdentifier"].as_str().unwrap_or("").to_string();
                                    let pkey = m["providerKey"].as_str().unwrap_or("openrouter").to_string();
                                    let name = m["displayName"].as_str().unwrap_or(&mid).to_string();
                                    view! {
                                        <div class="kv-row">
                                            <div>
                                                <strong>{name}</strong>
                                                <div class="page-subtitle">{format!("{pkey} • {mid}")}</div>
                                            </div>
                                            <button class="z-btn z-btn-sm" type="button" on:click=move |_| {
                                                let pk = pkey.clone();
                                                let mi = mid.clone();
                                                spawn_local(async move {
                                                    match api_request("POST", "/api/models/default", Some(json!({ "providerKey": pk, "modelId": mi })), true).await {
                                                        Ok(_) => set_notice.set(Some((true, format!("Default model set to {mi}")))),
                                                        Err(e) => set_notice.set(Some((false, e))),
                                                    }
                                                });
                                            }>"Set Default"</button>
                                        </div>
                                    }
                                }).collect::<Vec<_>>()}
                            </div>
                        </section>
                    </Show>

                    <Show when=move || active_sec.get() == "providers" && is_admin()>
                        <section class="settings-section active card">
                            <h2>"Providers & API Keys (Admin Only)"</h2>
                            <div style="display:grid; gap:10px; margin-top:12px;">
                                {move || providers.get().into_iter().map(|p| {
                                    let pkey = p["providerKey"].as_str().unwrap_or("").to_string();
                                    let pkey_edit = pkey.clone();
                                    let pkey_test = pkey.clone();
                                    let pkey_save = pkey.clone();
                                    let base_existing = p["baseUrl"].as_str().unwrap_or("").to_string();
                                    let dname = p["displayName"].as_str().unwrap_or(&pkey).to_string();
                                    let status = p["status"].as_str().unwrap_or("unknown").to_string();
                                    let is_editing = edit_prov_key.get().as_deref() == Some(pkey.as_str());
                                    view! {
                                        <div style="border:1px solid rgba(255,255,255,0.08); border-radius:8px; padding:10px;">
                                            <div class="kv-row" style="border:none; padding:0;">
                                                <div>
                                                    <strong>{dname}</strong>
                                                    <span class="z-badge" style="margin-left:8px;">{status}</span>
                                                </div>
                                                <div style="display:flex; gap:6px;">
                                                    <button class="z-btn z-btn-sm" type="button" on:click=move |_| {
                                                        set_edit_prov_key.set(Some(pkey_edit.clone()));
                                                        set_edit_prov_api_key.set(String::new());
                                                        set_edit_prov_base_url.set(base_existing.clone());
                                                    }>"Configure"</button>
                                                    <button class="z-btn z-btn-sm" type="button" on:click=move |_| {
                                                        let k = pkey_test.clone();
                                                        spawn_local(async move {
                                                            match api_request("POST", &format!("/api/providers/{k}/test"), None, true).await {
                                                                Ok(v) => {
                                                                    let st = v["status"].as_str().unwrap_or("checked");
                                                                    set_notice.set(Some((true, format!("Provider {k}: {st}"))));
                                                                }
                                                                Err(e) => set_notice.set(Some((false, e))),
                                                            }
                                                        });
                                                    }>"Test"</button>
                                                </div>
                                            </div>
                                            {is_editing.then(|| view! {
                                                <div style="display:grid; gap:8px; margin-top:10px;">
                                                    <input class="z-input" type="password" placeholder="New API Key (leave blank to keep existing)" prop:value=move || edit_prov_api_key.get() on:input=move |ev| set_edit_prov_api_key.set(event_target_value(&ev)) />
                                                    <input class="z-input" placeholder="Base URL (https://...)" prop:value=move || edit_prov_base_url.get() on:input=move |ev| set_edit_prov_base_url.set(event_target_value(&ev)) />
                                                    <div style="display:flex; gap:6px;">
                                                        <button class="z-btn z-btn-sm z-btn-primary" type="button" on:click=move |_| {
                                                            let k = pkey_save.clone();
                                                            let mut body = serde_json::Map::new();
                                                            let ak = edit_prov_api_key.get().trim().to_string();
                                                            let bu = edit_prov_base_url.get().trim().to_string();
                                                            if !ak.is_empty() { body.insert("apiKey".into(), json!(ak)); }
                                                            if !bu.is_empty() { body.insert("baseUrl".into(), json!(bu)); }
                                                            set_edit_prov_key.set(None);
                                                            spawn_local(async move {
                                                                match api_request("PUT", &format!("/api/providers/{k}"), Some(Value::Object(body)), true).await {
                                                                    Ok(_) => {
                                                                        set_notice.set(Some((true, format!("Provider {k} updated."))));
                                                                        reload_all();
                                                                    }
                                                                    Err(e) => set_notice.set(Some((false, e))),
                                                                }
                                                            });
                                                        }>"Save Provider"</button>
                                                        <button class="z-btn z-btn-sm" type="button" on:click=move |_| set_edit_prov_key.set(None)>"Cancel"</button>
                                                    </div>
                                                </div>
                                            })}
                                        </div>
                                    }
                                }).collect::<Vec<_>>()}
                            </div>
                        </section>
                    </Show>

                    <Show when=move || active_sec.get() == "agents">
                        <section class="settings-section active card">
                            <h2>"Agents & Capabilities"</h2>
                            {move || agents.get().into_iter().map(|a| {
                                view! {
                                    <div class="kv-row">
                                        <div>
                                            <strong>{a["name"].as_str().unwrap_or("").to_string()}</strong>
                                            <div class="page-subtitle">{a["description"].as_str().unwrap_or("").to_string()}</div>
                                        </div>
                                        <span class="z-badge">{a["modelId"].as_str().unwrap_or("").to_string()}</span>
                                    </div>
                                }
                            }).collect::<Vec<_>>()}
                        </section>
                    </Show>

                    <Show when=move || active_sec.get() == "prompts">
                        <section class="settings-section active card">
                            <h2>"Personalization & Saved Prompts"</h2>
                            <div style="display:grid; gap:8px; margin:12px 0; max-width:480px;">
                                <input class="z-input" placeholder="Prompt title" prop:value=move || new_prompt_title.get() on:input=move |ev| set_new_prompt_title.set(event_target_value(&ev)) />
                                <input class="z-input" placeholder="Category (e.g. coding, writing)" prop:value=move || new_prompt_cat.get() on:input=move |ev| set_new_prompt_cat.set(event_target_value(&ev)) />
                                <textarea class="z-input" rows="2" placeholder="Prompt content" prop:value=move || new_prompt_content.get() on:input=move |ev| set_new_prompt_content.set(event_target_value(&ev)) />
                                <button class="z-btn z-btn-primary" type="button" on:click=move |_| {
                                    let t = new_prompt_title.get().trim().to_string();
                                    let cat = new_prompt_cat.get().trim().to_string();
                                    let c = new_prompt_content.get().trim().to_string();
                                    if t.is_empty() || c.is_empty() { return; }
                                    set_new_prompt_title.set(String::new());
                                    set_new_prompt_content.set(String::new());
                                    spawn_local(async move {
                                        match api_request("POST", "/api/user/prompts", Some(json!({ "title": t, "category": cat, "content": c })), true).await {
                                            Ok(_) => {
                                                set_notice.set(Some((true, "Prompt saved.".into())));
                                                reload_all();
                                            }
                                            Err(e) => set_notice.set(Some((false, e))),
                                        }
                                    });
                                }>"Add Prompt"</button>
                            </div>
                            {move || prompts.get().into_iter().map(|p| {
                                let pid = p["_id"].as_str().unwrap_or("").to_string();
                                view! {
                                    <div class="kv-row">
                                        <div>
                                            <strong>{p["title"].as_str().unwrap_or("").to_string()}</strong>
                                            <span class="z-badge" style="margin-left:8px;">{p["category"].as_str().unwrap_or("").to_string()}</span>
                                        </div>
                                        <button class="z-btn z-btn-sm z-btn-danger" type="button" on:click=move |_| {
                                            let id_c = pid.clone();
                                            spawn_local(async move {
                                                match api_request("DELETE", &format!("/api/user/prompts/{id_c}"), None, true).await {
                                                    Ok(_) => reload_all(),
                                                    Err(e) => set_notice.set(Some((false, e))),
                                                }
                                            });
                                        }>"Delete"</button>
                                    </div>
                                }
                            }).collect::<Vec<_>>()}
                        </section>
                    </Show>

                    <Show when=move || active_sec.get() == "usage">
                        <section class="settings-section active card">
                            <h2>"Usage & Telemetry"</h2>
                            <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(160px, 1fr)); gap:12px; margin:12px 0;">
                                <div class="card" style="padding:12px;">
                                    <div class="page-subtitle">"Total Requests"</div>
                                    <div style="font-size:22px; font-weight:700;">
                                        {move || usage_summary.get().and_then(|u| u["totalRequests"].as_u64()).unwrap_or(0)}
                                    </div>
                                </div>
                                <div class="card" style="padding:12px;">
                                    <div class="page-subtitle">"Total Tokens"</div>
                                    <div style="font-size:22px; font-weight:700;">
                                        {move || usage_summary.get().and_then(|u| u["totalTokens"].as_u64()).unwrap_or(0)}
                                    </div>
                                </div>
                                <div class="card" style="padding:12px;">
                                    <div class="page-subtitle">"Estimated Cost (USD)"</div>
                                    <div style="font-size:22px; font-weight:700;">
                                        {move || {
                                            let c = usage_summary.get().and_then(|u| u["estimatedCostUsd"].as_f64()).unwrap_or(0.0);
                                            let clean = if c.abs() < 1e-9 { 0.0 } else { c };
                                            format!("${:.4}", clean)
                                        }}
                                    </div>
                                </div>
                            </div>
                            <h3 style="margin-top:16px;">"Recent Requests"</h3>
                            {move || usage_records.get().into_iter().map(|r| {
                                let m = r["modelId"].as_str().unwrap_or("unknown").to_string();
                                let tok = r["totalTokens"].as_u64().unwrap_or(0);
                                view! {
                                    <div class="kv-row">
                                        <span>{m}</span>
                                        <span class="z-badge">{format!("{tok} tokens")}</span>
                                    </div>
                                }
                            }).collect::<Vec<_>>()}
                        </section>
                    </Show>

                    <Show when=move || active_sec.get() == "organization">
                        <section class="settings-section active card">
                            <h2>"Organization Governance & Audit Log"</h2>
                            <div style="display:grid; gap:10px; margin:12px 0; max-width:420px;">
                                <label style="display:flex; gap:8px; align-items:center;">
                                    <input type="checkbox" prop:checked=move || allow_custom_agents.get() on:change=move |ev| set_allow_custom_agents.set(event_target_checked(&ev)) />
                                    <span>"Allow members to create custom agents"</span>
                                </label>
                                <label style="display:flex; gap:8px; align-items:center;">
                                    <input type="checkbox" prop:checked=move || allow_web_search.get() on:change=move |ev| set_allow_web_search.set(event_target_checked(&ev)) />
                                    <span>"Allow external web search"</span>
                                </label>
                                <button class="z-btn z-btn-primary" type="button" on:click=move |_| {
                                    let body = json!({
                                        "allowCustomAgents": allow_custom_agents.get(),
                                        "allowExternalWebSearch": allow_web_search.get(),
                                    });
                                    spawn_local(async move {
                                        match api_request("PUT", "/api/org/settings", Some(body), true).await {
                                            Ok(_) => set_notice.set(Some((true, "Organization settings saved.".into()))),
                                            Err(e) => set_notice.set(Some((false, e))),
                                        }
                                    });
                                }>"Save Organization Settings"</button>
                            </div>
                            <Show when=is_admin>
                                <h3 style="margin-top:18px;">"Recent Audit Logs"</h3>
                                {move || audit_logs.get().into_iter().take(20).map(|log| {
                                    let act = log["action"].as_str().unwrap_or("event").to_string();
                                    let ts = log["createdAt"].as_str().unwrap_or("").to_string();
                                    view! {
                                        <div class="kv-row">
                                            <strong>{act}</strong>
                                            <span class="page-subtitle">{ts}</span>
                                        </div>
                                    }
                                }).collect::<Vec<_>>()}
                            </Show>
                        </section>
                    </Show>
                </main>
            </div>
        </div>
    }
}
