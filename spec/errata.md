# Spec Errata

Where the spec (`index.bs`) and the browser user agent (`polyfill/`,
`@hypermap/polyfill`) differ. Since issue #36, the polyfill is ahead: most
items are spec text to update, not implementation gaps.

## Spec text to update (decided in #36)

- **Delivery:** "Browser-Based User Agents" still requires HTML delivery and a
  server-side shim. Services now serve JSON with CORS, preflight answers and
  `Referrer-Policy`; the user agent is a library in the embedding page.
- **Interfaces:** the IDL describes `Hypermap extends MapNode` with
  `fromJSON()`, `start()`, `document`, `nodeFromPath()` and array paths. The
  polyfill has `Hypermap` (not a node, with a `root` of any type and a `url`),
  `HypermapMap`/`HypermapList`/`HypermapValue`, JSON Pointer paths,
  asynchronous `input()` and `use(path, data)`, `HypermapNode.from()`,
  `toJSON()` as the view and `toSource()` as the lossless form, iteration,
  `key`/`path`, and attribute methods. The user agent interface
  (`navigator.hypermap`, `HypermapFrame`) isn't in the spec at all.
- **Events:** `mutation` events on `window` are gone, replaced by
  `HypermapMutationObserver`. `beforeinput` is new; `use` and `input` events
  have their own classes and no `detail.target`.
- **Scripts:** a script is now a module whose default export is called for each
  node that declares it, with a scoped `Hypermap` and an `AbortSignal`, rather
  than a module with a `hypermap` global. Scripts may be declared on lists and
  values (through `children`), not only maps. They run in opaque-origin
  sandboxes, one realm per script URL, on replicas of their subtrees.
- **Security:** the Credential Model still says user agent requests should
  carry cookies, which #33 reverses. Capabilities aren't in the spec yet.
- **Control activation:** how GET form data becomes query parameters (nested
  values as JSON text, `null` as an empty string); error responses with a
  HyperMap body are shown with their status; 204/205 don't navigate; history
  traversal fetches again.

## Implementation gaps

- **Provided APIs:** scripts don't yet get the user agent's storage, locks or
  broadcast channel (#36). They have the APIs of an opaque sandbox.
- **Sandbox URL:** sandboxes always use `srcdoc`; the option to load them from
  a separate site for process isolation outside Chrome isn't implemented.
- **Capabilities:** only string (default-profile) capabilities are presented,
  as `Authorization: Biscuit <token>`; no binding, signing or narrowing (#33).
- **Concurrent list edits:** replica sync converges but doesn't transform
  indices, so a script's concurrent insert can land at a different place than
  intended.
- **Attributes of list items:** lists and values inside lists can be given
  attributes in the model, but no serialisation can carry them, so they're
  lost by `toSource()`.
- **Navigation relation types:** no commands for following `next`, `prev`,
  `up`, `collection` or `item` yet, which the spec allows.
- **Transient observers:** mutation observers don't follow nodes after they're
  removed from an observed subtree, as the DOM's do until the next delivery.
