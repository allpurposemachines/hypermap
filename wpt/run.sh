#!/bin/sh
# Runs the web-platform-tests in tests.json in script realms: checks out WPT
# if needed, starts WPT's server, runs one host's runner, and stops the
# server. The host is mech (the default: Mech's V8 realms) or a browser for
# the polyfill (chromium, firefox or webkit). Other arguments pass through:
# --update, or path prefixes to filter by.
#
#   wpt/run.sh [mech|chromium|firefox|webkit] [--update] [prefix...]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
host=mech
case "${1:-}" in mech | chromium | firefox | webkit) host=$1; shift ;; esac
"$here/fetch.sh"
mkdir -p "$here/results"
cd "$here/checkout"
setsid uv run --python 3.12 --no-project python ../serve.py --no-h2 >"$here/results/server.log" 2>&1 &
server=$!
trap 'kill -- "-$server" 2>/dev/null || true' EXIT INT TERM
until curl -sf -o /dev/null http://localhost:8000/resources/testharness.js; do
	kill -0 "$server" 2>/dev/null || { cat "$here/results/server.log"; exit 1; }
	sleep 1
done
if [ "$host" = mech ]; then
	cd "$here/../mech"
	cargo run --release -q --example wpt -- "$@"
else
	node "$here/run-polyfill.mjs" --browser "$host" "$@"
fi
