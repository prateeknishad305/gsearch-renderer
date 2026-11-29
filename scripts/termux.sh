#!/usr/bin/env bash
# Run gsearch-renderer on an Android phone (Termux) so the searches leave
# from the phone's own mobile / home connection.
#
# This is the only genuinely residential exit that costs nothing: the
# renderer's traffic goes out over the phone's carrier line, so the address
# the site sees is a subscriber address rather than a hosting one.  Google
# refuses hosting addresses, so the renderer is placed where the address is
# allowed to be a subscriber address.
#
# The phone has to have Termux (F-Droid or the Play Store build), which
# ships a package manager that already knows how to install Node and
# Chromium for this architecture.
set -euo pipefail

PORT="${PORT:-3000}"
HOST="${HOST:-127.0.0.1}"
ROOT="${GSR_ROOT:-$HOME/gsearch-renderer}"
REPO="${GSR_REPO:-https://github.com/prateeknishad305/gsearch-renderer.git}"
BRANCH="${GSR_BRANCH:-main}"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

require_termux() {
  if [ ! -d "${PREFIX:-/nonexistent}" ] || [ ! -d "/data/data/com.termux" ]; then
    die "this script has to run inside Termux on Android"
  fi
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "$1 is missing -- run: pkg install $1"
}

install_packages() {
  say "installing packages"
  pkg update -y
  pkg install -y nodejs-lts git chromium
}

install_node() {
  if ! command -v node >/dev/null 2>&1; then
    die "node is missing -- run: pkg install nodejs-lts"
  fi
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$major" -lt 20 ]; then
    die "node $major is too old -- the renderer needs node 20 or newer"
  fi
}

fetch_code() {
  if [ -d "$ROOT/.git" ]; then
    say "updating $ROOT"
    git -C "$ROOT" fetch --depth 1 origin "$BRANCH"
    git -C "$ROOT" reset --hard "origin/$BRANCH"
  else
    say "cloning $REPO into $ROOT"
    git clone --depth 1 --branch "$BRANCH" "$REPO" "$ROOT"
  fi
}

install_deps() {
  say "installing node dependencies"
  (cd "$ROOT" && npm ci --omit=dev || npm install --omit=dev)
}

write_env() {
  local env_file="$ROOT/.env"
  say "writing $env_file"
  cat >"$env_file" <<EOF
PORT=$PORT
HOST=$HOST
NODE_ENV=production
CHROMIUM_SOURCE=system
CHROMIUM_PATH=$PREFIX/bin/chromium
EOF
}

start_server() {
  say "starting the renderer on $HOST:$PORT"
  (cd "$ROOT" && nohup node server.js >"$ROOT/server.log" 2>&1 &)
  sleep 3
  if ! curl -fsS "http://$HOST:$PORT/api/health" >/dev/null 2>&1; then
    say "the server did not answer yet -- check $ROOT/server.log"
    tail -n 20 "$ROOT/server.log" 2>/dev/null || true
    return 1
  fi
  say "the renderer is up"
}

check_residential() {
  say "checking the exit address"
  node "$ROOT/scripts/resi-check.js" --api "http://$HOST:$PORT" --ip-only || true
}

main() {
  require_termux
  install_packages
  install_node
  fetch_code
  install_deps
  write_env
  start_server
  check_residential
  say ""
  say "search from this phone:"
  say "  curl \"http://$HOST:$PORT/api/search?q=open+source+database&engine=google\""
}

case "${1:-setup}" in
  setup) main ;;
  start)
    require_termux
    write_env
    start_server
    ;;
  check) check_residential ;;
  *)
    die "usage: $(basename "$0") [setup|start|check]"
    ;;
esac
