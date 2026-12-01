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
- **Scripts run in sandboxes.** A script is a module whose default export is
  called for each node that declares it:

  ```js
  export default (hypermap, { signal }) => {
  	// hypermap.root is the node that declared this script
  };
  ```

  Each script URL gets its own opaque-origin sandboxed iframe, and each
  instance works on a replica of its subtree, kept in sync with the page's
  tree.

It has no runtime dependencies.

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
