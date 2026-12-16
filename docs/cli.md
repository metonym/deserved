# CLI

The `deserved` command serves a folder over HTTP until Ctrl-C stops it.

```sh
deserved dist --spa              # serve dist/, index.html for a route with no file
deserved site --watch --open     # reload the browser on every save
PORT=8080 deserved dist          # the default port from the environment
```

```sh
deserved [path] [options]
```

`path` is the folder to serve, `.`
when it's left out; a second path exits 2.
Options go before or after the path.

## Options

Every option takes `--flag value` or `--flag=value`;
a switch also takes `=true` and `=false`,
so `--spa=false` is no `--spa` and `--no-dir=false` is `--dir`.
When a switch is given twice, the last one wins.

| Option | Does |
| --- | --- |
| `-p, --port <n>` | the port, 0 to 65535 (default `3000`, or `$PORT`) |
| `-H, --host <host>` | the hostname (default `localhost`) |
| `-s, --spa` | serve `index.html` for a route with no file |
| `-w, --watch` | reload the page when a file changes |
| `-o, --open` | open the browser at the address |
| `--cors` | allow requests from any origin |
| `--dir`, `--no-dir` | list a folder that has no `index.html` (default on) |
| `--cache`, `--no-cache` | cache a file with a content hash in its path for good, and revalidate the rest (default off) |
| `--compress`, `--no-compress` | a precompressed copy beside the file, else brotli, zstd or gzip, negotiated per request (default on) |
| `--precompress` | write a brotli, zstd and gzip copy beside each text file at start, keeping those already fresh (default off) |
| `-q, --quiet` | no request log |
| `-h, --help` | the help |
| `-v, --version` | the version |

What `--spa`, `--cache`, `--compress` and `--precompress` do to each
response is [How it works](how-it-works.md).
`--precompress` is the one option that writes to the folder;
without it, deserved only reads.

## Port

The default port, `3000` or `$PORT`,
hops to the next free one when it's taken, up to 10 tries,
and the banner says which was taken:

```
✓ Ready at http://localhost:3001 · 4 ms
  serving dist · port 3000 was taken
```

A port you name with `--port` never hops: when it's taken,
deserved exits 1 and names it.
`--port 0` takes any free port.
A `--port` beats `$PORT`.

## Host

`localhost` binds `127.0.0.1`, so a second server on the same port fails
instead of sharing it.
`--host 0.0.0.0` (or `::`) listens on every interface;
the banner then shows `localhost` as the address,
and the LAN address under it:

```
✓ Ready at http://localhost:3000 · 5 ms
  serving dist
  on your network at http://192.168.1.20:3000
```

## Output

The first line is the address, bold, and how long the start took;
under it, dim, the folder served and the options that change
what's served.
Then one line per request: a mark, the method, the status and the path.

```
✓ Ready at http://localhost:3000 · 8 ms
  serving site --watch
✓ GET 200 /
✓ GET 200 /style.css
✓ GET 200 /__live.js
✗ GET 404 /favicon.ico
* reload
✓ GET 200 /
○ GET 304 /style.css
* css
✓ GET 200 /style.css
✓ Stopped · served for 2.31 s
```

- `✓` marks a 2xx, `○` a 3xx, and `✗` a 4xx or 5xx.
- Under `--watch`, `* reload` is a change that reloads the page,
  and `* css` one that swaps only its stylesheets.
- Ctrl-C ends with `Stopped` and how long it served.
- `-q` drops the request lines; the banner and `Stopped` stay.

On a terminal, a line fits its width: the banner wraps between words,
and a request's path too long for the line loses folders from the left,
as `…/date-picker/DatePicker.js`, so the file name stays.
Piped, every line is whole.

Color is for a person at a terminal.
It's off when piped, under `NO_COLOR` or `TERM=dumb`,
and when a coding agent runs it
(`AGENT`, `AI_AGENT`, `CLAUDECODE`, `CODEX_CI` or `CODEX_THREAD_ID`
set); `FORCE_COLOR` turns it on in a pipe.
Where the locale isn't UTF-8, and under `TERM=dumb`,
the marks are ASCII: `+`, `.`
and `x`.

## Exit codes

| Code | When |
| ---: | --- |
| 0 | `--help` or `--version` |
| 130 | stopped by Ctrl-C (`SIGINT`), once the server has closed |
| 143 | stopped by `SIGTERM`, the same way |
| 1 | the server couldn't start: the path isn't a folder, or the port is taken |
| 2 | called wrong: an unknown option, a missing or invalid value, a second path |

A second Ctrl-C stops it at once.
A mistyped option names the real one, on one line:

```
Error: Unknown option: --hlep (did you mean --help?)
```

Any other usage error adds `Run deserved --help.`
on a second line.

## Not supported

- **Methods other than `GET` and `HEAD`**: anything else gets a 405,
  and `OPTIONS` a 204 under `--cors`.
- **HTTPS**: put a proxy in front, or use `Bun.serve()` with `tls`
  and [`createHandler()`](api.md#createhandler).
- **JSON output**: a server prints no data; the log is for a person.

## Related

- [How it works](how-it-works.md): what each option does to a response
- [API](api.md): the same server from code
