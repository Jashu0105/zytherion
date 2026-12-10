#![forbid(unsafe_code)]

use leptos::prelude::*;
use leptos::task::spawn_local;
use serde_json::json;

use crate::api::{api_request, navigate_to, set_session_tokens, window};

#[component]
pub fn LoginPage() -> impl IntoView {
    let (tab, set_tab) = signal("login".to_string());
    let (email, set_email) = signal(String::new());
    let (password, set_password) = signal(String::new());
    let (show_pw, set_show_pw) = signal(false);
    let (reg_name, set_reg_name) = signal(String::new());
    let (reg_email, set_reg_email) = signal(String::new());
    let (reg_pw, set_reg_pw) = signal(String::new());
    let (reg_pw_confirm, set_reg_pw_confirm) = signal(String::new());
    let (show_reg_pw, set_show_reg_pw) = signal(false);
    let (alert, set_alert) = signal::<Option<(bool, String)>>(None);
    let (busy, set_busy) = signal(false);

    let on_login = move |ev: leptos::ev::SubmitEvent| {
        ev.prevent_default();
        let em = email.get();
        let pw = password.get();
        set_busy.set(true);
        set_alert.set(None);
        spawn_local(async move {
            match api_request(
                "POST",
                "/api/auth/login",
                Some(json!({ "email": em, "password": pw })),
                false,
            )
            .await
            {
                Ok(val) => {
                    let access = val["accessToken"].as_str().unwrap_or("");
                    let refresh = val["refreshToken"].as_str();
                    set_session_tokens(access, refresh, Some(&val["user"]));
                    navigate_to("/");
                }
                Err(e) => {
                    set_alert.set(Some((false, e)));
                    set_busy.set(false);
                }
            }
        });
    };

    let on_register = move |ev: leptos::ev::SubmitEvent| {
        ev.prevent_default();
        let nm = reg_name.get();
        let em = reg_email.get();
        let pw = reg_pw.get();
        let pwc = reg_pw_confirm.get();
        if pw != pwc {
            set_alert.set(Some((false, "Passwords do not match.".into())));
            return;
        }
        set_busy.set(true);
        set_alert.set(None);
        spawn_local(async move {
            match api_request(
                "POST",
                "/api/auth/register",
                Some(json!({ "name": nm, "email": em, "password": pw })),
                false,
            )
            .await
            {
                Ok(val) => {
                    let msg = val["message"].as_str().unwrap_or("Account created! Please sign in.").to_string();
                    set_alert.set(Some((true, msg)));
                    set_tab.set("login".into());
                }
                Err(e) => {
                    set_alert.set(Some((false, e)));
                }
            }
            set_busy.set(false);
        });
    };

    view! {
        <div class="auth-shell">
            <div class="brand-head">
                <img src="/assets/logo.jpeg" alt="Zytherion Logo" />
                <div>
                    <h1>"Zytherion AI"</h1>
                    <p>"Intelligence. Without Limits. • Zytherion Technologies"</p>
                </div>
            </div>

            <div class="auth-tabs">
                <button
                    class=move || if tab.get() == "login" { "auth-tab active" } else { "auth-tab" }
                    type="button"
                    on:click=move |_| set_tab.set("login".into())
                >
                    "Sign In"
                </button>
                <button
                    class=move || if tab.get() == "register" { "auth-tab active" } else { "auth-tab" }
                    type="button"
                    on:click=move |_| set_tab.set("register".into())
                >
                    "Create Account"
                </button>
            </div>

            {move || alert.get().map(|(ok, msg)| {
                let cls = if ok { "alert-box success" } else { "alert-box error" };
                view! { <div class=cls style="display:block;">{msg}</div> }
            })}

            <Show when=move || tab.get() == "login">
                <form id="loginForm" on:submit=on_login>
                    <div class="field">
                        <label>"Email Address"</label>
                        <input
                            class="z-input"
                            type="email"
                            placeholder="developer@zytherion.ai"
                            required=true
                            prop:value=move || email.get()
                            on:input=move |ev| set_email.set(event_target_value(&ev))
                        />
                    </div>
                    <div class="field">
                        <label>"Password"</label>
                        <div class="z-password-field">
                            <input
                                class="z-input"
                                type=move || if show_pw.get() { "text" } else { "password" }
                                placeholder="Enter your password"
                                required=true
                                prop:value=move || password.get()
                                on:input=move |ev| set_password.set(event_target_value(&ev))
                            />
                            <button
                                type="button"
                                class="z-icon-btn sm z-password-toggle"
                                on:click=move |_| set_show_pw.update(|v| *v = !*v)
                            >
                                {move || if show_pw.get() { "Hide" } else { "Show" }}
                            </button>
                        </div>
                    </div>
                    <button class="z-btn z-btn-primary" type="submit" disabled=move || busy.get() style="width:100%; padding:11px;">
                        {move || if busy.get() { "Signing in..." } else { "Sign In to Workspace" }}
                    </button>
                    <div class="auth-links">
                        <a href="/forgot-password.html">"Forgot password?"</a>
                        <span>"Personal & Business Workspace"</span>
                    </div>
                </form>
            </Show>

            <Show when=move || tab.get() == "register">
                <form id="registerForm" on:submit=on_register>
                    <div class="field">
                        <label>"Full Name"</label>
                        <input
                            class="z-input"
                            type="text"
                            placeholder="Developer Name"
                            prop:value=move || reg_name.get()
                            on:input=move |ev| set_reg_name.set(event_target_value(&ev))
                        />
                    </div>
                    <div class="field">
                        <label>"Email Address"</label>
                        <input
                            class="z-input"
                            type="email"
                            placeholder="developer@zytherion.ai"
                            required=true
                            prop:value=move || reg_email.get()
                            on:input=move |ev| set_reg_email.set(event_target_value(&ev))
                        />
                    </div>
                    <div class="field">
                        <label>"Password"</label>
                        <div class="z-password-field">
                            <input
                                class="z-input"
                                type=move || if show_reg_pw.get() { "text" } else { "password" }
                                placeholder="Min 8 chars, upper, digit, symbol"
                                required=true
                                prop:value=move || reg_pw.get()
                                on:input=move |ev| set_reg_pw.set(event_target_value(&ev))
                            />
                            <button
                                type="button"
                                class="z-icon-btn sm z-password-toggle"
                                on:click=move |_| set_show_reg_pw.update(|v| *v = !*v)
                            >
                                {move || if show_reg_pw.get() { "Hide" } else { "Show" }}
                            </button>
                        </div>
                    </div>
                    <div class="field">
                        <label>"Confirm Password"</label>
                        <input
                            class="z-input"
                            type=move || if show_reg_pw.get() { "text" } else { "password" }
                            placeholder="Re-enter your password"
                            required=true
                            prop:value=move || reg_pw_confirm.get()
                            on:input=move |ev| set_reg_pw_confirm.set(event_target_value(&ev))
                        />
                    </div>
                    <button class="z-btn z-btn-primary" type="submit" disabled=move || busy.get() style="width:100%; padding:11px;">
                        "Create Account"
                    </button>
                </form>
            </Show>
        </div>
    }
}

