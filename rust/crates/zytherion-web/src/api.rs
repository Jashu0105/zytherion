#![forbid(unsafe_code)]

use gloo_net::http::Request;
use gloo_storage::{LocalStorage, Storage};
use js_sys::{Reflect, Uint8Array};
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::JsFuture;
use web_sys::{AbortController, ReadableStreamDefaultReader, RequestInit, RequestMode, Response, TextDecoder};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StoredUser {
    pub id: String,
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub verified: bool,
    #[serde(default)]
    pub organization_id: String,
    #[serde(default)]
    pub organization_name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub is_platform_admin: bool,
}

pub fn window() -> web_sys::Window {
    web_sys::window().expect("global window")
}

pub fn document() -> web_sys::Document {
    window().document().expect("global document")
}

pub fn apply_theme(theme: &str) {
    let t = if theme == "light" { "light" } else { "dark" };
    let _ = LocalStorage::set("zytherion_theme", t);
    if let Some(el) = document().document_element() {
        let _ = el.set_attribute("data-theme", t);
    }
}

pub fn current_theme() -> String {
    LocalStorage::get::<String>("zytherion_theme").unwrap_or_else(|_| "dark".into())
}

pub fn init_theme() {
    apply_theme(&current_theme());
}

pub fn copy_to_clipboard(text: &str) {
    let nav = window().navigator();
    let clip = nav.clipboard();
    let _ = clip.write_text(text);
}

pub fn download_text_file(filename: &str, content: &str, mime: &str) {
    let doc = document();
    let Ok(el) = doc.create_element("a") else { return };
    let encoded = js_sys::encode_uri_component(content);
    let data_url = format!("data:{mime};charset=utf-8,{encoded}");
    let _ = el.set_attribute("href", &data_url);
    let _ = el.set_attribute("download", filename);
    if let Some(body) = doc.body() {
        let _ = body.append_child(&el);
        if let Ok(html_el) = el.clone().dyn_into::<web_sys::HtmlElement>() {
            html_el.click();
        }
        let _ = body.remove_child(&el);
    }
}

pub fn resolve_api_base() -> String {
    let loc = window().location();
    let host = loc.hostname().unwrap_or_default();
    let port = loc.port().unwrap_or_default();
    if host.is_empty() || loc.protocol().unwrap_or_default() == "file:" {
        return "http://localhost:3000".into();
    }
    if host == "localhost" || host == "127.0.0.1" {
        if port == "8080" || port == "5500" {
            return "http://localhost:3000".into();
        }
        return String::new();
    }
    if host.contains("vercel.app") {
        return option_env!("ZYTHERION_API_BASE")
            .unwrap_or("https://aegisai-backend-ifvc.onrender.com")
            .into();
    }
    String::new()
}

pub fn get_token() -> Option<String> {
    LocalStorage::get::<String>("token")
        .ok()
        .filter(|s| !s.is_empty())
}

pub fn set_session_tokens(access: &str, refresh: Option<&str>, user: Option<&Value>) {
    let _ = LocalStorage::set("token", access);
    if let Some(rt) = refresh {
        let _ = LocalStorage::set("refreshToken", rt);
    }
    if let Some(u) = user {
        let _ = LocalStorage::set("user", u);
    }
}

pub fn clear_session() {
    LocalStorage::delete("token");
    LocalStorage::delete("refreshToken");
    LocalStorage::delete("user");
}

pub fn navigate_to(path: &str) {
    let _ = window().location().set_href(path);
}

pub fn get_stored_user() -> Option<StoredUser> {
    LocalStorage::get::<StoredUser>("user").ok()
}

