# How it works

deserved answers each request from a file under its root,
found by a few fixed rules, and sends it with `Bun.file()`
and `Bun.serve()`, with no streams to plumb.

```sh
curl -I http://localhost:3000/about
# HTTP/1.1 200 OK
# ETag: "15-1795976592992"
# Last-Modified: Sun, 29 Nov 2026 18:23:12 GMT
# Cache-Control: no-cache
# Content-Type: text/html;charset=utf-8
# Accept-Ranges: bytes
# Vary: Accept-Encoding
# content-length: 15
```

## How a URL finds a file

A path is tried as written, then with `.html`,
then as a folder's `index.html`: `/about` serves `about`,
`about.html` or `about/index.html`, the first that exists.
A folder asked for without its trailing slash redirects to it,
so `/docs` answers 301 to `/docs/`.

When nothing matches:

1. Under `--spa`, a browser loading a page gets the root's `index.html`,
   so a route with a dot, as `/u/jane.doe`, loads the app;
   any other request that accepts HTML gets it for a path with no
   extension, so a missing asset, as `/app.js`, still 404s.
   A path with a dotfile or dot folder in it never gets it.
2. A folder with no `index.html` gets a listing, unless `--no-dir`.
3. A request that accepts HTML gets the root's `404.html`
   when there is one, with status 404.
4. Anything else gets a plain 404.

Only `GET` and `HEAD` are served; anything else gets a 405.

## What it never serves

- **Dotfiles**: a path with a part starting with `.`,
  as `.env` or `.git/config`, is answered as if it weren't there,
  even when you serve a project's root.
  `/.well-known/` is the one exception.
- **Files outside the root**: a symlink that leads out of it,
  or a path that climbs out with `..`, is answered the same way.

## Caching

Every file carries an `ETag` and a `Last-Modified`,
and a request that sends either back gets a `304`
when the file hasn't changed.
Without `--cache`, every response says `Cache-Control: no-cache`:
the browser keeps a copy and asks each time whether it's still good.

With `--cache`, a file with a content hash in its path,
as `App-C7VX6EYu.js`, `plans-CKzJwRry.js`,
`UserSettings-PRaS-XC6.js` or `framed-c0938bfc/Button.css`,
is cached for good (`max-age=31536000, immutable`),
since a rebuild that changes it gives it a new name.
A name shaped like words, as `nav-UserMenu.js`, never counts,
so about 1 Vite hash in 10, which happens to look like one,
still revalidates.
Every other file, HTML included, still revalidates,
so a rebuild's changes show on the next load.
Under `--watch`, nothing is cached for good.

## Ranges

A `Range` request gets a `206` with the bytes asked for,
so audio and video seek; a range past the file's end gets a `416`.
`If-Range` is honored: a file that changed since gets the whole body.

## Compression

Text, JavaScript, JSON, XML and SVG are compressed with brotli,
zstd or gzip, for files under 2 MB: the coding the request's
`Accept-Encoding` weighs highest, and of those it weighs alike,
the first of the three, so a browser gets brotli.
`q=0` refuses a coding.
Each compressed body is kept in memory, up to 64 MB in all,
and compressed again when its file changes,
so a file costs one compression per coding until it changes.
A compressed response loses `Accept-Ranges` and gets a weak ETag,
since its bytes differ from the file's.

Brotli runs at quality 5 of 11, fast enough for a first request.
On the text of two built sites, a docs site of 80 files
and a component library's of 1,147, one compression at a time:

| Coding | Size, of zstd 3's | Mean per file | Slowest file |
| --- | ---: | ---: | ---: |
| zstd 3 | 100% | 0.07 ms, 0.02 ms | 1.2 ms, 1.5 ms |
| gzip 6 | 96.2%, 95.7% | 0.20 ms, 0.05 ms | 3.3 ms, 5.6 ms |
| brotli 5 | 90.2%, 88.5% | 0.35 ms, 0.08 ms | 4.1 ms, 10.0 ms |

Safari, which takes no zstd, gets brotli 6 to 7.5% smaller than gzip.

A copy a build compressed ahead of time goes first: when `page.html.br`,
`page.html.zst` or `page.html.gz` sits beside `page.html`,
a request gets the copy its `Accept-Encoding` weighs highest,
the smallest of those it weighs alike, at any size.
`q=0` refuses a coding.
Each coding gets the file's ETag with the coding appended, a strong one,
since a copy's bytes don't change between requests.
A copy older than its file by a second or more is left out,
as it was compressed from an earlier build
(`gzip -k` and `zstd -k` keep the file's mtime, which counts as
current), and so is every copy for a `Range` request
and a live-reload page.
Without a copy the client takes, the file is compressed as it's sent.
`--no-compress` sends every file as it is, copies included.

`--precompress` writes those copies at start, before the server listens:
a `.br`, `.zst` and `.gz` beside each text file of 1 KiB or more,
at the highest levels (brotli 11, zstd 19, gzip 9),
too slow for a first request but paid once.
On the two sites above, brotli 11 came out 8 to 9.4% smaller than
brotli 5.
A copy already there and not older than its file is kept,
so the next start writes only what a rebuild changed,
and a copy that would save under 5% isn't written.
It skips dotfiles, which are never sent, `node_modules` and symlinks,
and writes each copy under a temporary name and renames it,
so a request never gets half a copy.
The banner says what it did, here for a component library's docs,
9 MB of text:

```
✓ Ready at http://localhost:3000 · 2.70 s
  serving dist --precompress
  precompressed 899 of 1279 files · wrote 2697 copies, 0 fresh · 2.70 s
```

The next start finds them fresh, in 16 ms.

A file that changes after the start is compressed as it's sent
until the next start writes its copies.

## Live reload

Under `--watch`, every HTML page gets a script tag before its `</body>`,
which opens a Server-Sent Events stream to `/__events`.
deserved watches the root and, 80 ms after the last change,
sends one event:

- `css` when every changed file is a stylesheet:
  the page refetches its stylesheets in place, with no reload.
- `reload` otherwise: the page reloads.

Changes to dotfiles, and in dot folders and `node_modules`, are ignored.
A tab whose server restarts reconnects and reloads.

## Not supported

- **Directory listings as JSON**: a listing is HTML, for a person.
- **Rewrites and redirects you configure**: serve a built folder,
  or put a proxy in front.
- **HTTPS**: see [API](api.md#not-supported).

## Related

- [CLI](cli.md): the options that turn each of these on and off
- [API](api.md): the same handler in your own `Bun.serve()`
