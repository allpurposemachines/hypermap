---
title: Writing scripts
description: "Ship code with your HyperMap resources: script modules, scope, events, observers and isolation."
layout: layouts/docs.njk
---

# Writing scripts

A HyperMap service can ship code with its resources, as the Web does with
pages. Clients run it, sandboxed, whatever user agent they use. Scripts can
stream updates, compute values, validate input, or handle controls entirely on
the client.

## Declaring scripts

List script URLs in a node's `scripts` attribute:

```json
{
  "#": { "scripts": ["/js/portfolio-summary.js"] },
  "AAPL": {
    "#": { "href": "/stocks/AAPL", "scripts": ["/js/price-stream.js"] },
    "price": 187.42
  },
  "GOOG": {
    "#": { "href": "/stocks/GOOG", "scripts": ["/js/price-stream.js"] },
    "price": 141.80
  }
}
```

Each node that declares a script gets its own *instance* of it: here, one
price stream per stock, and a portfolio summary for the whole resource. Lists
and values can declare scripts too, through their parent's `children`
attribute:

```json
{
  "#": { "children": { "history": { "scripts": ["/js/sparkline.js"] } } },
  "history": [187.1, 187.9, 187.42]
}
```

## Script modules

A script is an ES module that exports a function named `start`, called once
for each instance:

```javascript
// /js/price-stream.js
export const start = (hypermap, { signal }) => {
  const socket = new WebSocket(new URL('stream', hypermap.url));
  socket.onmessage = (event) => {
    hypermap.root.at('price').value = JSON.parse(event.data).price;
  };
  signal.addEventListener('abort', () => socket.close());
};
```

- `hypermap.root` is the node that declared the script.
- `hypermap.url` is the resource's URL, to resolve relative URLs against.
- `signal` is aborted when the instance stops: when its node is removed, its
  `scripts` change, or the client navigates away. Clean up timers and
  connections with it.

The function can be `async`, and modules can import other modules, such as
packages from a CDN, as long as they don't need the HTML DOM.

### Scripts inside scripts

A script sees the nodes below its own, including those with scripts of their
own. Scripts load in parallel but start from the outside in, so an outer
script can prepare what's inside it first:

```javascript
export const start = async (hypermap) => {
  hypermap.root.at('chart').set('currency', 'EUR'); // chart's script starts with this
  const rates = await fetch(new URL('rates', hypermap.url)); // by now, it may have started
};
```

Inner scripts wait until every script above them has been called: until
`start` returns, or first awaits something. They don't wait for its promise.
A script that's slow to load holds up those inside it for up to 5 seconds.

In the other direction, a node is `ready` once the scripts on it and below it
have finished setting up: once the promises their `start` functions return
have settled, whether or not they succeeded. It gets a `ready` event then, so
an outer script can wait for what's inside it:

```javascript
const ready = (node) => node.ready || new Promise((resolve) => {
  node.addEventListener('ready', resolve, { once: true });
});

export const start = async (hypermap) => {
  const stocks = hypermap.root.at('stocks');
  await ready(stocks);
  hypermap.root.at('count').value = stocks.size;
};
```

So only await what others should wait for. If your script runs for as long as
its node does, such as one that streams prices, start its loop without
awaiting it:

```javascript
export const start = (hypermap, { signal }) => {
  stream(hypermap.root, signal).catch(console.error); // not awaited or returned
};
```

And don't await your own node's `ready`, which waits for you. The client's
`load` event fires when the whole resource is ready, or after 10 seconds.

When the tree changes, scripts follow: adding a node starts its scripts,
removing or replacing it stops them, and moving it leaves them running.

## The tree

Scripts use the same interface as pages using the
[polyfill](/docs/in-a-web-page/):

```javascript
const root = hypermap.root;

root.at('price').value;              // read
root.at('price').value = 188.03;     // change a value
root.set('status', 'filled');        // add or replace a child
root.delete('status');               // remove one
root.at('history').append(188.03);   // lists have append, insert, prepend
hypermap.node('/history/0');         // JSON Pointer paths, from your node
```

