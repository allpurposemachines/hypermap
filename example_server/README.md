# Example Server

A demo [HyperMap](https://www.hypermap.dev) server built with
[Deno](https://deno.com/runtime) and [Oak](https://jsr.io/@oak/oak).
Showcases code-on-demand scripts for sentiment analysis, live stock prices,
and order submission.

## Running

From the repository root:

```sh
deno run --allow-net --allow-read --watch=example_server/ example_server/app.ts
```

The server starts on port 8000.

It serves HyperMap JSON with CORS and `Referrer-Policy` headers, and nothing
else: open it with the [explorer](../explorer/), or any page using
[`@hypermap/polyfill`](../polyfill/).

## License

MIT — see [LICENSE](LICENSE).
