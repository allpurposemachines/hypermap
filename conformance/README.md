# Conformance

Language-neutral test cases that every HyperMap user agent runs: the browser
polyfill (`polyfill/test/conformance.test.js`) and Mech. They pin down the
parts of the spec that have one right answer, so the JavaScript and Rust
implementations can't drift apart. Behaviour that needs a network or a real
realm is tested in each implementation instead.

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
| `lifecycle.json` | Which scripts a user agent loads, starts and stops, in what order, and when nodes become ready, as a resource opens and its tree changes (see below). |
| `follow.json` | Following a navigation relation type `rel` in a parsed resource: the path of the `control` a user agent uses, or null. |
| `activation.json` | The request for activating `control` in a parsed resource, after `edits` (attribute changes) and `inputs` (value changes): `method`, `url`, `headers` and `body`, or null. |

## Script lifecycles

`lifecycle.json` drives a user agent through the messages of the realm
protocol, with realms that the runner speaks for (`polyfill/test/lifecycle.test.js`,
`mech/core/tests/lifecycle.rs`). Each case has a resource's `source`, and
`steps`. A step does one thing (`do`):

| `do` | What the runner does |
|---|---|
| `["open"]` | Opens the resource and starts its scripts. |
| `["load", script]` | The script's realm says it loaded. |
| `["fail", script]` | The script's realm says it couldn't load. |
| `["called", instance]` | The realm says the instance's `start()` has been called. |
| `["settled", instance]` | The realm says what the instance's `start()` returned has settled. |
| `["ops", instance, ops]` | The realm sends operations from the instance's replica. |
| `["client", op]` | The client makes a change, written as an operation with paths from the root. |
| `["wait", ms]` | Time passes, on a clock that otherwise stands still. |

The rest of the step is everything that happens as a result, with anything
left out expected not to happen:

| Member | What it lists |
|---|---|
| `loading` | Scripts whose realms were created and asked to load them. |
| `started` | Instances started: each `[instance, source]`, with the source of its snapshot, and in some cases a third item, the paths in it that aren't ready. |
| `stopped` | Instances stopped. |
| `errors` | The names of errors reported to the client. |
| `ready` | By instance, the paths of the nodes it's told are ready, in order. |
| `load` | `true` if the resource has now loaded. |
| `source` | The tree's source afterwards. Only checked where it's given. |
| `unready` | The pointers of every node in the tree that isn't ready afterwards, in tree order. Only checked where it's given. |
| `sync` | By instance, every other sync item it's sent. Only checked for the instances given. |

Scripts are named by URL. So are their instances, with a number after the
first: `https://service.example/s.js`, `https://service.example/s.js 2`.
Messages to different realms aren't ordered, so the lists shouldn't depend on
the order between them.

Error names are the ones the spec uses (`TypeError`, `SyntaxError`); an
implementation in another language maps its own errors onto them.

When you change behaviour these cases cover, change the cases first, and the
spec and both implementations in the same piece of work.