Your instance reads and writes its tree synchronously. Its changes reach the
client's tree, its observers and other scripts' instances moments later.

The interface is available as globals in every script: `HypermapMutationObserver`,
`HypermapMap`, `HypermapValue` and the rest.

## Events

Scripts respond to what the client does through events, which bubble up the
tree as DOM events do, to `hypermap` itself.

**`use`** fires at a control the client uses. Calling `preventDefault()`
stops the request, so a script can handle a control itself. A control with
`"control": true` and no `href` exists just for scripts:

```json
{
  "#": { "scripts": ["/js/refresh.js"] },
  "price": 187.42,
  "refresh": { "#": { "control": true } }
}
```

```javascript
// /js/refresh.js
export const start = (hypermap) => {
  hypermap.root.at('refresh').addEventListener('use', async () => {
    const response = await fetch(new URL('price', hypermap.url));
    hypermap.root.at('price').value = (await response.json()).price;
  });
};
```

**`beforeinput`** and **`input`** fire when the client changes a value,
before and after the change. Their `value` is the new value, and cancelling
`beforeinput` rejects it:

```javascript
hypermap.root.at('quantity').addEventListener('beforeinput', (event) => {
  if (!Number.isInteger(event.value) || event.value < 1) {
    event.preventDefault();
  }
});
```

Scripts can act too, with `hypermap.input()` and `hypermap.use()`, but only
the client decides to go somewhere. A script's `use()` of a control with an
`href` works only while it's handling the client's use of a control in its
subtree, once, and for a few seconds; otherwise it rejects with
`NotAllowedError`. So a script can send a form to a different control:

```javascript
hypermap.root.at('search').addEventListener('use', (event) => {
  if (hypermap.node('/search/advanced').value) {
    event.preventDefault();
    hypermap.use('/advancedSearch');
  }
});
```

Changes made by scripts don't fire events. To see every change, whoever made
it, use a `HypermapMutationObserver`, as pages do:

```javascript
new HypermapMutationObserver(() => {
  const prices = [...hypermap.root.at('history').values()].map((n) => n.value);
  hypermap.root.at('high').value = Math.max(...prices);
}).observe(hypermap.root.at('history'), { children: true, values: true });
```

## Scope and isolation

An instance can only see and change the node that declared it, and
everything below. That keeps scripts safe, but it also makes a node and its
script a self-contained component that works wherever the node appears.

Scripts run in a sandbox:

- Each script URL runs in its own realm, with an opaque origin: no cookies,
  storage or other state of the client's. Instances of the same script share
  a realm, and so the module's state.
- Network requests carry no credentials, `Origin: null` and no `Referer`, and
  can only go to the resource's origin and the script's own. Serve scripts and
  anything they fetch with `Access-Control-Allow-Origin: *`.
- Static imports can come from anywhere. A dynamic `import()` is limited like
  any other request, so import what you need from a CDN at the top of the
  module.
- A script can add nodes that declare other scripts, from the resource's
  origin or its own. Scripts from anywhere else have to be declared by the
  resource itself; adding one reports a `NotAllowedError` to the client, and
  it doesn't run.
- `storage`, `navigator.locks` and `BroadcastChannel` are shared by scripts
  from the same origin, on resources from the same origin. A script you load
  from elsewhere can't see what your own scripts store.
- Capabilities never reach scripts, and changing a control's `href` or
  `method` means its capability isn't sent.
- There's no `location`: `import.meta.url` is the script's own URL, and
  `hypermap.url` is the resource's.
- Each instance works on its own copy of its subtree, which it reads and
  writes synchronously. The user agent keeps the copies in sync.

So you can use a script from another origin without it reaching the rest of
your service. It can still send the data under its node to its own origin, so
declare it on the smallest node that works.

The [spec](/spec/#scripts) has the full model.
