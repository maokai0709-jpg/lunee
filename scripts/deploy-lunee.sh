#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

SKIP_WEB=0
RESTART=1

usage() {
  cat <<'EOF'
Usage: scripts/deploy-lunee.sh [--skip-web] [--no-restart]

Builds the web UI, builds the release CLI with the required agent features,
installs the binary into LUNEE_BIN_DIR, and restarts the systemd user service.

Environment:
  LUNEE_BIN_DIR         Default: /mnt/projects/relocated/lunee/bin
  LUNEE_SERVICE         Default: lunee-server.service
  LUNEE_PROXY_SERVICE   Default: lunee-tls-proxy.service (set empty to skip)
  LUNEE_HEALTH_URL      Default: http://127.0.0.1:47600/api/health
EOF
}

for arg in "$@"; do
  case "$arg" in
    --skip-web) SKIP_WEB=1 ;;
    --no-restart) RESTART=0 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

BIN_DIR="${LUNEE_BIN_DIR:-/mnt/projects/relocated/lunee/bin}"
SERVICE="${LUNEE_SERVICE:-lunee-server.service}"
PROXY_SERVICE="${LUNEE_PROXY_SERVICE:-lunee-tls-proxy.service}"
HEALTH_URL="${LUNEE_HEALTH_URL:-http://127.0.0.1:47600/api/health}"

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "Missing required command: $1" >&2
    exit 1
  }
}

need cargo
need install

if [ "$SKIP_WEB" -eq 0 ]; then
  need pnpm
  if [ ! -d apps/web/node_modules ]; then
    echo "apps/web/node_modules is missing; run: pnpm --dir apps/web install" >&2
    exit 1
  fi
  pnpm --dir apps/web typecheck
  pnpm --dir apps/web build
elif [ ! -f apps/web/dist/index.html ]; then
  echo "apps/web/dist/index.html is missing; run without --skip-web" >&2
  exit 1
fi

touch apps/web/dist
./scripts/build-cli.sh

NEW_BIN="$PWD/target/release/lunee"
[ -x "$NEW_BIN" ] || {
  echo "Release binary was not produced: $NEW_BIN" >&2
  exit 1
}

mkdir -p "$BIN_DIR"

if [ "$RESTART" -eq 1 ]; then
  need curl
  need systemctl
  echo "Stopping $SERVICE (active sessions will be interrupted)..."
  systemctl --user stop "$SERVICE"
fi

BACKUP=""
if [ -f "$BIN_DIR/lunee" ]; then
  BACKUP="$BIN_DIR/lunee.bak-$(date +%Y%m%d-%H%M%S)-$$"
  cp -a "$BIN_DIR/lunee" "$BACKUP"
fi

install -m 755 "$NEW_BIN" "$BIN_DIR/lunee.tmp"
mv "$BIN_DIR/lunee.tmp" "$BIN_DIR/lunee"

if ! cmp -s "$NEW_BIN" "$BIN_DIR/lunee"; then
  echo "Installed binary does not match the build output: $BIN_DIR/lunee" >&2
  exit 1
fi

if [ "$RESTART" -eq 0 ]; then
  echo "Installed $BIN_DIR/lunee; service restart skipped."
  exit 0
fi

systemctl --user start "$SERVICE"

healthy=0
for _ in $(seq 1 60); do
  if curl -fsS "$HEALTH_URL" 2>/dev/null | grep -q '"ok":true'; then
    healthy=1
    break
  fi
  sleep 0.5
done

if [ "$healthy" -ne 1 ]; then
  echo "Health check failed: $HEALTH_URL" >&2
  systemctl --user status "$SERVICE" --no-pager -l >&2 || true
  if [ -n "$BACKUP" ]; then
    echo "Restoring previous binary from $BACKUP" >&2
    systemctl --user stop "$SERVICE" || true
    cp -a "$BACKUP" "$BIN_DIR/lunee"
    systemctl --user start "$SERVICE" || true
  fi
  exit 1
fi

if [ -n "$PROXY_SERVICE" ] && systemctl --user list-unit-files "$PROXY_SERVICE" --no-legend 2>/dev/null | grep -q "$PROXY_SERVICE"; then
  systemctl --user start "$PROXY_SERVICE"
fi

find "$BIN_DIR" -maxdepth 1 -type f -name 'lunee.bak-*' -print0 \
  | sort -zr | tail -z -n +4 | xargs -0 -r rm -f --

echo "Deployed $BIN_DIR/lunee"
echo "Service $SERVICE is active; health check passed: $HEALTH_URL"
echo "Backup: ${BACKUP:-none}"
