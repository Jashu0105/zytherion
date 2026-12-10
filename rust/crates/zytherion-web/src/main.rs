#![forbid(unsafe_code)]

mod api;
mod pages_account;
mod pages_auth;
mod pages_workspace;

use leptos::prelude::*;

use crate::api::{init_theme, window};
use crate::pages_account::{ProfilePage, SettingsPage};
use crate::pages_auth::{ForgotPasswordPage, LoginPage, ResetPasswordPage};
use crate::pages_workspace::WorkspacePage;

#[component]
fn App() -> impl IntoView {
    init_theme();
    let path = window().location().pathname().unwrap_or_default();
    let body_cls = match path.as_str() {
        "/login.html" | "/login" | "/forgot-password.html" | "/forgot-password"
        | "/reset-password.html" | "/reset-password" => "page-auth",
        "/settings.html" | "/settings" | "/profile.html" | "/profile" => "page-account",
        _ => "page-workspace",
    };
    if let Some(body) = crate::api::document().body() {
        body.set_class_name(body_cls);
    }

    view! {
        {move || match path.as_str() {
            "/login.html" | "/login" => view! { <LoginPage /> }.into_any(),
            "/settings.html" | "/settings" => view! { <SettingsPage /> }.into_any(),
            "/profile.html" | "/profile" => view! { <ProfilePage /> }.into_any(),
            "/forgot-password.html" | "/forgot-password" => view! { <ForgotPasswordPage /> }.into_any(),
            "/reset-password.html" | "/reset-password" => view! { <ResetPasswordPage /> }.into_any(),
            _ => view! { <WorkspacePage /> }.into_any(),
        }}
    }
}

fn main() {
    leptos::mount::mount_to_body(App);
}
