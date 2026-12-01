# Example Server

Example [HyperMap](https://www.hypermap.dev) services, built with
[Hono](https://hono.dev) on [Cloudflare Workers](https://developers.cloudflare.com/workers/):

- **`/todos/`**: the todo service from the
  [Converting an API](https://www.hypermap.dev/docs/converting-an-api/) guide.
  Using the `todos` control creates a list with its own unguessable URL, held
  in a Durable Object: whoever has the URL can use the list, with no accounts
  or cookies. Lists have forms for adding and changing todos, validation
  errors returned as resources with the form to try again, and a script that
  counts overdue todos.
- **`/stocks/`**: a market whose prices a script moves, with order controls
  that redirect to an order a script fills.
- **`/sentiment/`**: a script that rates what the client types, using a
  library imported from a CDN.

A service serves HyperMap JSON with CORS and `Referrer-Policy` headers, and
nothing else (`src/hypermap.js`): open it with the [explorer](../explorer/),
`mech`, or any page using [`@hypermap/polyfill`](../polyfill/).

## Running

```sh
npm install
npm run dev    # in workerd, on http://localhost:8000
npm test       # starts the worker in workerd and tests it over HTTP
```

`caddy run` from the repository root also serves it over TLS on
`https://localhost:4001`.

The tests include the polyfill driving the todo service as a user agent, and
each script run against the polyfill's model.

## License

MIT — see [LICENSE](LICENSE).
