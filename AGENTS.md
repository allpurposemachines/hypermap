# AGENTS.md

## Build & Run Commands
- **Environment**: Everything below works inside the dev container (`.devcontainer/`), which is the supported setup
- **Example server**: `cd example_server && npm run dev` (wrangler, in workerd, on :8000); `npm test` runs its tests against the real worker
- **Local dev server**: `caddy run` from repo root (serves the polyfill on :4000, proxies example server on :4001, both with TLS)
- **Polyfill tests**: `cd polyfill && npm test` runs everything in Node, Chromium, Firefox and WebKit (Vitest + Playwright); `npm run test:node` is the fast loop. Property-based tests use fast-check; `HYPERMAP_RUNS=5000 npm test` runs them harder
- **Polyfill benchmarks**: `cd polyfill && npm run bench`
- **Sandbox bundle**: after changing anything the sandbox runtime imports, run `npm run build` in `polyfill/` (a test fails if `src/sandbox/bundle.js` is stale); Mech builds the same bundle in, so rebuild Mech after it changes
- **Mech**: `cd mech && cargo test` (the conformance suite, V8 realms, hostile realms, and the binary end to end); `cargo build --release` for the `mech` binary. Crates must be at least two weeks old: pin newer ones with `cargo update -p <crate> --precise <version>`
- **Web platform tests**: `wpt/run.sh` runs WPT in Mech's realms (`wpt/run.sh chromium` and so on for the polyfill), and fails on any change from `wpt/expectations/`; `--update` accepts the new results. After changing what realms provide, run it and commit the expectations. See `wpt/README.md`
- **CI**: GitHub Actions runs the tests above, clippy, and the spec and website builds on every push to `main` and every pull request (`.github/workflows/ci.yml`, and `wpt.yml` for the web platform tests in Mech; the browsers' results depend on the machine's speed, so run those locally). Rust and Bikeshed versions are pinned there, and actions are pinned to commits

## Spec
- **Keep the spec in sync**: any change to behaviour or interfaces (polyfill, Mech, the format) updates `spec/index.bs` in the same piece of work, and rebuilds `spec/index.html` with `make` in `spec/` (it must build without warnings). Shortfalls go in `spec/errata.md`; differences between browser engines go in `polyfill/README.md`
- **Realm protocol**: `spec/realm-protocol.md` defines the messages between a user agent and its script realms, shared by the polyfill and Mech; the realm side is always the sandbox bundle, evaluated by each host and started with `connect(port, { importModule })`

## Version Control
- **Use jj, not git**: The repo is a colocated Jujutsu repo (`.jj/` next to `.git/`). Use `jj` for all changes; `git` is fine for read-only commands (`git log`, `git diff`, `git blame`), but never `git commit`, `git checkout`, `git rebase`, `git stash` or `git reset`, which fight jj's view of the working copy
- **Detached HEAD is normal**: In a colocated repo git always reports a detached HEAD; don't "fix" it
- **Working copy is a commit**: `@` is always a commit and edits are snapshotted into it automatically, so there is no staging area or `git add`
- **Start work**: `jj git fetch`, then `jj new main@origin` (or `jj new trunk()`) for a fresh change
- **Describe as you go**: `jj describe -m 'Message'` names the current change; `jj commit -m 'Message'` describes it and starts a new empty change on top
- **Small, stacked changes**: Prefer several focused changes over one large one. Edit an earlier change with `jj edit <rev>` or fold fixes in with `jj squash --into <rev>`; descendants rebase automatically
- **Non-interactive only**: Always pass `-m` to `jj describe`, `jj commit`, `jj squash` and `jj split` (with file paths), so no editor opens. Avoid `jj split` without paths, `jj resolve` and `-i` flags
- **Updating from main**: `jj git fetch && jj rebase -d main@origin`. Conflicts are recorded in the commits instead of stopping the rebase; check `jj log` for conflicted changes and fix them with `jj new <rev>`, edit, `jj squash`
- **Who pushes where**: Project owners (currently only Daniel Feichtinger) may push straight to `main`; everyone else opens a pull request. Pushing to `main` deploys the website (Cloudflare Pages builds `www/`, with the spec and explorer), but not the example server or packages, which are released by hand. Only push when asked
- **Pushing to main** (owners): `jj git fetch`, rebase if `main@origin` moved, then `jj bookmark set main -r @-` and `jj git push --bookmark main`
- **Pushing for review** (everyone else): Name a bookmark (jj's branch) and push it: `jj bookmark create <name> -r @-` then `jj git push --bookmark <name>` (or `jj git push --change @-` for an auto-named bookmark). Open the PR with `gh pr create --head <name>`. After more edits, `jj bookmark set <name> -r @-` and push again
- **Mistakes are recoverable**: `jj undo` reverts the last operation; `jj op log` lists every operation for `jj op restore`
- **Inspecting**: `jj st`, `jj log`, `jj diff`, `jj show <rev>`; `jj log -r 'trunk()..@'` shows your unmerged stack

## Architecture
- **polyfill/**: `@hypermap/polyfill`, the browser user agent, shaped as a web platform API (`navigator.hypermap`, `HypermapFrame`, `Hypermap`, nodes, observers). Scripts run in opaque-origin sandboxed iframes, one realm per script URL, on replicas synced with the user agent's tree. Design: issue #36
- **mech/**: Mech, the native user agent: one `mech` binary (client and daemon). `mech_core` is the user agent with no JavaScript engine (tree, resources, frames, the user agent's side of realms, behind a realm host trait); `mech_realm_v8` runs realms as V8 isolates via `deno_core`, `deno_web`, `deno_fetch`, `deno_crypto` and `deno_websocket`, with the WinterTC Minimum Common Web API; `cli` is the binary. Design: issues #30 and #43
- **example_server/**: Example HyperMap services: Hono on Cloudflare Workers, with a Durable Object per todo list
- **explorer/**: Simple HTML explorer UI
- **wpt/**: Runs web-platform-tests inside script realms, for every realm host, with per-host expectations (issue #42)
- **conformance/**: Language-neutral JSON test cases (pointers, parsing, sync operations, activation requests, script lifecycles) that the polyfill and Mech both run; change the cases first when changing that behaviour

## Code Style
- **JS**: ES modules (`type: module`), no build step (except the generated sandbox bundle), classes extend EventTarget
- **Example server**: plain JS modules, Hono for routing, Durable Objects for state
- **Naming**: camelCase for variables/functions, PascalCase for classes
- **Formatting**: Tabs for indentation in JS/TS
- **Error handling**: Try/catch with console.log for errors in async code; the polyfill throws the errors a platform API would (`TypeError`, `DOMException` names like `NotFoundError`)
- **Runtime dependencies**: the polyfill has none; think hard before adding one (dev dependencies are fine)
- **Exports**: Named exports preferred (`export const`, `export class`)
- **Strings**: Single quotes preferred (easier to embed JSON in code)
- **Private fields**: Use `#` for true privacy (ES2022), not `_` convention
- **Method naming**: Keep method names simple and idiomatic; validation is implied (e.g., `reparent()` instead of `_checkCycleAndReparent()`)
- **Setters**: Use idiomatic property setters instead of `_setX()` methods where appropriate
- **Internal methods**: Use `_attachChild()` / `_detachChild()` pattern for collection parent-child management
- **DRY refactoring**: Extract repeated validation/mutation patterns into shared methods
