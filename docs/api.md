# API

`serve()` starts the same server as the CLI from code,
and `createHandler()` is its request handler alone,
for your own `Bun.serve()`.

```ts
import { serve } from "deserved";

const server = await serve({ root: "dist", port: 0, quiet: true });
console.log(server.url); // http://localhost:<a free port>
await server.stop();
```

The package exports `serve`, `createHandler`, `DEFAULT_OPTIONS`,
`BindError`, `RootError`, and the types `Options`, `ServerHandle`,
`Handler` and `Hub`.

## serve()

`serve(options?)`
takes a `Partial<Options>`, merged over the CLI's defaults
(`DEFAULT_OPTIONS`), and resolves to a `ServerHandle` once the
server listens:

| Field | Is |
| --- | --- |
| `port` | the port it listens on, the real one when you passed `0` |
| `hostname` | the host it shows, `localhost` for `0.0.0.0` or `::` |
| `url` | `http://<hostname>:<port>` |
| `stop()` | closes the server and, under `watch: true`, the file watcher |

Where it differs from the CLI:

- A bind failure, as a port already in use,
  rejects with a `BindError` instead of exiting.
  A root that's missing or isn't a folder rejects with a `RootError`.
- A `port` you pass never hops to the next free one,
  since any port passed counts as named;
  leave it out for `3000` and the hop.
- `quiet: true` silences everything, the banner and `Stopped` too;
  the CLI's `-q` drops only the request lines.

## createHandler()

`createHandler(options?)`
takes the same `Partial<Options>` and returns a `fetch` function
for `Bun.serve()`:

```ts
import { createHandler } from "deserved";

Bun.serve({ fetch: createHandler({ root: "dist", spa: true, quiet: true }) });
```

It answers every request the way the CLI does, `--spa`,
`--cache` and `--compress` included.
`watch` needs `serve()`, which owns the file watcher,
and so does `precompress`, which `serve()` runs before it listens.

## Options

`Options` holds the server's settings, one key per CLI option:

| Key | Type | Default | CLI |
| --- | --- | --- | --- |
| `root` | `string` | `"."` | `[path]` |
| `port` | `number` | `3000` | `--port` |
| `host` | `string` | `"localhost"` | `--host` |
| `spa` | `boolean` | `false` | `--spa` |
| `watch` | `boolean` | `false` | `--watch` |
| `open` | `boolean` | `false` | `--open` |
| `cors` | `boolean` | `false` | `--cors` |
| `dir` | `boolean` | `true` | `--dir`, `--no-dir` |
| `cache` | `boolean` | `false` | `--cache`, `--no-cache` |
| `compress` | `boolean` | `true` | `--compress`, `--no-compress` |
| `precompress` | `boolean` | `false` | `--precompress` |
| `quiet` | `boolean` | `false` | `--quiet` |

Only the CLI reads `$PORT`; `serve()` takes its port from `port`.

## Not supported

- **HTTPS from `serve()`**: pass `tls` to your own `Bun.serve()`,
  with `createHandler()` as its `fetch`.
- **Node**: it runs on Bun ≥ 1.4, since it serves with `Bun.serve()`
  and `Bun.file()`.

## Related

- [CLI](cli.md): the same server from the command line
- [How it works](how-it-works.md): what the handler does with a request
