# Mech

A native [HyperMap](https://www.hypermap.dev) user agent: one binary that's
both a command-line client and the daemon behind it. It fetches resources,
follows controls, fills in forms, holds capabilities, and runs resources'
scripts in V8 isolates, one per script URL, with the same sandbox bundle and
realm protocol as the browser's [`@hypermap/polyfill`](../polyfill/).

## Usage

    mech start
    mech open https://example.com/ --name main
    mech show main
    mech use main:nav/home
    mech show main
    mech stop

See `man mech` (or [doc/mech.1.scd](doc/mech.1.scd)) for every command.

## Layout

| Crate | What it is |
| --- | --- |
| [core](core/) (`mech_core`) | The user agent, with no JavaScript engine: the tree, resources and capabilities, frames and history, and the user agent's side of script realms, behind a realm host trait. It runs the shared [conformance](../conformance/) cases. |
| [realm_v8](realm_v8/) (`mech_realm_v8`) | Script realms as V8 isolates (`deno_core`, `deno_web`, `deno_fetch`, `deno_crypto` and `deno_websocket`), each on its own thread, with the WinterTC Minimum Common Web API, and `fetch()`, `WebSocket` and `EventSource` limited to the resource's and script's origins. Its results on web-platform-tests are in `../wpt/`. It builds in the polyfill's sandbox bundle (`polyfill/src/sandbox/bundle.js`). |
| [cli](cli/) (`mech`) | The `mech` binary: the client, and the daemon (`mech daemon`, which `mech start` runs) speaking [varlink](com.hypermap.mech.varlink) on a Unix socket. |

The realm protocol between the user agent and its realms is in
[spec/realm-protocol.md](../spec/realm-protocol.md). Other hosts, such as
JavaScriptCore on Apple platforms, implement the same trait (#43).

## Building and testing

    cargo build --release
    cargo test

The tests include the conformance suite, script realms with real V8
isolates, hostile realms, and the binary end to end against a local
service. To try it against the example services, run `npm run dev` in
[example_server](../example_server/) and open `http://localhost:8000/`.

## Man page

    make          # requires scdoc
    man doc/mech.1

## License

MIT — see [LICENSE](LICENSE).
