# Realm protocol

How a user agent talks to its script realms. The spec defines what scripts
see ([Scripts](index.bs)); this document defines the wire between the two
sides, which every implementation shares:

- the browser user agent (`polyfill/`), whose realms are sandboxed iframes;
- Mech, whose realms are V8 isolates now and JavaScriptCore contexts on Apple
  platforms later (#43);
- test hosts, such as the WPT adapter (#42).

The realm side is always the same JavaScript, the sandbox bundle
(`polyfill/src/sandbox/bundle.js`). Hosts differ only in how they create a
realm and carry messages. A change to this protocol updates this document and
both user agents in the same piece of work.

## Realms and hosts

A realm runs one script URL, with an instance of the script for every node
that declares it. A host creates a realm with:

- **an opaque origin:** no cookies, storage or credentials of the client's;
- **a network allowlist:** the origins of the resource and of the script.
  Requests elsewhere fail as network errors (a `TypeError` from `fetch()`).
  Requests carry no credentials, `Origin: null` and no `Referer`. The
  allowlist covers module imports too once the realm is locked (see below);
- **the script's URL as its base URL,** so relative URLs resolve as in a
  worker;
- **no `location`, history or navigation,** and nothing that reveals the
  client's URL or state. A browser realm is a document and still has a
  `location`, but it's the sandbox's own `data:` URL (see
  [errata](errata.md));
- **a port:** an object with `postMessage(message)` and an `onmessage`
  property, which is called with `{ data: message }`. It's the realm's only
  channel to the user agent.

The host then evaluates the bundle, `realmSource`, which is the source of one
expression that evaluates to a frozen `{ connect }`. It calls
`connect(port, { importModule, lock })` once. `connect` installs the Hypermap
interface as globals and serves the user agent on `port`.

- `importModule(url)` returns a promise for the module namespace of the module
  at `url`, as `import(url)` does. It must accept `data:` URLs, and fetch and
  link a whole module graph before evaluating any of it.
- `lock()` keeps the realm to its network allowlist from then on, for module
  imports as well. It returns once that's in force. The bundle calls it when
  the script's static imports have been fetched and before any of the
  script's code runs, by importing the script after a module that calls it.
  A test host that runs only scripts it trusts can leave it out.

The browser's bootstrap, in `polyfill/src/sandbox/frame.js`, waits for a
`hypermap:connect` message from its parent carrying a `MessagePort`, and passes
`(url) => import(url)` as `importModule`. Its `lock` adds a second Content
Security Policy to the realm's document, and removes what no policy covers.
The realm's frame is inside another, which it can't reach, whose own policy
stops the realm from navigating.

## Messages

Messages are JSON values: objects with a `type`. Hosts may carry them as JSON
text, so nothing in them may depend on structured clone. `undefined` members
are the same as absent ones. The port is FIFO in both directions, and replica
sync depends on that.

Instance `id`s are chosen by the user agent, unique within a realm. Paths
in events are arrays of tokens: strings for map keys, integers for list
indices. Paths in actions are JSON Pointers, relative to the instance's node.

Errors are `{ name, message }`. The realm turns `TypeError`, `RangeError` and
`SyntaxError` back into those classes, and any other name into a
`DOMException` with that name.

### From the user agent

| `type` | Members | Meaning |
|---|---|---|
| `load` | `url` | Import the script. Sent once, first. |
| `start` | `id`, `snapshot`, `unready`, `url` | Start an instance on a replica made from `snapshot`. `unready` lists the paths of the nodes in it that aren't ready (see "Readiness" below). `url` is the resource's URL, which becomes its `Hypermap`'s `url`. |
| `sync` | `id`, `items` | Replica sync items for an instance (see below). |
| `event` | `id`, `eventId`, `path`, `kind`, `value` | A client event at `path` in the instance's replica. `kind` is `use`, `beforeinput` or `input`; `value` is the input's value, or null. |
| `act-result` | `actId`, `ok`, `value` or `error` | The outcome of an `act`. |
| `stop` | `id` | Stop an instance: its replica is closed and its `signal` aborts. |

The user agent sends `start` when the script has loaded and nothing on the
node's ancestors holds it up (see "Start Order" in the spec). The cases in
`conformance/lifecycle.json` pin this down. An instance that stops before
then is never mentioned to the realm.

### From the realm

| `type` | Members | Meaning |
|---|---|---|
| `loaded` | `error`? | The script was imported and exports a `start` function, or it failed. |
| `started` | `id` | `start()` has returned or thrown. The realm sends any `ops` for changes it made first, so that the scripts below, which wait for this, start with them. Errors it throws or rejects with are reported separately. |
| `settled` | `id` | What `start()` returned has settled: at once, unless it's a promise. The realm sends any `ops` for changes made by then first. |
| `ops` | `id`, `ops` | Operations from the instance's replica, in order. |
| `act` | `id`, `actId`, `action`, `path`, `value` or `data` | The script called `input()` (`action: 'input'`, with `value`) or `use()` (`action: 'use'`, with `data`). |
| `event-result` | `eventId`, `canceled` | Whether the script canceled the event. |
| `error` | `id`, `error` | An uncaught error from an instance. |
| `stopped` | `id` | The instance's abort handlers have run. |
| `warning` | `message` | A note for the person using the user agent, about something that works in this host but not in a browser, such as a script without `Access-Control-Allow-Origin: *`. Sent by the realm host itself, not the sandbox bundle (Mech sends it; the polyfill never does). Only shown, never acted on. |

### Provided APIs

`navigator.locks`, `BroadcastChannel` and `storage` (see the spec's Script
Isolation) use messages of their own. The user agent keeps their state,
shared by every realm with the same scope: the pair of its resource's origin
and its script's (or the script's whole URL, if its origin is opaque). The
cases in `conformance/scope.json` pin this down. Ids are chosen by the realm,
unique within it. When a realm goes away, or the resource it runs for does,
its locks are released, its queued requests dropped and its channels closed.
Storage is kept beyond that, by scope.

| From | `type` | Members | Meaning |
|---|---|---|---|
| realm | `lock-request` | `lockId`, `name`, `mode`, `ifAvailable`, `steal` | Request a lock; `mode` is `exclusive` or `shared`. |
| realm | `lock-release` | `lockId` | Release a held lock, or drop a queued request. |
| realm | `lock-abort` | `lockId` | Drop a request that's still queued. |
| realm | `lock-query` | `queryId` | Ask for the scope's held and pending locks. |
| agent | `lock-granted` | `lockId` | The lock is held. |
| agent | `lock-unavailable` | `lockId` | An `ifAvailable` request couldn't be granted at once, or the realm has too many. |
| agent | `lock-stolen` | `lockId` | Another request stole the lock. |
| agent | `lock-snapshot` | `queryId`, `held`, `pending` | Each a list of `{ name, mode, clientId }`. |
| realm | `channel-open` | `channelId`, `name` | Open a channel. |
| realm | `channel-post` | `channelId`, `data` | Post `data` to the other channels with the name. |
| realm | `channel-close` | `channelId` | Close a channel. |
| agent | `channel-message` | `channelId`, `data` | A message for an open channel. |
| realm | `storage` | `requestId`, `method`, `area`, `key`?, `value`? | A storage request: `method` is `get`, `set`, `delete` (with `key`, and `value` for `set`), `clear`, `keys` or `entries`. |
| agent | `storage-result` | `requestId`, `value`? or `error` | The answer: the value for `get` (absent if there's none), the list of keys or of `[key, value]` pairs in key order, or nothing for a write. |

A request is granted when no request for the name is queued ahead of it and
no held lock conflicts (an exclusive lock conflicts with any other); queued
requests are granted in order as locks are released. A stealing request takes
the lock at once, and every holder gets `lock-stolen`. The user agent caps how
many locks and channels a realm can have.

The user agent answers every `storage` request with a valid `requestId`, in
the order they arrive for the scope, with an error if it's malformed: a
`DataError` for a key or area that isn't a string or a `set` without a
value, `NotSupportedError` for an unknown method, and `QuotaExceededError`
for a write over the scope's quota, which stores nothing. The cases in
`conformance/storage.json` pin this down.

A realm flushes its pending operations before each `act`, so the user agent
applies the script's earlier writes first. The user agent flushes its pending
sync items before each `event` and `act-result`, for the same reason.

## Node encoding

A snapshot, and a node in an operation, is `[kind, attributes, contents]`:

- `kind` is 0 for a map, 1 for a list and 2 for a value;
- `attributes` is the node's attributes object, or null if it has none. It can
  hold attributes of lists and values, which JSON resources can't;
- `contents` is a map's `[key, node]` pairs in order, a list's nodes, or a
  value's JSON primitive.

## Replica sync

The user agent's tree is the authority. Each instance has a replica of its
subtree, which the script reads and writes synchronously. Both sides describe
changes as operations, with paths taken at the moment of the change:

| `t` | Members | Change |
|---|---|---|
| `value` | `p`, `v` | Set the value at `p`. |
| `attr` | `p`, `name`, `v` or `remove: true` | Set or remove an attribute. |
| `set` | `p`, `k`, `n` | Set map key `k` to node `n`. |
| `delete` | `p`, `k` | Delete map key `k`. |
| `insert` | `p`, `i`, `n` | Insert node `n` at list index `i`. |
| `replace` | `p`, `i`, `n` | Replace the list item at `i`. |
| `remove` | `p`, `i` | Remove the list item at `i`. |
| `move` | `from: { p, k }`, `to: { p, k }`, `mode` | Move a node, keeping its identity; `mode` is `set`, `insert` or `replace`, and `to.p` is taken after the removal. |

The realm sends its operations in `ops`. The user agent applies each one and
answers it, in order, with a sync item: `{ t: 'ack' }` if it applied, or
`{ t: 'nack' }` if it didn't (the path no longer resolves, the type doesn't
match, the attribute can't be set, and so on). It sends its own changes as
`{ t: 'op', op, unready }`.

A replica applies its script's operations at once and keeps them pending until
they're answered. When an `op` arrives, it undoes its pending operations,
applies the remote one, and redoes them. Pending operations that no longer
apply are dropped, and will be nacked. Since the port is FIFO, both sides then
apply the same operations in the same order. List indices aren't transformed
yet, so a concurrent insert can land in a different place than intended (#39).

## Readiness

The user agent decides when nodes are ready (see "Readiness" in the spec), and
its realms follow. A node is ready in a replica unless:

- its path is in the `unready` of the `start` message the replica came from;
- it came with an `op` item, and its path from the added node is in the item's
  `unready`, which the user agent leaves out if there are none; or
- its own script added it, other than by moving it, and it or a node below it
  has a `scripts` attribute that isn't empty. The user agent marks the nodes
  it adds for the realm in the same way, so they agree.

It stays that way until the user agent sends `{ t: 'ready', p }` for its path,
as a sync item, in order with the changes around it. The realm then makes the
node ready and fires `ready` at it. A `move` operation never changes whether
a node is ready.

The user agent sends `ready` to every running instance whose subtree holds
the node, its own node included, and for a node before its parent. If none of
the scripts a script adds can run, because they were refused or aren't valid
URLs, it sends `ready` at once.

## Trust

Everything from a realm is untrusted: a script can patch its realm's port and
send anything. A user agent:

- ignores anything that isn't an object with a known `type`;
- accepts `ops`, `act`, `started` and `settled` only for its instances in that
  realm, once it has started them, and `event-result` only for events it sent
  to that realm;
- validates every operation, node encoding, path and value, and applies an
  operation only within the instance's subtree;
- resolves action paths only within the instance's subtree;
- starts a script that an instance's operations add only if its origin is the
  resource's or the instance's script's (see "Scripts Adding Scripts" in the
  spec, and `conformance/lifecycle.json`);
- gives a script's `use` of a control with an `href` only with use
  activation (see the spec), rejecting it with `NotAllowedError` otherwise;
- presents a capability only when the control's `href` and `method` are those
  it was issued with;
- accepts lock and channel messages only for the realm's own ids, and keeps
  each realm to its own scope, for storage too;
- never sends capabilities, keys or the client's state into a realm.

A user agent also waits a bounded time (5 seconds) for an `event-result`,
treating silence as not canceled, and a bounded time for `stopped` before
destroying the realm.
