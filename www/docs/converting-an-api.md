---
title: Converting an API
description: A tutorial on progressively enhancing an existing REST service into HyperMap, step by step.
layout: layouts/docs.njk
---

# Converting an API to HyperMap

HyperMap is designed to make it straightforward to take your existing APIs and progressively enhance them.
This tutorial walks through converting a simple RESTful todo service with a couple of resources:

- `/todos/` — GET, POST
- `/todos/:id` — GET, PATCH, DELETE

## Content Type

First, let's look at the current API:

```sh
% curl localhost:8000/
[]

% curl -X POST localhost:8000/ -d '{"title": "Learn HyperMap"}' | jq
[
  {
    "title": "Learn HyperMap",
    "completed":false,
    "id":"5J0rwwsyh"
  }
]

% curl -I localhost:8000/
HTTP/1.1 200 OK
content-type: application/json;
...
```

To turn this into a HyperMap service we need to make a few changes.

First, change the content type from `application/json` to `application/vnd.hypermap+json`:

```sh
% curl -I localhost:8000/
HTTP/1.1 200 OK
content-type: application/vnd.hypermap+json;
...
```

Second, all HyperMap responses must have a JSON object at their top level.
The todos resource currently returns a bare array, so we'll wrap it:

```sh
% curl localhost:8000/
{
  "todos": [
    {
      "title": "Learn HyperMap",
      "completed": false,
      "id": "5J0rwwsyh"
    }
  ]
}
```

That's all you need for a compliant HyperMap service — update the content type and ensure the top level is an object.

### Browser Access

