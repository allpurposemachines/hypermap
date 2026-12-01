# HyperMap

**HyperMap** is a JSON format for REST APIs built around a single reserved key,
`#`, that carries hypermedia controls and executable scripts. Resources link to
each other, forming a tree where values change, events bubble up, and JavaScript
ships from the server and runs on the client in isolation.

**Mech** is the native client that speaks it, a POSIX daemon and CLI. In
browsers, **@hypermap/polyfill** provides the same user agent to any page, as an
interface browsers could one day provide natively. There's no separate spec to
write and no client to generate — each resource describes itself, and the user
agent understands them all.

For documentation and getting started, visit
[hypermap.dev/docs](https://www.hypermap.dev/docs/).

## Packages

| Directory | Description | Stack |
| --------- | ----------- | ----- |
| [polyfill](polyfill/) | The HyperMap user agent for web pages (`navigator.hypermap`) | [npmx](https://npmx.dev/package/@hypermap/polyfill) |
| [mech](mech/) | Mech, the native user agent: a CLI and daemon, with scripts in V8 | Rust |
| [example_server](example_server/) | Example HyperMap services | Hono on Cloudflare Workers |
| [explorer](explorer/) | Interactive HyperMap explorer UI | HTML |
| [spec](spec/) | The HyperMap specification | Bikeshed |
| [www](www/) | Website ([hypermap.dev](https://www.hypermap.dev)) | Eleventy / Node |

## Development

The easiest setup is the dev container in [.devcontainer](.devcontainer/),
which has every toolchain the repo needs (Rust, Node, Bikeshed, Caddy,
scdoc, gh, Jujutsu, Claude Code). Open the repo in VS Code with Docker running
and choose **Reopen in Container**. See
[.devcontainer/README.md](.devcontainer/README.md) for what persists across
rebuilds.

Each package uses its own tooling — see the README in each directory for build
and development instructions.

Local development uses [Caddy](https://caddyserver.com/) to serve packages over
HTTPS with locally-trusted certificates, so you're always developing with
cross-origin in mind. Start Caddy from the repo root:

```sh
caddy run
```

This serves the polyfill on `localhost:4000` (which the explorer loads when run
locally) and reverse-proxies the example server on `localhost:4001`, both with
TLS.

See [AGENTS.md](AGENTS.md) for build commands and code style guidelines.

## Status

The HyperMap standard, the polyfill and Mech are all in prototype stage. Expect significant
changes!

## Contributing

If you are considering contributing to HyperMap, thank you! The project is very
young and there are no set processes in place at the moment. Please use GitHub's
discussions, issues, and pull requests as normal. If you want to jump on a video
call to discuss the project in person, feel free to reach out to
<daniel@auxilit.com> or introduce yourself on
[Bluesky](https://bsky.app/profiles/auxilit.com).

Please read our [Code of Conduct](CODE_OF_CONDUCT.md).
