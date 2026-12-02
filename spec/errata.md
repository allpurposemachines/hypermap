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
- **`location` in realms (polyfill):** a browser realm is a document, so it still has a
  `location` (the sandbox's own `data:` URL) and `history`. They only reach
  the sandbox: assigning to them breaks that script's realm, but can't
  navigate the frame or the page.
- **Capabilities:** only string (default-profile) capabilities are presented,
  as `Authorization: Biscuit <token>`; no binding, signing or narrowing (#33).
- **Concurrent list edits:** replica sync converges but doesn't transform
  indices, so a script's concurrent insert can land at a different place than
  intended (#39).
- **Attributes of list items:** lists and values inside lists can be given
  attributes in the model, but no serialisation can carry them, so they're
  lost by `toSource()` (#40).
- **Navigation relation types:** no commands for following `next`, `prev`,
  `up`, `collection` or `item` yet, which the spec allows (#40).
- **Transient observers:** mutation observers don't follow nodes after they're
  removed from an observed subtree, as the DOM's do until the next delivery (#40).

## Mech

- **Connections from realms:** `fetch()`, `WebSocket` and `EventSource`
  reach only the resource's and the script's origins, but Mech doesn't apply
  CORS. A script can read responses that lack `Access-Control-Allow-Origin`,
  and requests are never preflighted, so a service that forgets CORS works in
  Mech but not in a browser. Also unlike a browser:
  - `redirect: "manual"` gives the redirect response itself rather than an
    opaque one;
  - scripts can set forbidden request headers, such as `Host` and `Sec-*`;
  - `Request` and `Headers` don't hide the forbidden headers.
- **Web platform tests:** what else Mech's realms fail of WPT, and why, is in
  `wpt/expectations/mech.json` (see `wpt/README.md`).
- **Resource hints:** `prefetch`, `preload` and `preconnect` are ignored,
  which the spec allows, since they're hints.
- **Deep nesting:** resources nested more than 128 levels deep fail to
  parse (`serde_json`'s recursion limit); the polyfill has no limit.
- **Numbers:** numbers are written as JavaScript writes them, except
  integers beyond 2⁵³ and numbers JavaScript would write with an exponent.
