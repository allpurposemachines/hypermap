# Web platform tests for script realms

This runs [web-platform-tests](https://web-platform-tests.org) (WPT) inside
HyperMap script realms, the same way in every realm host. It measures each
host against the web platform's own tests, by the buckets in issue #42. The
hosts are Mech's V8 realms and the polyfill's sandboxes in Chromium, Firefox
and WebKit.

```sh
wpt/run.sh                     # Mech: every test in tests.json
wpt/run.sh mech url/ fetch/api # only tests under these paths
wpt/run.sh chromium            # the polyfill, in Chromium (or firefox, webkit)
wpt/run.sh mech --update       # accept the results as the new expectations
```

The first run checks out WPT at the pinned commit in `fetch.sh` into
`checkout/`, which takes several minutes. It needs `uv`, which installs the
Python that WPT's server runs on. Mech's whole run takes one to four
minutes, depending on the machine.

## How it works

- **`tests.json`** lists the buckets and their WPT directories. P0 is the
  WinterTC Minimum Common Web API (ECMA-429) and the APIs HyperMap provides;
  P1 is what realms should get next. A runner takes every `.any.js` file
  under those directories that runs in workers, once per `variant`.
- **`serve.py`** runs WPT's own server (wptserve) as a HyperMap service: every
  response has `Access-Control-Allow-Origin: *`, as services must send. On
  top of that, `<test>.any.resource` is a resource with one script,
  `<test>.any.hypermap.js`, which is `adapter.js`.
- **`adapter.js`** runs in the realm. It fetches `testharness.js`, the test's
  META scripts and the test, evaluates them in the global scope as
  `importScripts()` would, and puts the results in the tree at `/result`.
  Because it's served from the test's own directory, relative URLs resolve
  as they would in a worker. Like WPT's worker wrappers, it defines `GLOBAL`,
  and it adds a `location` with the test's URL, which WPT's helpers read
  variants from; realms have no `location` of their own.
- **The runners** open each test's resource in a fresh page:
  - **Mech:** `mech/realm_v8/examples/wpt.rs`, one file per core, up to eight. It also lets
    realms reach WPT's WebSocket ports (`V8RealmHost::also_reaching`),
    since WPT serves WebSockets on origins of their own.
  - **Polyfill:** `run-polyfill.mjs`, through Playwright, from a page on
    another origin.

  Each writes `results/<host>.json` (gitignored) and compares the results with
  `expectations/<host>.json`.
- **Expectations** list only what doesn't pass. A file maps to `false` if it
  doesn't run at all, or to the names of its failing tests; a passing file
  isn't listed. A run fails on any difference, including new passes, so the
  expectations only move forward: rerun with `--update` and commit them.
- **Skipped tests** are under `skip` in `tests.json`, each with its reason.
  It's only for tests whose results vary from run to run, not for failures.

## Reading failures

Some failures are HyperMap's design, not a host's gap:

- **No `location`, `Worker` or `XMLHttpRequest`:** realms don't have them.
- **Other origins:** connections reach only the resource's and the script's
  origins. WPT's cross-origin tests use other ports and hosts, such as
  `www.localhost`, so they fail by design.
- **No referrer and `Origin: null`:** requests come from an opaque origin.

Some come from the environment:

- **`wss:` and `https:`:** WPT's certificates aren't trusted here.
- **HTTP/2:** WPT's HTTP/2 server isn't started.
- **IDL tests:** `idlharness.js` doesn't recognise a realm's global object.

In the polyfill, a realm is a sandboxed document, which changes a few
things:

- **Variants don't split:** the document has its own `location`, which can't
  be replaced, so every variant of a file runs all its tests. Large WebCrypto
  files then hit the runner's 30-second limit.
- **WebSockets:** the sandbox's CSP admits only the resource's and the
  script's origins. WPT's WebSocket port is neither, so those tests time out.
  Mech's runner admits that port.
- **`location`:** tests that read it get the sandbox's own URL, as the errata
  say.

Everything else is a gap in the host, or upstream in Deno's crates for Mech.
Comparing `results/mech.json` with `results/polyfill-chromium.json` shows
where the two hosts differ.
