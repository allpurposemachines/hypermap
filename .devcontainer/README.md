# Dev container

One container with every toolchain the repo needs:

| Tool | Used by |
| ---- | ------- |
| Rust (rustup stable) | `mech_posix` (`mech` client and lib tests) |
| scdoc | `mech_posix` man page (`make`) |
| Node (major from `www/.nvmrc`) | `www`, `polyfill`, `example_server` (wrangler and workerd from npm) |
| uv + Bikeshed | `spec` |
| Caddy | local TLS dev server (`caddy run`) |
| gh, Jujutsu (`jj`), Claude Code | version control, GitHub and agent work |

## Using it

Open the repo in VS Code with Docker running and choose **Reopen in
Container**. The first build takes a few minutes.

The commands are the same as in [AGENTS.md](../AGENTS.md), except for
`mech_posix`: the Servo-based `mechd` daemon isn't supported in the container,
because it's being replaced by a native user agent (#30) and Servo needs a large set of native
libraries. Build without the `daemon` feature:

```sh
cd mech_posix
cargo build --no-default-features --bin mech
cargo test --lib --no-default-features
```

## What persists

Host directories under `~/.devcontainers/hypermap/`, bind-mounted, so they
survive rebuilds, container and image deletion and `docker volume prune`:

| Host | Container | Contents |
| ---- | --------- | -------- |
| `claude/` | `~/.claude` (`CLAUDE_CONFIG_DIR`) | Claude Code login, settings, history, sessions (`claude --resume`) |
| `gh/` | `~/.config/gh` | GitHub CLI login |
| `jj/` | `~/.config/jj` | Jujutsu user config |
| `caddy/` | `~/.local/share/caddy` | Caddy's local CA |

Claude Code keeps its login in the macOS Keychain on the host, which the
container can't read, so log in once inside the container (`claude`, then
`/login`). After that the login is stored in `claude/.credentials.json` and
survives rebuilds. Sessions are keyed by the working directory, which is fixed
at `/workspaces/hypermap`, so they resume across rebuilds too. The host's own
`~/.claude` isn't shared, because its sessions are keyed by macOS paths.

Named Docker volumes hold caches, which are fast on macOS and safe to delete:
the Cargo registry, `mech_posix/target`, each package's `node_modules`, and
Playwright's browsers.

## Jujutsu

The repo is a plain Git repo. To use `jj` in it, colocate once (this adds a
`.jj/` directory next to `.git/`, which lives in the workspace and so persists):

```sh
jj config set --user user.name 'Your Name'
jj config set --user user.email 'you@example.com'
jj git init --colocate
```

The user config goes in the persisted `jj/` directory, so you only set it once.

## Trusting the dev certificates on the host

Caddy's `tls internal` certificates are signed by a local CA kept in the
persisted `caddy/` directory. To use `https://localhost:4000` and `:4001` from
a browser on the Mac, trust that CA once:

```sh
sudo security add-trusted-cert -d -r trustRoot \
	-k /Library/Keychains/System.keychain \
	~/.devcontainers/hypermap/caddy/pki/authorities/local/root.crt
```

The file appears after the first `caddy run`.
