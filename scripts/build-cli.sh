#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

exec cargo build --release -p lunee-cli \
  --features claude,codex,acp,antigravity-store "$@"