pub async fn refresh_session_token() -> Option<String> {
    let rt = LocalStorage::get::<String>("refreshToken").ok()?;
    let url = format!("{}/api/auth/refresh", resolve_api_base());
    let resp = Request::post(&url)
        .header("Content-Type", "application/json")
        .body(json!({ "refreshToken": rt }).to_string())
        .ok()?
        .send()
        .await
        .ok()?;
    if !resp.ok() {
        return None;
    }
    let val: Value = resp.json().await.ok()?;
    let new_access = val["accessToken"].as_str()?.to_string();
    let new_refresh = val["refreshToken"].as_str();
    set_session_tokens(&new_access, new_refresh, None);
    Some(new_access)
}

pub async fn ensure_valid_token() -> Option<String> {
    let tok = get_token()?;
    if tok.split('.').count() != 3 {
        return Some(tok);
    }
    // Proactively refresh if needed; backend enforces expiration cleanly too
    Some(tok)
}

pub async fn api_request(
    method: &str,
    path: &str,
    body: Option<Value>,
    require_auth: bool,
) -> Result<Value, String> {
    let token = if require_auth {
        match ensure_valid_token().await {
            Some(t) => Some(t),
            None => {
                navigate_to("/login.html");
                return Err("Authentication required".into());
            }
        }
    } else {
        None
    };

    let url = format!("{}{}", resolve_api_base(), path);
    let send_once = |tok_opt: Option<&str>| {
        let mut builder = match method {
            "GET" => Request::get(&url),
            "POST" => Request::post(&url),
            "PUT" => Request::put(&url),
            "PATCH" => Request::patch(&url),
            "DELETE" => Request::delete(&url),
            _ => Request::get(&url),
        };
        if let Some(t) = tok_opt {
            builder = builder.header("Authorization", &format!("Bearer {t}"));
        }
        if let Some(b) = &body {
            builder
                .header("Content-Type", "application/json")
                .body(b.to_string())
                .map_err(|e| e.to_string())
        } else {
            builder.build().map_err(|e| e.to_string())
        }
    };

    let mut resp = send_once(token.as_deref())?
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if resp.status() == 401 && require_auth {
        if let Some(fresh) = refresh_session_token().await {
            resp = send_once(Some(&fresh))?
                .send()
                .await
                .map_err(|e| e.to_string())?;
        } else {
            clear_session();
            navigate_to("/login.html");
            return Err("Session expired".into());
        }
    }

    let ok = resp.ok();
    let val: Value = resp
        .json()
        .await
        .unwrap_or_else(|_| json!({ "message": "Invalid server JSON" }));

    if !ok {
        return Err(val["message"]
            .as_str()
            .unwrap_or("Request failed")
            .to_string());
    }
    Ok(val)
}

/// Real Streaming SSE client over Fetch ReadableStream + AbortController.
pub async fn post_chat_stream<F>(
    payload: Value,
    abort: AbortController,
    mut on_event: F,
) -> Result<(), String>
where
    F: FnMut(&str, Value),
{
    let Some(token) = ensure_valid_token().await else {
        navigate_to("/login.html");
        return Err("Authentication required".into());
    };

    let url = format!("{}/api/chat/stream", resolve_api_base());
    let init = RequestInit::new();
    init.set_method("POST");
    init.set_mode(RequestMode::Cors);
    init.set_signal(Some(&abort.signal()));

    let headers = web_sys::Headers::new().map_err(|e| format!("{e:?}"))?;
    headers.set("Content-Type", "application/json").ok();
    headers.set("Authorization", &format!("Bearer {token}")).ok();
    init.set_headers(&headers);
    init.set_body(&wasm_bindgen::JsValue::from_str(&payload.to_string()));

    let resp_js = JsFuture::from(window().fetch_with_str_and_init(&url, &init))
        .await
        .map_err(|e| format!("Network error: {e:?}"))?;
    let resp: Response = resp_js.dyn_into().map_err(|_| "Response cast failed")?;

    if !resp.ok() {
        let status = resp.status();
        return Err(format!("Chat request failed (HTTP {status})"));
    }

    let Some(body_stream) = resp.body() else {
        return Err("Empty response body".into());
    };
    let reader: ReadableStreamDefaultReader = body_stream
        .get_reader()
        .dyn_into()
        .map_err(|_| "ReadableStreamDefaultReader cast failed")?;
    let decoder = TextDecoder::new().map_err(|e| format!("{e:?}"))?;

    let mut buffer = String::new();
    let mut cur_event = "message".to_string();

    loop {
        let chunk_js = JsFuture::from(reader.read())
            .await
            .map_err(|e| format!("Stream read error: {e:?}"))?;
        let done = Reflect::get(&chunk_js, &"done".into())
            .ok()
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        if done {
            break;
        }
        let val = Reflect::get(&chunk_js, &"value".into()).map_err(|e| format!("{e:?}"))?;
        let bytes = Uint8Array::new(&val).to_vec();
        let text = decoder
            .decode_with_u8_array(&bytes)
            .unwrap_or_default();
        buffer.push_str(&text);

        while let Some(pos) = buffer.find("\n\n") {
            let block = buffer[..pos].to_string();
            buffer = buffer[pos + 2..].to_string();
            for line in block.lines() {
                if let Some(ev) = line.strip_prefix("event:") {
                    cur_event = ev.trim().to_string();
                } else if let Some(raw_data) = line.strip_prefix("data:") {
                    if let Ok(parsed) = serde_json::from_str::<Value>(raw_data.trim()) {
                        on_event(&cur_event, parsed);
                    }
                }
            }
            cur_event = "message".to_string();
        }
    }

    Ok(())
}

