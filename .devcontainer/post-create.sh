#!/usr/bin/env bash
# Runs once after the container is created. Safe to re-run.
set -euo pipefail

cd /workspaces/hypermap

# Volumes mounted inside the workspace are created root-owned.
sudo chown vscode:vscode mech_posix/target www/node_modules polyfill/node_modules

# VS Code copies the host's ~/.gitconfig in, which may point git's GitHub
# credential helper at a host-only gh path. Re-point it at this container's gh.
gh auth status >/dev/null 2>&1 && gh auth setup-git || true

(cd www && npm ci)
# The polyfill's tests run in Chromium, Firefox and WebKit through Playwright.
(cd polyfill && npm ci && sudo npx playwright install-deps chromium firefox webkit && npx playwright install chromium firefox webkit)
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
