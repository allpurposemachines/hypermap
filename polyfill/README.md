# @hypermap/polyfill

The [HyperMap](https://www.hypermap.dev) user agent for web pages, shaped as
the interface browsers could one day provide natively. Include it in a page,
from npm or a CDN, and open any HyperMap service:

```js
import '@hypermap/polyfill/global';

const frame = await navigator.hypermap.open('https://api.example.com/todos/');
const { hypermap } = frame;

hypermap.node('/todos/0/title').value;           // read the tree
await hypermap.use('/newTodo', { title: 'Milk' }); // fill in and activate a control
frame.url;                                        // where that led

new HypermapMutationObserver((records) => render(hypermap.toJSON()))
	.observe(hypermap.root, { children: true, values: true, subtree: true });
```

Without `/global`, the same interfaces are named exports of
`@hypermap/polyfill`, and nothing is installed.

The design is in [issue #36](https://github.com/allpurposemachines/hypermap/issues/36).
In short:

- **The page is the user agent.** It fetches JSON directly (no credentials, no
  referrer), holds the authoritative tree and any capabilities, and navigates.
  Services serve JSON with CORS and `Referrer-Policy` headers, and nothing else.
- **Two interfaces.** The *Hypermap interface* (`Hypermap`, the `document`
  equivalent, and `HypermapMap`, `HypermapList`, `HypermapValue`, events and
  `HypermapMutationObserver`) is shared by pages and scripts. The *user agent
  interface* (`navigator.hypermap`, `HypermapFrame`: navigation, history,
  capabilities) is for pages only.
- **Paths are JSON Pointers**, such as `/todos/0/title`.
- **`toJSON()` is the view** (what `JSON.stringify()` gives: data, with
  controls marked but not described); `toSource()` is the lossless form.
- **Scripts run in sandboxes.** A script is a module whose `start` export is
  called for each node that declares it:

  ```js
  export const start = (hypermap, { signal }) => {
  	// hypermap.root is the node that declared this script
  };
  ```

  Each script URL gets its own opaque-origin sandboxed iframe, and each
  instance works on a replica of its subtree, kept in sync with the page's
  tree. The sandbox lets a script send data only to the resource's origin and
  its own, however it tries (see `test/isolation.browser.test.js`).
- **Scripts start from the root down**, and a node is `ready`, with an event
  of the same name, once the scripts on it and below it have settled. The
  frame's `load` event fires when the root is ready, or after 10 seconds.

It has no runtime dependencies.

## Browser support

It needs **Chrome or Edge 110, Firefox 115, or Safari 16.4** or later (for
ES2022 class static blocks and ES2023 array methods). The tests run on every
change in Chromium, Firefox and WebKit (currently Chromium 159, Firefox 159
and WebKit 27.2, through Playwright), and the data model, without scripts,
also runs in Node.

The polyfill behaves the same in every engine, except where the browsers
themselves differ:

| | Chrome / Edge (desktop) | Firefox | Safari |
|---|---|---|---|
| **Script sandboxes in their own process** | Yes | No: sandboxes share the page's process | No: no site isolation yet |
| **`document.cookie` in a sandbox** | Throws `SecurityError` | Throws `SecurityError` | Returns `""` |
| **Prompt before a public page reaches local or private addresses** | Yes (142+) | Yes (153+) | No |
| **Connections with no request, from `<link rel="preconnect">` in a sandbox** | Not seen | Not seen | Made to any host |
| **WebRTC kept from sandboxes** | Yes | 148+ | 26+ |
| **Sandbox documents** | `about:srcdoc` | `data:` URLs | `data:` URLs |
| **`location.ancestorOrigins` in a sandbox** | The page's origin, and its ancestors' | The same | The same |
| **[Observables](https://github.com/WICG/observable): `when()` on nodes and other event targets** | Yes (135+) | No | No |

What the differences mean:

- **Process isolation.** In every engine, scripts are isolated from the page
  and from each other by opaque-origin sandboxes: they can't reach the page,
  its storage, or the keys and capabilities it holds. Only Chrome on desktop
  also puts sandboxes in a separate process, which protects the page's memory
  from side-channel attacks such as Spectre. In Chrome on Android, that
  depends on the device. Loading sandboxes from a separate site would extend
  this to Firefox, and is planned (see [#36](https://github.com/allpurposemachines/hypermap/issues/36)).
- **Cookies.** Sandboxes have none in any engine. WebKit just reports an empty
  string rather than throwing.
- **Connections.** No Content Security Policy covers a connection that makes
  no request, so in WebKit a script can still make the browser look up and
  connect to a host it names. That reveals the name, but sends nothing more.
- **WebRTC.** It isn't covered by a policy either, so it's removed from
  sandboxes. Keeping scripts from getting it back, through a frame of their
  own, takes Trusted Types. In earlier versions, a hostile script could use it
  to contact other servers.
- **Sandbox documents.** Sandboxes are `data:` URLs, which share nothing
  with the page. Chromium doesn't treat a `data:` document as a secure
  context, which would leave scripts without `crypto.subtle`, so there they're
  `srcdoc` documents instead. The polyfill checks this once, in a probe frame,
  rather than by browser name, and uses `srcdoc` only where it's a secure
  context with no referrer (Firefox gives `srcdoc` documents the page's URL
  as their referrer). Either way, scripts can't read the page's URL.
- **Ancestor origins.** In every engine, a script can learn the origin (never
  the path or query) of the page using the polyfill, from
  `location.ancestorOrigins`. The HTML spec hides it from frames with no
  referrer, but only Chromium does, and only for `data:` documents. It
  tells the service nothing new: the page's own requests to it carry the same
  origin in their `Origin` header.
- **Observables.** Nodes have `when()` where the browser's own event targets
  do, and it works the same way. It covers events only: changes to data come
  through `HypermapMutationObserver`. Check for it before using it, in pages
  and in scripts.
- **Local networks.** Where browsers ask before a public page talks to local
  or private addresses, a page using the polyfill to reach an intranet service
  triggers that prompt once. Scripts in sandboxes can't reach the local network
  in those browsers at all. Safari has no such protection, so private services
  shouldn't rely on network location for security. HyperMap services never do:
  see the spec's Security Considerations.

## Beyond the spec

A few things here are specific to the polyfill and not part of the platform
interface the [spec](https://www.hypermap.dev/spec/) defines:

- the named exports, and the `/global` entry point that installs them;
- `new HypermapUserAgent()`, for a user agent other than `navigator.hypermap`;
- the generated sandbox runtime (`src/sandbox/bundle.js`);
- where scripts' `storage` is kept: the embedding page's IndexedDB, in a
  database named `hypermap-script-storage`, shared by every user agent in
  the page, or in memory where there's no IndexedDB (Node).

## Development

```sh
npm install
npm test             # Node, Chromium, Firefox and WebKit
npm run test:node    # just Node, for a fast loop
npm run bench        # benchmarks
npm run build        # regenerate src/sandbox/bundle.js after changing the sandbox runtime or what it imports
```

The tests include property-based tests (fast-check) that check random
documents and mutation sequences against a reference model, and that script
replicas converge whatever order messages cross in; differential tests that
run random event listener setups through both this dispatch and the browser's
own; and scaling tests that fail when linear work turns quadratic. Set
`HYPERMAP_RUNS` to run the property-based tests harder.

## License

MIT — see [LICENSE](LICENSE).
