#!/usr/bin/env bash
# Runs once after the container is created. Safe to re-run.
set -euo pipefail

cd /workspaces/hypermap

# Volumes mounted inside the workspace are created root-owned.
sudo chown vscode:vscode mech_posix/target www/node_modules

(cd www && npm ci)
deno cache example_server/app.ts || echo 'deno cache failed (offline?); will retry on first run'

cat <<'EOF'

HyperMap dev container ready.
  Example server:  MODE=DEV deno run --allow-net --allow-read --allow-env --watch=. example_server/app.ts
  Dev TLS server:  caddy run
  Website:         cd www && npm run serve
  Spec:            make -C spec
  mech client:     cd mech_posix && cargo build --no-default-features --bin mech
  mech tests:      cd mech_posix && cargo test --lib --no-default-features
  Claude Code:     claude   (state persists in ~/.devcontainers/hypermap/claude on the host)
EOF
