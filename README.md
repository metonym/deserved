# deserved

A tiny Bun static file server: SPA, live reload, zero dependencies.

deserved serves a folder over HTTP with one command and no config:
clean URLs, an SPA fallback, ETags, ranges, brotli, zstd or gzip,
and the copies a build wrote beside a file.
With `--watch`, editing a page reloads it in the browser,
and editing a stylesheet swaps it in place.
When port 3000 is taken, it takes the next free one and says so.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/metonym/deserved/master/.github/assets/watch-dark.svg">
  <img alt="deserved site --watch: ready at http://localhost:3000 in 4 ms; a browser loads the page in 4 requests; an edit to index.html logs * reload and the page loads again, its stylesheet a 304; an edit to style.css logs * css and fetches only the stylesheet; Ctrl-C ends with Stopped, served for 1.01 s" src="https://raw.githubusercontent.com/metonym/deserved/master/.github/assets/watch-light.svg">
</picture>

That's a two-file page under `--watch`, loaded in a browser,
edited twice, then stopped with Ctrl-C.
Each request is one line: its status, then its path.

It runs on Bun ≥ 1.4.

## Quick start

```sh
bun add -d deserved
```

For a one-off run with no install, `bunx deserved <dir>` fetches it.

```sh
bunx deserved dist --spa    # serve dist/ at http://localhost:3000
```

Exit status: 130 when Ctrl-C stops it, 143 for `SIGTERM`,
1 when the folder or the port fails, 2 when called wrong.
A mistyped option names the real
one: `Unknown option: --hlep (did you mean --help?)`.

## Common tasks

```sh
# Serve the current folder
deserved .

# A single-page app: a route with no file gets index.html
deserved dist --spa

# Reload the browser on every save, and open it
deserved site --watch --open

# Another port; one you name fails when taken, and never hops
deserved dist --port 8080

# Reachable from a phone on the same network
deserved dist --host 0.0.0.0

# A production build: hashed files cached for good, the rest revalidated
deserved dist --cache

# Write brotli, zstd and gzip copies at start, at the highest levels
deserved dist --precompress

# Fetched from a page on another origin
deserved dist --cors

# No request log
deserved dist --quiet
```

The log is plain text when piped, under `NO_COLOR`,
or when a coding agent runs it; there's no `--json`,
since a server prints no data.
These docs ship in the package, at `node_modules/deserved/docs/`.

## From code

```ts
import { serve } from "deserved";

const server = await serve({ root: "dist", port: 0, quiet: true });
console.log(server.url); // http://localhost:<a free port>
await server.stop();
```

## Docs

- [CLI](https://github.com/metonym/deserved/blob/master/docs/cli.md):
  every option, how the port is picked, the log, and the exit codes
- [API](https://github.com/metonym/deserved/blob/master/docs/api.md):
  `serve()`, `createHandler()` inside your own `Bun.serve()`,
  the options and the errors
- [How it works](https://github.com/metonym/deserved/blob/master/docs/how-it-works.md):
  how a URL finds a file, the SPA fallback, caching, compression,
  live reload, and what it never serves
