# Spec Errata

Where the browser user agent (`polyfill/`, `@hypermap/polyfill`) falls short
of the spec (`index.bs`), or where the spec itself still has gaps (marked as
issues in the spec). The spec and the polyfill are kept in sync: changes to
either update the other.

## Implementation gaps

- **Provided APIs:** scripts don't yet get the user agent's storage, locks or
  broadcast channel (#37). They have the APIs of an opaque sandbox.
- **Sandbox URL:** sandboxes are always `data:` URLs; the option to load them from
  a separate site for process isolation outside Chrome isn't implemented (#38).
- **`location` in realms:** a browser realm is a document, so it still has a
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
