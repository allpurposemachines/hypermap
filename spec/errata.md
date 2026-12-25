# Spec Errata

Where the user agents, the browser's (`polyfill/`, `@hypermap/polyfill`) and
Mech (`mech/`), fall short of the spec (`index.bs`), or where the spec itself
still has gaps (marked as issues in the spec). The spec and both user agents
are kept in sync: changes to any of them update the others. Unless an entry
says otherwise, it applies to both.

## Implementation gaps

- **Storage across tabs (polyfill):** user agents in one page share their
  storage, but each page keeps a copy of what it has read from IndexedDB, so
  a page in another tab sees another's writes only once it's reloaded.
- **Sandbox URL (polyfill):** sandboxes are `data:` URLs (`srcdoc` in Chromium); the option to load them from
  a separate site for process isolation outside Chrome isn't implemented (#38).
- **The page's origin (polyfill):** a script can't learn the embedding page's
  URL, but every engine reveals its origin through `location.ancestorOrigins`
  (see the polyfill's README). The page's requests to the service carry it
  anyway, in their `Origin` header.
- **Bare connections (polyfill):** no policy a page can set covers
  `<link rel="preconnect">` or `dns-prefetch`, so a script can make a browser
  look up or connect to a host of its choosing, and so put a little data in
  its name. No request is made. WebKit does this in the polyfill's realms;
  Chromium and Firefox haven't been seen to. Mech's realms have no such API.
- **Isolation in older browsers (polyfill):** a realm's WebRTC interfaces are
  removed, but where a browser has no Trusted Types, a script can get them
  back from a frame of its own, and contact any server with them.
- **Post-quantum WebCrypto (polyfill):** realms have the browser's own
  `crypto.subtle`. Chromium has ML-KEM and ML-DSA (WPT passes them in the
  polyfill's realms); Firefox and WebKit haven't been checked yet, and where
  a browser lacks them, so do its realms. The hybrid ML-KEM-768 with X25519
  or P-256 isn't in Chromium or Mech (`deno_crypto`) yet; the spec doesn't
  require it.
- **Local network access (polyfill):** the polyfill relies on the browser to
  keep realms from reaching more private networks than their resource's.
  Chromium does, with Local Network Access; where a browser doesn't, a
  script from a public resource can reach the client's private network,
  though without credentials and only at the resource's and script's
  origins.
- **`location` in realms (polyfill):** a browser realm is a document, so it still has a
  `location` (the sandbox's own `data:` URL) and `history`. They only reach
  the sandbox: assigning to them breaks that script's realm, but can't
  navigate the frame or the page.
- **Capabilities:** default-profile and `bearer` capabilities are presented,
  but there's no binding, signing or narrowing yet (#33).
- **Concurrent list edits:** replica sync converges but doesn't transform
  indices, so a script's concurrent insert can land at a different place than
  intended (#39).

## Mech

- **Connections from realms:** unlike a browser's:
  - `redirect: "manual"` gives the redirect response itself rather than an
    opaque one;
  - scripts can set forbidden request headers, such as `Host` and `Sec-*`;
  - `Request` and `Headers` don't hide the forbidden headers.
- **Allowing local network access:** the realm host can let realms reach
  more private networks (`V8RealmHost::reaching_local_networks`), but the
  `mech` command has no way for the user to allow it yet, per origin or at
  all.
- **Capabilities:** as in the polyfill, default-profile and `bearer`
  capabilities are presented, with no binding, signing or narrowing (#33).
- **Classical key exchange:** Mech offers X25519MLKEM768 first, but doesn't
  yet warn when a server negotiates only a classical key exchange (reqwest
  doesn't expose the negotiated group).
- **Web platform tests:** what else Mech's realms fail of WPT, and why, is in
  `wpt/expectations/mech.json` (see `wpt/README.md`).
- **Resource hints:** `prefetch`, `preload` and `preconnect` are ignored,
  which the spec allows, since they're hints.
- **Deep nesting:** resources nested more than 128 levels deep fail to
  parse (`serde_json`'s recursion limit); the polyfill has no limit.
- **Numbers:** numbers are written as JavaScript writes them, except
  integers beyond 2⁵³ and numbers JavaScript would write with an exponent.
