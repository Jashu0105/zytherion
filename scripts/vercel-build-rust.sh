#!/usr/bin/env bash
set -euo pipefail

# Reproducible Vercel build script for Zytherion WASM frontend:
# Uses pre-built CI artifacts if SKIP_TRUNK_BUILD=1 and dist/index.html exists,
# otherwise provisions stable Rust + wasm32 target + trunk if missing and builds dist/.

if [[ "${SKIP_TRUNK_BUILD:-0}" == "1" && -f "dist/index.html" ]]; then
  echo "Using prebuilt CI dist/ artifacts."
  exit 0
fi

export PATH="$HOME/.cargo/bin:$PATH"

if ! command -v rustup >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
  export PATH="$HOME/.cargo/bin:$PATH"
fi

rustup target add wasm32-unknown-unknown

if ! command -v trunk >/dev/null 2>&1; then
  cargo install --locked trunk
fi

cd rust/crates/zytherion-web
trunk build --release