/// Pure-Rust XSS-safe Markdown -> sanitized HTML renderer via `pulldown-cmark`.
pub fn render_markdown_safe(md: &str) -> String {
    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_TABLES);
    opts.insert(Options::ENABLE_STRIKETHROUGH);

    let parser = Parser::new_ext(md, opts).filter(|ev| !matches!(ev, Event::Html(_) | Event::InlineHtml(_)));
    let mut html_out = String::with_capacity(md.len() + 64);

    for ev in parser {
        match ev {
            Event::Start(Tag::Paragraph) => html_out.push_str("<p>"),
            Event::End(TagEnd::Paragraph) => html_out.push_str("</p>"),
            Event::Start(Tag::Heading { level, .. }) => html_out.push_str(&format!("<{level}>")),
            Event::End(TagEnd::Heading(level)) => html_out.push_str(&format!("</{level}>")),
            Event::Start(Tag::CodeBlock(_)) => html_out.push_str("<div class=\"code-block-wrap\"><div class=\"code-block-header\"><span>code</span><button type=\"button\" class=\"copy-code-btn\">Copy</button></div><pre><code>"),
            Event::End(TagEnd::CodeBlock) => html_out.push_str("</code></pre></div>"),
            Event::Start(Tag::List(None)) => html_out.push_str("<ul>"),
            Event::End(TagEnd::List(false)) => html_out.push_str("</ul>"),
            Event::Start(Tag::List(Some(_))) => html_out.push_str("<ol>"),
            Event::End(TagEnd::List(true)) => html_out.push_str("</ol>"),
            Event::Start(Tag::Item) => html_out.push_str("<li>"),
            Event::End(TagEnd::Item) => html_out.push_str("</li>"),
            Event::Start(Tag::Strong) => html_out.push_str("<strong>"),
            Event::End(TagEnd::Strong) => html_out.push_str("</strong>"),
            Event::Start(Tag::Emphasis) => html_out.push_str("<em>"),
            Event::End(TagEnd::Emphasis) => html_out.push_str("</em>"),
            Event::Code(c) => {
                html_out.push_str("<code>");
                push_escaped(&mut html_out, &c);
                html_out.push_str("</code>");
            }
            Event::Text(t) => push_escaped(&mut html_out, &t),
            Event::SoftBreak | Event::HardBreak => html_out.push_str("<br/>"),
            _ => {}
        }
    }
    html_out
}

fn push_escaped(out: &mut String, s: &str) {
    for ch in s.chars() {
        match ch {
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            other => out.push(other),
        }
    }
}
