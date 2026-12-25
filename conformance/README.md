# Conformance

Language-neutral test cases that every HyperMap user agent runs: the browser
polyfill (`polyfill/test/conformance.test.js`) and Mech. They pin down the
parts of the spec that have one right answer, so the JavaScript and Rust
implementations can't drift apart. Behaviour that needs a network, a realm
or timing is tested in each implementation instead.

Each file is `{ "description", "cases": [...] }`. Key order in objects is
significant, and runners must keep it.

| File | What it covers |
|---|---|
| `pointer.json` | JSON Pointer paths: `pointer` gives `tokens`, or an `error` name. |
| `resolve.json` | Resolving a `pointer` against a tree built from the file's `source`: the source of the node `found`, or null. |
| `parse.json` | Parsing a resource's `text` fetched from `url`: its `source`, `view`, node `encoding` (the realm protocol's snapshot) and `capabilities` by path, or an `error` name. |
| `operations.json` | Applying one replica sync `op` to a tree built from `source`: the `result` source, or `error: true`, which leaves the tree unchanged. |
| `globals.json` | What a script realm's global object must have (the WinterTC Minimum Common Web API, the Hypermap interface and the provided APIs) and must not. |
| `storage.json` | Storage requests from realms of a `scope` and what the user agent answers each, under a small `quota`. |
| `scope.json` | Which scripts share storage, locks and channels, by the `resource` and `script` URLs of each realm. |
| `follow.json` | Following a navigation relation type `rel` in a parsed resource: the path of the `control` a user agent uses, or null. |
| `activation.json` | The request for activating `control` in a parsed resource, after `edits` (attribute changes) and `inputs` (value changes): `method`, `url`, `headers` and `body`, or null. |

Error names are the ones the spec uses (`TypeError`, `SyntaxError`); an
implementation in another language maps its own errors onto them.

When you change behaviour these cases cover, change the cases first, and the
spec and both implementations in the same piece of work.
