#![forbid(unsafe_code)]

use leptos::prelude::*;
use leptos::task::spawn_local;
use serde_json::{json, Value};
use wasm_bindgen::closure::Closure;
use wasm_bindgen::JsCast;
use web_sys::{AbortController, FileReader, HtmlInputElement};

use crate::api::{
    api_request, apply_theme, clear_session, copy_to_clipboard, current_theme,
    download_text_file, get_stored_user, get_token, navigate_to, post_chat_stream,
    render_markdown_safe, window,
};

#[component]
pub fn WorkspacePage() -> impl IntoView {
    if get_token().is_none() {
        navigate_to("/login.html");
    }

    let (sidebar_open, set_sidebar_open) = signal(false);
    let (exp_mode, set_exp_mode) = signal("personal".to_string());
    let (theme, set_theme) = signal(current_theme());
    let (convs, set_convs) = signal::<Vec<Value>>(vec![]);
    let (active_conv_id, set_active_conv_id) = signal::<Option<String>>(None);
    let (messages, set_messages) = signal::<Vec<Value>>(vec![]);
    let (agents, set_agents) = signal::<Vec<Value>>(vec![]);
    let (selected_agent_slug, set_selected_agent_slug) = signal("zytherion-core".to_string());
    let (models, set_models) = signal::<Vec<Value>>(vec![]);
    let (selected_model_id, set_selected_model_id) = signal("openai/gpt-4o-mini".to_string());
    let (selected_provider_key, set_selected_provider_key) = signal("openrouter".to_string());
    let (projects, set_projects) = signal::<Vec<Value>>(vec![]);
    let (selected_project_id, set_selected_project_id) = signal(String::new());
    let (prompts, set_prompts) = signal::<Vec<Value>>(vec![]);
    let (conv_filter, set_conv_filter) = signal(String::new());
    let (draft, set_draft) = signal(String::new());
    let (streaming, set_streaming) = signal(false);
    let (stream_status, set_stream_status) = signal::<Option<String>>(None);
    let (fetch_error, set_fetch_error) = signal::<Option<String>>(None);
    let (attachments, set_attachments) = signal::<Vec<Value>>(vec![]);
    let (abort_ctrl, set_abort_ctrl) = signal_local::<Option<AbortController>>(None);

    // Inline message edit state: (message_id, edited_text)
    let (editing_msg_id, set_editing_msg_id) = signal::<Option<String>>(None);
    let (editing_msg_text, set_editing_msg_text) = signal(String::new());

    // Inline conversation rename state
    let (renaming_conv_id, set_renaming_conv_id) = signal::<Option<String>>(None);
    let (renaming_conv_title, set_renaming_conv_title) = signal(String::new());

    // Modal state: None | "projects" | "agents" | "prompts" | "models" | "export"
    let (active_modal, set_active_modal) = signal::<Option<String>>(None);

    // Modal form fields
    let (new_proj_name, set_new_proj_name) = signal(String::new());
    let (new_proj_desc, set_new_proj_desc) = signal(String::new());
    let (new_agent_name, set_new_agent_name) = signal(String::new());
    let (new_agent_sys, set_new_agent_sys) = signal(String::new());
    let (new_prompt_title, set_new_prompt_title) = signal(String::new());
    let (new_prompt_content, set_new_prompt_content) = signal(String::new());

    let load_all = move || {
        set_fetch_error.set(None);
        spawn_local(async move {
            match api_request("GET", "/api/conversations", None, true).await {
                Ok(v) => set_convs.set(v["conversations"].as_array().cloned().unwrap_or_default()),
                Err(e) => set_fetch_error.set(Some(format!("Failed to load conversations: {e}"))),
            }
            match api_request("GET", "/api/agents", None, true).await {
                Ok(v) => set_agents.set(v["agents"].as_array().cloned().unwrap_or_default()),
                Err(e) => set_fetch_error.set(Some(format!("Failed to load agents: {e}"))),
            }
            match api_request("GET", "/api/models", None, true).await {
                Ok(v) => set_models.set(v["models"].as_array().cloned().unwrap_or_default()),
                Err(e) => set_fetch_error.set(Some(format!("Failed to load models: {e}"))),
            }
            if let Ok(v) = api_request("GET", "/api/projects", None, true).await {
                set_projects.set(v["projects"].as_array().cloned().unwrap_or_default());
            }
            if let Ok(v) = api_request("GET", "/api/user/prompts", None, true).await {
                set_prompts.set(v["prompts"].as_array().cloned().unwrap_or_default());
            }
        });
    };

    let load_conversations = move || {
        spawn_local(async move {
            match api_request("GET", "/api/conversations", None, true).await {
                Ok(v) => set_convs.set(v["conversations"].as_array().cloned().unwrap_or_default()),
                Err(e) => set_fetch_error.set(Some(format!("Failed to refresh conversations: {e}"))),
            }
        });
    };

    load_all();

    let open_conversation = move |cid: String| {
        set_active_conv_id.set(Some(cid.clone()));
        set_sidebar_open.set(false);
        set_attachments.set(vec![]);
        spawn_local(async move {
            match api_request("GET", &format!("/api/conversations/{cid}"), None, true).await {
                Ok(v) => {
                    set_messages.set(v["messages"].as_array().cloned().unwrap_or_default());
                    set_fetch_error.set(None);
                }
                Err(e) => set_fetch_error.set(Some(format!("Failed to open conversation: {e}"))),
            }
        });
    };

    let run_chat_turn = move |text: String| {
        if text.is_empty() || streaming.get() {
            return;
        }
        set_streaming.set(true);
        set_stream_status.set(Some("Connecting to Zytherion Rust Runtime...".into()));

        let cid = active_conv_id.get();
        let slug = selected_agent_slug.get();
        let mid = selected_model_id.get();
        let pkey = selected_provider_key.get();
        let mode = exp_mode.get();
        let pid = selected_project_id.get();

        set_messages.update(|list| {
            list.push(json!({ "_id": "opt_user", "role": "user", "content": text }));
            list.push(json!({
                "_id": "opt_asst",
                "role": "assistant",
                "content": "",
                "reasoning": "",
                "plan": [],
                "toolEvents": []
            }));
        });

        let ctrl = AbortController::new().ok();
        if let Some(c) = ctrl {
            set_abort_ctrl.set(Some(c.clone()));
            let payload = json!({
                "message": text,
                "conversationId": cid,
                "agentSlug": slug,
                "providerKey": pkey,
                "modelId": mid,
                "experienceMode": mode,
                "projectId": if pid.is_empty() { Value::Null } else { Value::String(pid) }
            });
            spawn_local(async move {
                let mut acc_text = String::new();
                let mut acc_reasoning = String::new();
                let res = post_chat_stream(payload, c, |ev_name, data| match ev_name {
                    "meta" => {
                        if let Some(new_cid) = data["conversationId"].as_str() {
                            set_active_conv_id.set(Some(new_cid.to_string()));
                        }
                        set_stream_status.set(Some("Streaming response...".into()));
                    }
                    "plan" => {
                        if let Some(steps) = data["steps"].as_array() {
                            let s = Value::Array(steps.clone());
                            set_messages.update(|list| {
                                if let Some(last) = list.last_mut() {
                                    last["plan"] = s;
                                }
                            });
                        }
                    }
                    "reasoning" => {
                        if let Some(r) = data["text"].as_str() {
                            acc_reasoning.push_str(r);
                            let snap = acc_reasoning.clone();
                            set_messages.update(|list| {
                                if let Some(last) = list.last_mut() {
                                    last["reasoning"] = Value::String(snap);
                                }
                            });
                        }
                    }
                    "tool_start" | "tool_result" => {
                        let ev_obj = json!({ "event": ev_name, "data": data });
                        set_messages.update(|list| {
                            if let Some(last) = list.last_mut() {
                                if let Some(arr) = last["toolEvents"].as_array_mut() {
                                    arr.push(ev_obj);
                                } else {
                                    last["toolEvents"] = json!([ev_obj]);
                                }
                            }
                        });
                    }
                    "delta" => {
                        if let Some(delta) = data["text"].as_str() {
                            acc_text.push_str(delta);
                            let snap = acc_text.clone();
                            set_messages.update(|list| {
                                if let Some(last) = list.last_mut() {
                                    last["content"] = Value::String(snap);
                                }
                            });
                        }
                    }
                    "done" => {
                        if let Some(full) = data["message"].as_object() {
                            let mut full_val = Value::Object(full.clone());
                            set_messages.update(|list| {
                                if let Some(last) = list.last_mut() {
                                    if full_val.get("reasoning").is_none() {
                                        full_val["reasoning"] = last["reasoning"].clone();
                                    }
                                    if full_val.get("plan").is_none() {
                                        full_val["plan"] = last["plan"].clone();
                                    }
                                    if full_val.get("toolEvents").is_none() {
                                        full_val["toolEvents"] = last["toolEvents"].clone();
                                    }
                                    *last = full_val;
                                }
                            });
                        }
                        set_stream_status.set(None);
                    }
                    "error" => {
                        let msg = data["message"].as_str().unwrap_or("Inference error").to_string();
                        set_stream_status.set(Some(msg));
                    }
                    _ => {}
                })
                .await;

                if let Err(e) = res {
                    set_stream_status.set(Some(e));
                }
                set_streaming.set(false);
                set_abort_ctrl.set(None);
                load_conversations();
            });
        }
    };

    let send_message = move |_| {
        let text = draft.get().trim().to_string();
        if text.is_empty() || streaming.get() {
            return;
        }
        set_draft.set(String::new());
        run_chat_turn(text);
    };

    let on_file_selected = move |ev: leptos::ev::Event| {
        let Some(target) = ev.target() else { return };
        let Ok(input) = target.dyn_into::<HtmlInputElement>() else { return };
        let Some(files) = input.files() else { return };
        let Some(file) = files.get(0) else { return };
        let fname = file.name();
        let fmime = {
            let t = file.type_();
            if t.is_empty() { "text/plain".to_string() } else { t }
        };
        input.set_value("");

        let Ok(reader) = FileReader::new() else { return };
        let reader_c = reader.clone();
        let cid_opt = active_conv_id.get();
        let mode = exp_mode.get();
        let onload = Closure::<dyn FnMut(web_sys::Event)>::new(move |_| {
            let Ok(res_js) = reader_c.result() else { return };
            let Some(data_url) = res_js.as_string() else { return };
            let b64 = data_url
                .split_once(',')
                .map(|(_, rhs)| rhs.to_string())
                .unwrap_or(data_url);
            let fname_c = fname.clone();
            let fmime_c = fmime.clone();
            let cid_c = cid_opt.clone();
            let mode_c = mode.clone();
            spawn_local(async move {
                let target_cid = match cid_c {
                    Some(c) => c,
                    None => {
                        match api_request(
                            "POST",
                            "/api/conversations",
                            Some(json!({ "title": format!("Attachment: {fname_c}"), "experienceMode": mode_c })),
                            true,
                        )
                        .await
                        {
                            Ok(v) => {
                                let new_id = v["conversation"]["_id"]
                                    .as_str()
                                    .or_else(|| v["conversation"]["id"].as_str())
                                    .unwrap_or("")
                                    .to_string();
                                if new_id.is_empty() {
                                    set_fetch_error.set(Some("Failed to create conversation for upload.".into()));
                                    return;
                                }
                                set_active_conv_id.set(Some(new_id.clone()));
                                load_conversations();
                                new_id
                            }
                            Err(e) => {
                                set_fetch_error.set(Some(format!("Upload failed: {e}")));
                                return;
                            }
                        }
                    }
                };
                match api_request(
                    "POST",
                    &format!("/api/conversations/{target_cid}/attachments"),
                    Some(json!({
                        "filename": fname_c,
                        "mimeType": fmime_c,
                        "contentBase64": b64
                    })),
                    true,
                )
                .await
                {
                    Ok(v) => {
                        set_attachments.update(|list| list.push(v["attachment"].clone()));
                        set_stream_status.set(Some(format!("Attached {fname_c}")));
                    }
                    Err(e) => set_fetch_error.set(Some(format!("Attachment rejected: {e}"))),
                }
            });
        });
        reader.set_onload(Some(onload.as_ref().unchecked_ref()));
        onload.forget();
        let _ = reader.read_as_data_url(&file);
    };

    let stored_user = get_stored_user();
    let user_email = stored_user.map(|u| u.email).unwrap_or_else(|| "Workspace".into());

    view! {
        <div
            class=move || if sidebar_open.get() { "sidebar-backdrop open" } else { "sidebar-backdrop" }
            on:click=move |_| set_sidebar_open.set(false)
        ></div>

        <aside class=move || if sidebar_open.get() { "sidebar open" } else { "sidebar" }>
            <div class="brand-block">
                <div class="brand-left">
                    <img src="/assets/logo.jpeg" alt="Zytherion Logo" />
                    <div>
                        <div class="brand-name">"Zytherion "<span>"AI"</span></div>
                        <div class="brand-tagline">"Intelligence. Without Limits."</div>
                    </div>
                </div>
                <button class="z-icon-btn sm mobile-menu-btn" type="button" on:click=move |_| set_sidebar_open.set(false)>"✕"</button>
            </div>

            <div class="experience-switch">
                <button
                    class=move || if exp_mode.get() == "personal" { "exp-btn active" } else { "exp-btn" }
                    type="button"
                    on:click=move |_| set_exp_mode.set("personal".into())
                >"Personal"</button>
                <button
                    class=move || if exp_mode.get() == "business" { "exp-btn active" } else { "exp-btn" }
                    type="button"
                    on:click=move |_| set_exp_mode.set("business".into())
                >"Business"</button>
            </div>

            <div class="sidebar-row">
                <button class="z-btn z-btn-primary sidebar-new-btn" type="button" on:click=move |_| {
                    set_active_conv_id.set(None);
                    set_messages.set(vec![]);
                    set_attachments.set(vec![]);
                    set_sidebar_open.set(false);
                }>"+ New Conversation"</button>
            </div>

            <div class="sidebar-row" style="display:flex; gap:6px;">
                <select class="z-select sidebar-proj-select" style="flex:1;" on:change=move |ev| set_selected_project_id.set(event_target_value(&ev))>
                    <option value="">"All Projects"</option>
                    {move || projects.get().into_iter().map(|p| {
                        let pid = p["_id"].as_str().unwrap_or("").to_string();
                        let pname = p["name"].as_str().unwrap_or("").to_string();
                        view! { <option value=pid>{pname}</option> }
                    }).collect::<Vec<_>>()}
                </select>
                <button class="z-icon-btn sm" type="button" title="Manage Projects" on:click=move |_| set_active_modal.set(Some("projects".into()))>"📁"</button>
            </div>

            <div class="z-search-field">
                <input
                    type="search"
                    class="z-input"
                    placeholder="Search conversations..."
                    prop:value=move || conv_filter.get()
                    on:input=move |ev| set_conv_filter.set(event_target_value(&ev))
                />
            </div>

            <div class="conversation-list">
                {move || {
                    let q = conv_filter.get().to_lowercase();
                    let mut items: Vec<Value> = convs.get().into_iter().filter(|c| {
                        q.is_empty() || c["title"].as_str().unwrap_or("").to_lowercase().contains(&q)
                    }).collect();
                    items.sort_by_key(|c| if c["pinned"].as_bool() == Some(true) { 0 } else { 1 });

                    items.into_iter().map(|c| {
                        let cid = c["_id"].as_str().or_else(|| c["id"].as_str()).unwrap_or("").to_string();
                        let cid_click = cid.clone();
                        let cid_ren = cid.clone();
                        let cid_ren_save = cid.clone();
                        let cid_pin = cid.clone();
                        let cid_dup = cid.clone();
                        let cid_arch = cid.clone();
                        let cid_del = cid.clone();
                        let title = c["title"].as_str().unwrap_or("Conversation").to_string();
                        let title_ren = title.clone();
                        let title_dup = title.clone();
                        let is_pinned = c["pinned"].as_bool() == Some(true);
                        let is_active = active_conv_id.get().as_deref() == Some(cid.as_str());
                        let is_renaming = renaming_conv_id.get().as_deref() == Some(cid.as_str());

                        view! {
                            <div class=if is_active { "conv-item active" } else { "conv-item" }>
                                {if is_renaming {
                                    view! {
                                        <div style="display:flex; gap:4px; width:100%; padding:4px;">
                                            <input
                                                class="z-input"
                                                style="flex:1; padding:4px 6px; font-size:12px;"
                                                prop:value=move || renaming_conv_title.get()
                                                on:input=move |ev| set_renaming_conv_title.set(event_target_value(&ev))
                                            />
                                            <button class="z-btn z-btn-sm z-btn-primary" type="button" on:click=move |_| {
                                                let new_t = renaming_conv_title.get().trim().to_string();
                                                let id_c = cid_ren_save.clone();
                                                set_renaming_conv_id.set(None);
                                                if !new_t.is_empty() {
                                                    spawn_local(async move {
                                                        match api_request("PATCH", &format!("/api/conversations/{id_c}"), Some(json!({ "title": new_t })), true).await {
                                                            Ok(_) => load_conversations(),
                                                            Err(e) => set_fetch_error.set(Some(format!("Rename failed: {e}"))),
                                                        }
                                                    });
                                                }
                                            }>"Save"</button>
                                        </div>
                                    }.into_any()
                                } else {
                                    view! {
                                        <button type="button" class="conv-main-btn" on:click=move |_| open_conversation(cid_click.clone())>
                                            {is_pinned.then(|| view! { <span class="conv-pin-icon">"📌"</span> })}
                                            <span class="conv-title">{title}</span>
                                        </button>
                                        <div class="conv-actions">
                                            <button type="button" class="z-icon-btn sm" title="Rename" on:click=move |_| {
                                                set_renaming_conv_id.set(Some(cid_ren.clone()));
                                                set_renaming_conv_title.set(title_ren.clone());
                                            }>"✎"</button>
                                            <button type="button" class="z-icon-btn sm" title="Pin/Unpin" on:click=move |_| {
                                                let id_c = cid_pin.clone();
                                                spawn_local(async move {
                                                    match api_request("PATCH", &format!("/api/conversations/{id_c}"), Some(json!({ "pinned": !is_pinned })), true).await {
                                                        Ok(_) => load_conversations(),
                                                        Err(e) => set_fetch_error.set(Some(format!("Pin failed: {e}"))),
                                                    }
                                                });
                                            }>"📌"</button>
                                            <button type="button" class="z-icon-btn sm" title="Duplicate" on:click=move |_| {
                                                let _id_c = cid_dup.clone();
                                                let t_c = format!("{title_dup} (Copy)");
                                                spawn_local(async move {
                                                    match api_request("POST", "/api/conversations", Some(json!({ "title": t_c })), true).await {
                                                        Ok(_) => load_conversations(),
                                                        Err(e) => set_fetch_error.set(Some(format!("Duplicate failed: {e}"))),
                                                    }
                                                });
                                            }>"⧉"</button>
                                            <button type="button" class="z-icon-btn sm" title="Archive" on:click=move |_| {
                                                let id_c = cid_arch.clone();
                                                spawn_local(async move {
                                                    match api_request("PATCH", &format!("/api/conversations/{id_c}"), Some(json!({ "archived": true })), true).await {
                                                        Ok(_) => {
                                                            if active_conv_id.get().as_deref() == Some(id_c.as_str()) {
                                                                set_active_conv_id.set(None);
                                                                set_messages.set(vec![]);
                                                            }
                                                            load_conversations();
                                                        }
                                                        Err(e) => set_fetch_error.set(Some(format!("Archive failed: {e}"))),
                                                    }
                                                });
                                            }>"🗄"</button>
                                            <button type="button" class="z-icon-btn sm" title="Delete" on:click=move |_| {
                                                let id_c = cid_del.clone();
                                                spawn_local(async move {
                                                    match api_request("DELETE", &format!("/api/conversations/{id_c}"), None, true).await {
                                                        Ok(_) => {
                                                            if active_conv_id.get().as_deref() == Some(id_c.as_str()) {
                                                                set_active_conv_id.set(None);
                                                                set_messages.set(vec![]);
                                                            }
                                                            load_conversations();
                                                        }
                                                        Err(e) => set_fetch_error.set(Some(format!("Delete failed: {e}"))),
                                                    }
                                                });
                                            }>"🗑"</button>
                                        </div>
                                    }.into_any()
                                }}
                            </div>
                        }
                    }).collect::<Vec<_>>()
                }}
            </div>

            <div class="sidebar-footer">
                <a href="/settings.html" class="z-btn z-btn-sm">"Settings"</a>
                <a href="/profile.html" class="z-btn z-btn-sm">"Profile"</a>
                <button class="z-btn z-btn-sm" type="button" on:click=move |_| { clear_session(); navigate_to("/login.html"); }>"Sign Out"</button>
            </div>
        </aside>

        <main class="main-workspace">
            <header class="top-bar">
                <div class="top-bar-left">
                    <button class="z-icon-btn mobile-menu-btn" type="button" on:click=move |_| set_sidebar_open.set(true)>"☰"</button>
                    <select class="z-select" prop:value=move || selected_agent_slug.get() on:change=move |ev| set_selected_agent_slug.set(event_target_value(&ev))>
                        {move || agents.get().into_iter().map(|a| {
                            let slug = a["slug"].as_str().unwrap_or("").to_string();
                            let name = a["name"].as_str().unwrap_or("").to_string();
                            view! { <option value=slug>{name}</option> }
                        }).collect::<Vec<_>>()}
                    </select>
                    <button class="z-btn z-btn-sm" type="button" on:click=move |_| set_active_modal.set(Some("agents".into()))>"Agents"</button>
                    <select class="z-select" prop:value=move || selected_model_id.get() on:change=move |ev| {
                        let mid = event_target_value(&ev);
                        if let Some(found) = models.get().into_iter().find(|m| m["modelIdentifier"].as_str() == Some(mid.as_str())) {
                            if let Some(pk) = found["providerKey"].as_str() {
                                set_selected_provider_key.set(pk.to_string());
                            }
                        }
                        set_selected_model_id.set(mid);
                    }>
                        <Show when=move || models.get().is_empty()>
                            <option value="openai/gpt-4o-mini">"GPT-4o Mini (via OpenRouter)"</option>
                        </Show>
                        {move || models.get().into_iter().map(|m| {
                            let mid = m["modelIdentifier"].as_str().unwrap_or("").to_string();
                            let name = m["displayName"].as_str().unwrap_or(&mid).to_string();
                            view! { <option value=mid>{name}</option> }
                        }).collect::<Vec<_>>()}
                    </select>
                    <button class="z-btn z-btn-sm" type="button" on:click=move |_| set_active_modal.set(Some("models".into()))>"Models"</button>
                    <button class="z-btn z-btn-sm" type="button" on:click=move |_| set_active_modal.set(Some("prompts".into()))>"Prompts"</button>
                    <button class="z-btn z-btn-sm" type="button" on:click=move |_| set_active_modal.set(Some("export".into()))>"Export"</button>
                </div>
                <div class="top-bar-right">
                    <span class="pill-sub">{user_email}</span>
                    <button class="z-btn z-btn-sm" type="button" on:click=move |_| {
                        let next = if theme.get() == "dark" { "light" } else { "dark" };
                        apply_theme(next);
                        set_theme.set(next.into());
                    }>{move || if theme.get() == "dark" { "☀ Light" } else { "🌙 Dark" }}</button>
                </div>
            </header>

            {move || fetch_error.get().map(|err| view! {
                <div class="alert-box error" style="display:flex; justify-content:space-between; align-items:center; margin:8px 16px;">
                    <span>{err}</span>
                    <div style="display:flex; gap:6px;">
                        <button class="z-btn z-btn-sm" type="button" on:click=move |_| load_all()>"Retry"</button>
                        <button class="z-btn z-btn-sm" type="button" on:click=move |_| set_fetch_error.set(None)>"Dismiss"</button>
                    </div>
                </div>
            })}

            <section
                class="chat-viewport"
                on:click=move |ev| {
                    if let Some(target) = ev.target().and_then(|t| t.dyn_into::<web_sys::Element>().ok()) {
                        if target.class_list().contains("copy-code-btn") {
                            if let Some(wrap) = target.closest(".code-block-wrap").ok().flatten() {
                                if let Some(code_el) = wrap.query_selector("pre code").ok().flatten() {
                                    let txt = code_el.text_content().unwrap_or_default();
                                    copy_to_clipboard(&txt);
                                    target.set_text_content(Some("Copied!"));
                                }
                            }
                        }
                    }
                }
            >
                <Show when=move || messages.get().is_empty()>
                    <div class="empty-welcome" style="max-width:780px; margin:auto; text-align:center;">
                        <h2>"Zytherion AI Workspace (Rust / WASM)"</h2>
                        <p class="pill-sub" style="margin-top:8px;">"Autonomous reasoning & tool runtime active • Start a conversation below."</p>
                    </div>
                </Show>

                {move || {
                    let all_msgs = messages.get();
                    all_msgs.iter().enumerate().map(|(idx, m)| {
                        let mid = m["_id"].as_str().or_else(|| m["id"].as_str()).unwrap_or("").to_string();
                        let role = m["role"].as_str().unwrap_or("assistant").to_string();
                        let content = m["content"].as_str().unwrap_or("").to_string();
                        let content_copy = content.clone();
                        let content_edit = content.clone();
                        let model_used = m["modelId"].as_str().unwrap_or("").to_string();
                        let fb_reason = m["fallbackReason"].as_str().map(str::to_string);
                        let reasoning = m["reasoning"].as_str().unwrap_or("").to_string();
                        let plan_steps = m["plan"].as_array().cloned().unwrap_or_default();
                        let tool_events = m["toolEvents"].as_array().cloned().unwrap_or_default();
                        let cls = if role == "user" { "message-row user" } else { "message-row assistant" };
                        let html = render_markdown_safe(&content);
                        let is_editing = editing_msg_id.get().as_deref() == Some(mid.as_str()) && !mid.starts_with("opt_");
                        let mid_edit_btn = mid.clone();
                        let mid_save_btn = mid.clone();
                        let prev_user_prompt = if role == "assistant" && idx > 0 {
                            all_msgs[..idx].iter().rev().find(|pm| pm["role"].as_str() == Some("user")).and_then(|pm| pm["content"].as_str()).map(str::to_string)
                        } else {
                            None
                        };

                        view! {
                            <div class=cls>
                                <div class="message-bubble">
                                    {fb_reason.map(|r| view! { <div class="fallback-banner">{format!("Fallback active: {r}")}</div> })}
                                    {(!plan_steps.is_empty()).then(|| view! {
                                        <details class="reasoning-box" style="margin-bottom:8px;">
                                            <summary class="pill-sub">"Execution Plan"</summary>
                                            <ul style="margin:6px 0 0 18px;">
                                                {plan_steps.into_iter().map(|s| view! { <li>{s.as_str().unwrap_or("").to_string()}</li> }).collect::<Vec<_>>()}
                                            </ul>
                                        </details>
                                    })}
                                    {(!reasoning.is_empty()).then(|| view! {
                                        <details class="reasoning-box" style="margin-bottom:8px;">
                                            <summary class="pill-sub">"Reasoning Trace"</summary>
                                            <pre style="white-space:pre-wrap; font-size:12px; margin-top:6px;">{reasoning}</pre>
                                        </details>
                                    })}
                                    {(!tool_events.is_empty()).then(|| view! {
                                        <details class="tool-events-list" style="margin-bottom:8px;">
                                            <summary class="pill-sub">{format!("Tools executed ({})", tool_events.len())}</summary>
                                            <pre style="white-space:pre-wrap; font-size:12px; margin-top:6px;">{serde_json::to_string_pretty(&tool_events).unwrap_or_default()}</pre>
                                        </details>
                                    })}
                                    {if is_editing {
                                        view! {
                                            <div style="display:flex; flex-direction:column; gap:6px;">
                                                <textarea
                                                    class="z-input"
                                                    rows="3"
                                                    prop:value=move || editing_msg_text.get()
                                                    on:input=move |ev| set_editing_msg_text.set(event_target_value(&ev))
                                                />
                                                <div style="display:flex; gap:6px;">
                                                    <button class="z-btn z-btn-sm z-btn-primary" type="button" on:click=move |_| {
                                                        let new_txt = editing_msg_text.get().trim().to_string();
                                                        let msg_id = mid_save_btn.clone();
                                                        let cid_opt = active_conv_id.get();
                                                        set_editing_msg_id.set(None);
                                                        if let Some(cid) = cid_opt {
                                                            if !new_txt.is_empty() {
                                                                spawn_local(async move {
                                                                    match api_request("PATCH", &format!("/api/conversations/{cid}/messages/{msg_id}"), Some(json!({ "content": new_txt })), true).await {
                                                                        Ok(_) => {
                                                                            if let Ok(v) = api_request("GET", &format!("/api/conversations/{cid}"), None, true).await {
                                                                                set_messages.set(v["messages"].as_array().cloned().unwrap_or_default());
                                                                            }
                                                                        }
                                                                        Err(e) => set_fetch_error.set(Some(format!("Edit failed: {e}"))),
                                                                    }
                                                                });
                                                            }
                                                        }
                                                    }>"Save"</button>
                                                    <button class="z-btn z-btn-sm" type="button" on:click=move |_| set_editing_msg_id.set(None)>"Cancel"</button>
                                                </div>
                                            </div>
                                        }.into_any()
                                    } else {
                                        view! { <div class="msg-content" inner_html=html></div> }.into_any()
                                    }}
                                    <div style="display:flex; gap:8px; align-items:center; margin-top:8px; flex-wrap:wrap;">
                                        {(!model_used.is_empty()).then(|| view! { <span class="msg-meta-header" style="margin:0;">{model_used}</span> })}
                                        <button class="z-btn z-btn-sm" type="button" on:click=move |_| copy_to_clipboard(&content_copy)>"Copy"</button>
                                        {(role == "user" && !mid.starts_with("opt_")).then(|| view! {
                                            <button class="z-btn z-btn-sm" type="button" on:click=move |_| {
                                                set_editing_msg_id.set(Some(mid_edit_btn.clone()));
                                                set_editing_msg_text.set(content_edit.clone());
                                            }>"Edit"</button>
                                        })}
                                        {prev_user_prompt.map(|prompt| view! {
                                            <button class="z-btn z-btn-sm" type="button" on:click=move |_| run_chat_turn(prompt.clone())>"Regenerate"</button>
                                        })}
                                    </div>
                                </div>
                            </div>
                        }
                    }).collect::<Vec<_>>()
                }}
            </section>

            <footer class="input-dock">
                <div class="dock-inner">
                    {move || (!attachments.get().is_empty()).then(|| view! {
                        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:6px;">
                            {attachments.get().into_iter().map(|a| {
                                let name = a["filename"].as_str().unwrap_or("file").to_string();
                                view! { <span class="z-badge">{format!("📎 {name}")}</span> }
                            }).collect::<Vec<_>>()}
                        </div>
                    })}
                    {move || stream_status.get().map(|s| view! { <div class="pill-sub" style="margin-bottom:6px;">{s}</div> })}
                    <div class="input-box-card">
                        <textarea
                            id="user-input"
                            placeholder="Message Zytherion AI..."
                            rows="2"
                            prop:value=move || draft.get()
                            on:input=move |ev| set_draft.set(event_target_value(&ev))
                        />
                        <div class="input-toolbar">
                            <div style="display:flex; gap:8px; align-items:center;">
                                <input id="attach-file-input" type="file" style="display:none;" on:change=on_file_selected />
                                <button class="z-btn z-btn-sm" type="button" on:click=move |_| {
                                    if let Some(el) = window().document().and_then(|d| d.get_element_by_id("attach-file-input")).and_then(|e| e.dyn_into::<web_sys::HtmlElement>().ok()) {
                                        el.click();
                                    }
                                }>"📎 Attach"</button>
                                <span class="pill-sub">"Rust/WASM • Zytherion Core"</span>
                            </div>
                            <Show
                                when=move || streaming.get()
                                fallback=move || view! {
                                    <button class="z-btn z-btn-primary" type="button" on:click=send_message>"Send"</button>
                                }
                            >
                                <button class="z-btn z-btn-danger" type="button" on:click=move |_| {
                                    if let Some(c) = abort_ctrl.get() {
                                        c.abort();
                                    }
                                    set_streaming.set(false);
                                    set_stream_status.set(Some("Stopped by user.".into()));
                                }>"Stop"</button>
                            </Show>
                        </div>
                    </div>
                </div>
            </footer>
        </main>

        // Modals: Projects, Agents, Prompts, Models, Export
        <Show when=move || active_modal.get().is_some()>
            <div class="modal-backdrop open" on:click=move |_| set_active_modal.set(None)>
                <div class="modal-card" on:click=move |ev| ev.stop_propagation()>
                    <div class="modal-header">
                        <h3>{move || match active_modal.get().as_deref() {
                            Some("projects") => "Projects",
                            Some("agents") => "Agents",
                            Some("prompts") => "Saved Prompts",
                            Some("models") => "AI Models",
                            Some("export") => "Export Conversation",
                            _ => "Dialog",
                        }}</h3>
                        <button class="z-icon-btn sm" type="button" on:click=move |_| set_active_modal.set(None)>"✕"</button>
                    </div>
                    <div class="modal-body">
                        <Show when=move || active_modal.get().as_deref() == Some("projects")>
                            <div style="display:grid; gap:8px; margin-bottom:12px;">
                                <input class="z-input" placeholder="Project name" prop:value=move || new_proj_name.get() on:input=move |ev| set_new_proj_name.set(event_target_value(&ev)) />
                                <input class="z-input" placeholder="Description" prop:value=move || new_proj_desc.get() on:input=move |ev| set_new_proj_desc.set(event_target_value(&ev)) />
                                <button class="z-btn z-btn-primary" type="button" on:click=move |_| {
                                    let name = new_proj_name.get().trim().to_string();
                                    let desc = new_proj_desc.get().trim().to_string();
                                    if name.is_empty() { return; }
                                    set_new_proj_name.set(String::new());
                                    set_new_proj_desc.set(String::new());
                                    spawn_local(async move {
                                        match api_request("POST", "/api/projects", Some(json!({ "name": name, "description": desc })), true).await {
                                            Ok(_) => load_all(),
                                            Err(e) => set_fetch_error.set(Some(format!("Create project failed: {e}"))),
                                        }
                                    });
                                }>"Create Project"</button>
                            </div>
                            {move || projects.get().into_iter().map(|p| {
                                let pid = p["_id"].as_str().unwrap_or("").to_string();
                                let pname = p["name"].as_str().unwrap_or("").to_string();
                                view! {
                                    <div class="kv-row">
                                        <strong>{pname}</strong>
                                        <button class="z-btn z-btn-sm z-btn-danger" type="button" on:click=move |_| {
                                            let id_c = pid.clone();
                                            spawn_local(async move {
                                                let _ = api_request("DELETE", &format!("/api/projects/{id_c}"), None, true).await;
                                                load_all();
                                            });
                                        }>"Delete"</button>
                                    </div>
                                }
                            }).collect::<Vec<_>>()}
                        </Show>

                        <Show when=move || active_modal.get().as_deref() == Some("agents")>
                            <div style="display:grid; gap:8px; margin-bottom:12px;">
                                <input class="z-input" placeholder="Custom agent name" prop:value=move || new_agent_name.get() on:input=move |ev| set_new_agent_name.set(event_target_value(&ev)) />
                                <textarea class="z-input" rows="2" placeholder="System instructions" prop:value=move || new_agent_sys.get() on:input=move |ev| set_new_agent_sys.set(event_target_value(&ev)) />
                                <button class="z-btn z-btn-primary" type="button" on:click=move |_| {
                                    let name = new_agent_name.get().trim().to_string();
                                    let sys = new_agent_sys.get().trim().to_string();
                                    if name.is_empty() || sys.is_empty() { return; }
                                    set_new_agent_name.set(String::new());
                                    set_new_agent_sys.set(String::new());
                                    spawn_local(async move {
                                        match api_request("POST", "/api/agents", Some(json!({ "name": name, "systemInstructions": sys })), true).await {
                                            Ok(_) => load_all(),
                                            Err(e) => set_fetch_error.set(Some(format!("Create agent failed: {e}"))),
                                        }
                                    });
                                }>"Create Agent"</button>
                            </div>
                            {move || agents.get().into_iter().map(|a| {
                                let aid = a["_id"].as_str().unwrap_or("").to_string();
                                let name = a["name"].as_str().unwrap_or("").to_string();
                                let builtin = a["isBuiltIn"].as_bool() == Some(true);
                                view! {
                                    <div class="kv-row">
                                        <span>{name}</span>
                                        {if builtin {
                                            view! { <span class="z-badge">"Built-in"</span> }.into_any()
                                        } else {
                                            view! {
                                                <button class="z-btn z-btn-sm z-btn-danger" type="button" on:click=move |_| {
                                                    let id_c = aid.clone();
                                                    spawn_local(async move {
                                                        let _ = api_request("DELETE", &format!("/api/agents/{id_c}"), None, true).await;
                                                        load_all();
                                                    });
                                                }>"Delete"</button>
                                            }.into_any()
                                        }}
                                    </div>
                                }
                            }).collect::<Vec<_>>()}
                        </Show>

                        <Show when=move || active_modal.get().as_deref() == Some("prompts")>
                            <div style="display:grid; gap:8px; margin-bottom:12px;">
                                <input class="z-input" placeholder="Prompt title" prop:value=move || new_prompt_title.get() on:input=move |ev| set_new_prompt_title.set(event_target_value(&ev)) />
                                <textarea class="z-input" rows="2" placeholder="Prompt content" prop:value=move || new_prompt_content.get() on:input=move |ev| set_new_prompt_content.set(event_target_value(&ev)) />
                                <button class="z-btn z-btn-primary" type="button" on:click=move |_| {
                                    let t = new_prompt_title.get().trim().to_string();
                                    let c = new_prompt_content.get().trim().to_string();
                                    if t.is_empty() || c.is_empty() { return; }
                                    set_new_prompt_title.set(String::new());
                                    set_new_prompt_content.set(String::new());
                                    spawn_local(async move {
                                        match api_request("POST", "/api/user/prompts", Some(json!({ "title": t, "content": c, "category": "custom" })), true).await {
                                            Ok(_) => load_all(),
                                            Err(e) => set_fetch_error.set(Some(format!("Save prompt failed: {e}"))),
                                        }
                                    });
                                }>"Save Prompt"</button>
                            </div>
                            {move || prompts.get().into_iter().map(|p| {
                                let pid = p["_id"].as_str().unwrap_or("").to_string();
                                let title = p["title"].as_str().unwrap_or("").to_string();
                                let content = p["content"].as_str().unwrap_or("").to_string();
                                view! {
                                    <div class="kv-row">
                                        <strong>{title}</strong>
                                        <div style="display:flex; gap:6px;">
                                            <button class="z-btn z-btn-sm" type="button" on:click=move |_| {
                                                set_draft.set(content.clone());
                                                set_active_modal.set(None);
                                            }>"Insert"</button>
                                            <button class="z-btn z-btn-sm z-btn-danger" type="button" on:click=move |_| {
                                                let id_c = pid.clone();
                                                spawn_local(async move {
                                                    let _ = api_request("DELETE", &format!("/api/user/prompts/{id_c}"), None, true).await;
                                                    load_all();
                                                });
                                            }>"Delete"</button>
                                        </div>
                                    </div>
                                }
                            }).collect::<Vec<_>>()}
                        </Show>

                        <Show when=move || active_modal.get().as_deref() == Some("models")>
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
                                            set_selected_provider_key.set(pk.clone());
                                            set_selected_model_id.set(mi.clone());
                                            spawn_local(async move {
                                                let _ = api_request("POST", "/api/models/default", Some(json!({ "providerKey": pk, "modelId": mi })), true).await;
                                            });
                                            set_active_modal.set(None);
                                        }>"Use & Set Default"</button>
                                    </div>
                                }
                            }).collect::<Vec<_>>()}
                        </Show>

                        <Show when=move || active_modal.get().as_deref() == Some("export")>
                            <div style="display:flex; gap:10px;">
                                <button class="z-btn z-btn-primary" type="button" on:click=move |_| {
                                    let md = messages.get().into_iter().map(|m| {
                                        let r = m["role"].as_str().unwrap_or("assistant");
                                        let c = m["content"].as_str().unwrap_or("");
                                        format!("### {r}\n\n{c}\n")
                                    }).collect::<Vec<_>>().join("\n");
                                    download_text_file("zytherion-conversation.md", &md, "text/markdown");
                                }>"Download Markdown (.md)"</button>
                                <button class="z-btn" type="button" on:click=move |_| {
                                    let j = serde_json::to_string_pretty(&messages.get()).unwrap_or_else(|_| "[]".into());
                                    download_text_file("zytherion-conversation.json", &j, "application/json");
                                }>"Download JSON (.json)"</button>
                            </div>
                        </Show>
                    </div>
                </div>
            </div>
        </Show>
    }
}