Browser-based user agents, such as pages using [`@hypermap/polyfill`](https://npmx.dev/package/@hypermap/polyfill) or the [explorer](/explorer/), fetch your resources directly from other origins.
There's nothing to serve to them beyond the JSON, but your responses need a few headers:

- `Access-Control-Allow-Origin: *` on resources **and on script files**, so pages on any origin can read them.
  HyperMap has no ambient authority (no cookies, no trust in network location), so this exposes nothing a direct request couldn't get.
- Answers to CORS preflight (`OPTIONS`) requests, which browsers send before activating a control with a JSON body or a capability:
  `Access-Control-Allow-Methods` and `Access-Control-Allow-Headers`, naming `Authorization` explicitly, since `*` doesn't cover it.
- `Referrer-Policy: no-referrer`: HyperMap user agents never send the `Referer` header.

With [Hono](https://hono.dev), that's one middleware:

```javascript
app.use(async (c, next) => {
  if (c.req.method === 'OPTIONS') {
    c.res = new Response(null, { status: 204 });
  } else {
    await next();
  }
  c.res = new Response(c.res.body, c.res);
  c.res.headers.set('Access-Control-Allow-Origin', '*');
  c.res.headers.set('Access-Control-Allow-Methods', '*');
  c.res.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, *');
  c.res.headers.set('Referrer-Policy', 'no-referrer');
});
```

If you also serve HTML for people at the same URLs, choose by the `Accept` header and send `Vary: Accept`, so caches never serve one in place of the other.

## Mech

There are two common ways to consume a REST API: manually hit HTTP endpoints and parse responses, or use a service-specific SDK.
HyperMap introduces a third option: a universal client, or *user agent*, that works with any HyperMap service.
**Mech** is the native one, a single binary that's both a CLI and the daemon behind it, and we'll use it here.
In web pages, [`@hypermap/polyfill`](https://npmx.dev/package/@hypermap/polyfill) does the same job: see [Using HyperMap in a web page](/docs/in-a-web-page/).

Start the daemon, then open your service:

```sh
% mech start
% mech open http://localhost:8000/ --name todos
% mech show todos
todos/
  [0]/
    title: Learn HyperMap
    completed: false
    id: 5J0rwwsyh
```

`mech show` renders HyperMap content as an indented tree. Each line tells you what kind of node you're looking at:

- `key: value` — a leaf node with a scalar value
- `key/` — a container with children (the `/` indicates nesting)
- `key@` — a control that can be triggered with `mech use`
- `key@/` — a control that also has children (e.g. a form with fields)

## Controls

The service currently has two resources: the todo list and individual todos.
Let's look at a single todo:

```sh
% curl localhost:8000/todos/5J0rwwsyh | jq
{
  "title": "Learn HyperMap",
  "completed": false,
  "id": "5J0rwwsyh",
  "createdAt": "2023-05-10T15:15:59.568Z",
  "updatedAt": "2023-05-10T15:15:59.568Z"
}
```

Right now there's no connection from the list view to individual todos.
To see the timestamps we'd need to parse the `id`, construct a new URL, and fetch it.
Instead, we can add a **control** — any JSON object whose `#` attributes include an `href`:

```sh
% curl localhost:8000/
{
  "todos": [
    {
      "#": { "href": "5J0rwwsyh/" },
      "title": "Learn HyperMap",
      "completed": false
    }
  ]
}
```

The `#` key is reserved in HyperMap's JSON serialization. Its value is an attributes object that can contain:

- **`href`** — a URL (absolute or relative). Its presence makes this object a control.
- **`method`** — an HTTP method (defaults to `"GET"`).
- **`scripts`** — an array of script URLs to load and execute.
- **`rels`** — relation types, such as `next` or `preload`, that tell the user agent how to treat a control.
- **`control`** — `true` makes an object a control without an `href`, for a script to handle.
- **`capability`** — the authority to use this control. The user agent keeps it and presents it when the control is used.
- **`children`** — attributes for child lists and values, which can't have a `#` key of their own.

The [spec](/spec/#attributes-key) has the details.

> Use trailing slashes on all routes in a HyperMap service — the rules for resolving relative URLs without one can catch you out.

Now mech can follow that link:

```sh
% mech show todos
todos/
  [0]@/
    title: Learn HyperMap
    completed: false

% mech use todos:todos/0
% mech show todos
title: Learn HyperMap
completed: false
id: 5J0rwwsyh
createdAt: 2023-05-10T15:15:59.568Z
updatedAt: 2023-05-10T15:15:59.568Z
```

Notice the `@/` on `[0]` — that tells us it's both a control (navigable) and a container (has children).

By default, mech performs a `GET` on the control's `href`.
We can add controls with other methods too.
For controls with a method that sends a body (like `POST`), the child nodes of the control serve as form fields:

```sh
% curl localhost:8000/
{
  "todos": [
    {
      "#": { "href": "5J0rwwsyh/" },
      "title": "Learn HyperMap",
      "completed": false
    }
  ],
  "newTodo": {
    "#": { "href": "/todos/", "method": "POST" },
    "title": ""
  }
}
```

In mech, we can submit inline values with `mech use`:

```sh
% mech show todos
todos/
  [0]@/
    title: Learn HyperMap
    completed: false
newTodo@/
  title:

% mech use todos:newTodo title="Add HyperMap to all my APIs"
% mech show todos
todos/
  [0]@/
    title: Learn HyperMap
    completed: false
  [1]@/
    title: Add HyperMap to all my APIs
    completed: false
newTodo@/
  title:
```

Or set fields individually before submitting:

```sh
% mech set todos:newTodo/title "Buy milk"
% mech use todos:newTodo
```

## Scripts

One of the most powerful features of HyperMap is shipping JavaScript to run on the client.
This lets you add dynamic elements to services, or offload intensive or private computation, freeing server resources.

Let's add a "dueAt" time to our todos and a script that counts how many tasks are overdue:

```sh
% curl localhost:8000/
{
  "#": {
    "scripts": ["/assets/overdue_checker.js"]
  },
  "overdue": 0,
  "todos": [
    {
      "#": { "href": "5J0rwwsyh/" },
      "title": "Learn HyperMap",
      "completed": false,
      "dueAt": "2023-05-10T16:18:49.244Z"
    }
  ],
  "newTodo": {
    "#": { "href": "/todos/", "method": "POST" },
    "title": ""
  }
}
```

A script is an ES module that exports a function named `start`.
The user agent calls it for each node that declares the script, with a `Hypermap` whose `root` is that node, and an `AbortSignal` that fires when the node goes away or the client leaves the resource.
You navigate the tree with `.at()` and paths such as `hypermap.node('/todos/0')`, and change it by setting `.value` or calling `.set()`:

```javascript
// /assets/overdue_checker.js
export const start = (hypermap, { signal }) => {
  const timer = setInterval(() => {
    const now = new Date();
    let overdue = 0;

    for (const todo of hypermap.root.at('todos').values()) {
      const completed = todo.at('completed').value;
      const dueAt = new Date(todo.at('dueAt').value);
      if (!completed && dueAt < now) {
        overdue += 1;
      }
    }

    hypermap.root.at('overdue').value = overdue;
  }, 1000);

  signal.addEventListener('abort', () => clearInterval(timer));
};
```

A script can only see and change the node that declares it and everything below it, so it works the same wherever the node appears.
It runs sandboxed, with no access to the client or its credentials, and its network requests are limited to the resource's origin and its own.
Serve script files with `Access-Control-Allow-Origin: *`, like your resources.
[Writing scripts](/docs/writing-scripts/) covers events, observers and the rest of the interface.

The [example server](https://github.com/allpurposemachines/hypermap/tree/main/example_server) has the finished todo service, with forms for updating and deleting todos, validation errors, and a list per URL.

When you're done, clean up:

```sh
% mech close todos
% mech stop
```
