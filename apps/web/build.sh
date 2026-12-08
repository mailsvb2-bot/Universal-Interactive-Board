#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
cargo build --locked -p uib-web --target wasm32-unknown-unknown --release
mkdir -p dist/web
cp apps/web/*.html apps/web/*.css apps/web/*.js apps/web/*.webmanifest apps/web/*.svg dist/web/
cp "${CARGO_TARGET_DIR:-target}"/wasm32-unknown-unknown/release/uib_web.wasm dist/web/