#[component]
pub fn ForgotPasswordPage() -> impl IntoView {
    let (email, set_email) = signal(String::new());
    let (msg, set_msg) = signal::<Option<String>>(None);

    let on_submit = move |ev: leptos::ev::SubmitEvent| {
        ev.prevent_default();
        let em = email.get();
        spawn_local(async move {
            let res = api_request(
                "POST",
                "/api/auth/forgot-password",
                Some(json!({ "email": em })),
                false,
            )
            .await;
            set_msg.set(Some(match res {
                Ok(v) => v["message"].as_str().unwrap_or("Reset email sent.").to_string(),
                Err(e) => e,
            }));
        });
    };

    view! {
        <div class="auth-shell">
            <div class="brand-head">
                <img src="/assets/logo.jpeg" alt="Zytherion Logo" />
                <div>
                    <h1>"Reset Password"</h1>
                    <p>"Zytherion AI • Zytherion Technologies"</p>
                </div>
            </div>
            {move || msg.get().map(|m| view! { <div class="alert-box success" style="display:block;">{m}</div> })}
            <form on:submit=on_submit>
                <div class="field">
                    <label>"Email Address"</label>
                    <input class="z-input" type="email" required=true prop:value=move || email.get() on:input=move |ev| set_email.set(event_target_value(&ev)) />
                </div>
                <button type="submit" class="z-btn z-btn-primary" style="width:100%; padding:11px;">"Send Reset Link"</button>
                <div class="back-link"><a href="/login.html">"← Back to Sign In"</a></div>
            </form>
        </div>
    }
}

#[component]
pub fn ResetPasswordPage() -> impl IntoView {
    let (pw, set_pw) = signal(String::new());
    let (confirm, set_confirm) = signal(String::new());
    let (msg, set_msg) = signal::<Option<String>>(None);

    let on_submit = move |ev: leptos::ev::SubmitEvent| {
        ev.prevent_default();
        let p1 = pw.get();
        let p2 = confirm.get();
        if p1 != p2 {
            set_msg.set(Some("Passwords do not match.".into()));
            return;
        }
        let search = window().location().search().unwrap_or_default();
        let tok = search
            .trim_start_matches('?')
            .split('&')
            .find_map(|kv| kv.strip_prefix("token="))
            .unwrap_or("")
            .to_string();
        spawn_local(async move {
            let res = api_request(
                "POST",
                "/api/auth/reset-password",
                Some(json!({ "token": tok, "password": p1 })),
                false,
            )
            .await;
            set_msg.set(Some(match res {
                Ok(v) => v["message"].as_str().unwrap_or("Password updated.").to_string(),
                Err(e) => e,
            }));
        });
    };

    view! {
        <div class="auth-shell">
            <div class="brand-head">
                <img src="/assets/logo.jpeg" alt="Zytherion Logo" />
                <div>
                    <h1>"Create New Password"</h1>
                    <p>"Zytherion AI • Zytherion Technologies"</p>
                </div>
            </div>
            {move || msg.get().map(|m| view! { <div class="alert-box" style="display:block;">{m}</div> })}
            <form on:submit=on_submit>
                <div class="field">
                    <label>"New Password"</label>
                    <input class="z-input" type="password" required=true prop:value=move || pw.get() on:input=move |ev| set_pw.set(event_target_value(&ev)) />
                </div>
                <div class="field">
                    <label>"Confirm Password"</label>
                    <input class="z-input" type="password" required=true prop:value=move || confirm.get() on:input=move |ev| set_confirm.set(event_target_value(&ev)) />
                </div>
                <button type="submit" class="z-btn z-btn-primary" style="width:100%; padding:11px;">"Update Password"</button>
                <div class="back-link"><a href="/login.html">"← Back to Sign In"</a></div>
            </form>
        </div>
    }
}
