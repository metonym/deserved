import { readdirSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve, sep } from "node:path";
import { brotliCompress, constants } from "node:zlib";

import { escapeHTML } from "bun";

import { logRequest } from "./log";
import { DEFAULT_OPTIONS, type Options } from "./options";
import {
  type Coding,
  type CopiesCache,
  createCopiesCache,
  pickCoding,
  pickCopy,
} from "./precompressed";
import {
  EVENTS_PATH,
  type Hub,
  injectLiveReload,
  LIVE_PATH,
  LIVE_SCRIPT,
  SSE_HEADERS,
} from "./reload";

type ResolvedFile = {
  path: string;
  file: Bun.BunFile;
  size: number;
  mtimeMs: number;
  kind: "file" | "html-ext" | "dir-index";
};

/**
 * The request handler {@link createHandler} returns: a `fetch` for
 * `Bun.serve`, with its caches' sizes and a way to clear each.
 */
export type Handler = {
  (req: Request): Promise<Response>;
  invalidateResolutionCache(): void;
  invalidateCompressedCache(): void;
  resolutionCacheSize(): number;
  compressedCacheBytes(): number;
};

const encoder = new TextEncoder();
const FALLBACK = "application/octet-stream";

const EXT_MAP: Record<string, string> = {
  ".html": "text/html;charset=utf-8",
  ".htm": "text/html;charset=utf-8",
  ".css": "text/css;charset=utf-8",
  ".js": "text/javascript;charset=utf-8",
  ".mjs": "text/javascript;charset=utf-8",
  ".json": "application/json;charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain;charset=utf-8",
  ".xml": "application/xml",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

export function contentType(file: Bun.BunFile, path: string): string {
  const type = file.type;
  if (type && type !== FALLBACK && type !== "") return type;

  const ext = extname(path).toLowerCase();
  return EXT_MAP[ext] ?? FALLBACK;
}

export function isCompressible(type: string): boolean {
  const semi = type.indexOf(";");
  const base = (semi === -1 ? type : type.slice(0, semi)).trim().toLowerCase();
  return (
    base.startsWith("text/") ||
    base === "application/javascript" ||
    base === "text/javascript" ||
    base === "application/json" ||
    base === "application/xml" ||
    base === "image/svg+xml" ||
    base.endsWith("+json") ||
    base.endsWith("+xml")
  );
}

export function isHtml(type: string): boolean {
  return type.startsWith("text/html");
}

// A content hash, as bundlers write one into a name: 8 or more letters
// and digits, with at least one of each, so a word or a date isn't one.
const HASH = /^(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{8,}$/;

// A Rollup or Rolldown hash: 8 base64url characters, so it may have no
// digit (`CKzJwRry`) or have a `-` or `_` in it (`PRaS-XC6`). With no
// digit to tell it from a name, it counts only with both cases, and only
// when a piece of it, split at `-` and `_`, isn't shaped like words, as
// `UserMenu`, `OAuthBtn` or `V2` are. That passes 9 in 10 random hashes.
const ROLLUP_HASH = /^[A-Za-z0-9_-]{8}$/;
const WORDLIKE = /^[a-z]*(?:[A-Z]+[a-z]{2,})*[A-Z]*\d*$/;

function isRollupHash(window: string): boolean {
  if (!ROLLUP_HASH.test(window)) return false;
  if (!/[A-Z]/.test(window) || !/[a-z]/.test(window)) return false;
  return window.split(/[-_]/).some((p) => p !== "" && !WORDLIKE.test(p));
}

// Whether a file's name has a Rollup hash: the 8 characters before an
// extension, after a `-` or `.`, as in `UserSettings-PRaS-XC6.js` or
// `1-DUuGGbo-.png`. Read from the end, since the hash may hold a `-`.
function hasRollupHash(name: string): boolean {
  for (let dot = name.indexOf(".", 9); dot !== -1;) {
    const before = name[dot - 9];
    if (
      (before === "-" || before === ".") &&
      isRollupHash(name.slice(dot - 8, dot))
    ) {
      return true;
    }
    dot = name.indexOf(".", dot + 1);
  }
  return false;
}

// Whether a URL's path carries a content hash, in the file's name, as
// `App-C7VX6EYu.js`, `carbon.2npn1ls6.css`, `App-C7VX6EYu.js.map` or
// `UserSettings-PRaS-XC6.js` do, or in a folder's, as
// `framed-c0938bfc/Button.css` does: a part after the first, split at `-`
// and `.`, that looks like one, and in a file's name, before the
// extension. A rebuild that changes such a file changes its URL, so it
// can be cached for good; any other file can change in place. A hash this
// misses only costs a revalidation, while a name taken for one is cached
// for a year, so a word-shaped name never counts. It reads the URL, not
// the file's path on disk, so a folder above the served root
// never counts.
export function hasContentHash(pathname: string): boolean {
  const segments = pathname.split("/");
  const last = segments.length - 1;
  for (const [s, segment] of segments.entries()) {
    const parts = segment.split(/[-.]/);
    const end = s === last ? parts.length - 1 : parts.length;
    for (let i = 1; i < end; i++) {
      if (HASH.test(parts[i] ?? "")) return true;
    }
  }
  return hasRollupHash(segments[last] ?? "");
}

export function makeEtag(size: number, mtimeMs: number, tag = ""): string {
  return `"${size}-${Math.trunc(mtimeMs)}${tag}"`;
}

// A strong ETag promises byte-identical bodies, which a compressed and an
// identity response for the same file aren't. Weak comparison (used for
// If-None-Match) still matches, so 304s keep working; If-Range, which
// needs a strong match, falls back to a full response.
function weaken(tag: string): string {
  return `W/${tag}`;
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function etagMatches(inm: string, etag: string): boolean {
  // Common case is a single value with no comma -- skip the split() array
  // allocation entirely when there's nothing to split.
  if (inm.indexOf(",") === -1) return stripWeak(inm.trim()) === etag;
  return inm.split(",").some((t) => stripWeak(t.trim()) === etag);
}

export function notModifiedSince(req: Request, mtimeMs: number): boolean {
  const ims = req.headers.get("If-Modified-Since");
  if (!ims) return false;
  const since = Date.parse(ims);
  if (Number.isNaN(since)) return false;
  return Math.trunc(mtimeMs / 1000) * 1000 <= since;
}

export function isNotModified(
  req: Request,
  etag: string,
  mtimeMs: number,
): boolean {
  const inm = req.headers.get("If-None-Match");
  return inm ? etagMatches(inm, etag) : notModifiedSince(req, mtimeMs);
}

export function ifRangeSatisfied(
  req: Request,
  etag: string,
  mtimeMs: number,
): boolean {
  const ifRange = req.headers.get("If-Range");
  if (!ifRange) return true;

  if (ifRange.startsWith('"') || ifRange.startsWith("W/")) {
    return ifRange === etag;
  }

  const date = Date.parse(ifRange);
  if (Number.isNaN(date)) return false;
  return date === Math.trunc(mtimeMs / 1000) * 1000;
}

export function acceptsHtml(req: Request): boolean {
  const accept = req.headers.get("Accept");
  if (!accept || accept === "*/*") return true;
  return accept.includes("text/html") || accept.includes("application/xhtml");
}

type CompressionEncoding = Coding;

// Negotiated per request, since not every client speaks zstd yet
// (Safari), and a client may weigh or refuse any coding.
export function pickEncoding(req: Request): CompressionEncoding | null {
  const accept = req.headers.get("Accept-Encoding");
  return accept ? pickCoding(accept) : null;
}

// Whether the browser is loading a page, as a link, the address bar or a
// reload does. Every current browser says so in Sec-Fetch-Mode; a script,
// an import or a fetch() says something else, though it may accept */*.
export function isNavigation(req: Request): boolean {
  return req.headers.get("Sec-Fetch-Mode") === "navigate";
}

// Whether a miss gets the app's index.html. A navigation does, so a route
// with a dot, as /u/jane.doe or /releases/v1.2.3, loads the app; anything
// else does only for a path with no extension, so a missing script, which
// accepts */*, still 404s. A dotfile or dot folder never does.
export function shouldSpaFallback(
  pathname: string,
  navigation = false,
): boolean {
  if (pathname.startsWith("/__")) return false;
  if (navigation) return pathname.indexOf("/.") === -1;
  const slashIdx = pathname.lastIndexOf("/");
  if (slashIdx === pathname.length - 1) return true;
  return pathname.indexOf(".", slashIdx + 1) === -1;
}

const WELL_KNOWN = "/.well-known";

// security: dotfiles (.env, .git/) stay private even when serving a
// project root; /.well-known/ is the one dot-directory meant to be public.
function isHiddenPath(pathname: string): boolean {
  const from =
    pathname.startsWith(WELL_KNOWN) &&
    (pathname.length === WELL_KNOWN.length ||
      pathname[WELL_KNOWN.length] === "/")
      ? WELL_KNOWN.length
      : 0;
  return pathname.indexOf("/.", from) !== -1;
}

export function resolveFileWithRoot(
  rootAbs: string,
  realRoot: string | null,
  pathname: string,
): ResolvedFile | null {
  if (!realRoot) return null;
  const relative = pathname.replace(/^\/+/, "");
  const candidates = buildCandidates(relative);

  for (const candidate of candidates) {
    const full = safeJoin(rootAbs, candidate);
    if (!full) continue;
    const real = containedPath(realRoot, full);
    if (!real) continue;
    const resolved = statFile(real, candidateKind(candidate));
    if (resolved) return resolved;
  }

  return null;
}

function statFile(
  real: string,
  kind: ResolvedFile["kind"],
): ResolvedFile | null {
  try {
    const st = statSync(real);
    if (st.isFile()) {
      return {
        path: real,
        file: Bun.file(real),
        size: st.size,
        mtimeMs: st.mtimeMs,
        kind,
      };
    }
  } catch {}
  return null;
}

// Cap on distinct pathnames tracked per handler (file and dir maps each).
// Evicted LRU-style past this limit -- Map iteration order is insertion
// order, and every reused hit re-inserts its key, so the front of the map
// is always the least-recently-used entry, the same trick
// createCompressionCache.touch uses.
export const RESOLUTION_CACHE_LIMIT = 4096;

function evictOldest<T>(map: Map<string, T>, limit: number): void {
  if (map.size < limit) return;
  const oldestKey = map.keys().next().value;
  if (oldestKey !== undefined) map.delete(oldestKey);
}

function markRecent<T>(map: Map<string, T>, key: string, entry: T): void {
  map.delete(key);
  map.set(key, entry);
}

// Without --watch nothing reports a newly created or deleted candidate
// (e.g. adding about.html for a pathname previously cached as a 404),
// so this window bounds how long it stays unseen.
export const RESOLUTION_TTL_MS = 500;

type Cached<T> = { value: T | null; at: number };

// Remembers which candidate (if any) a pathname resolves to, so a repeat
// request skips the safeJoin + realpath containment walk across up to 3
// candidates -- the dominant cost of a 404 probe.
//
// Two freshness contracts, chosen by `watch`:
// - Non-watch: a hit re-stats the winning candidate every time, so content
//   edits are visible on the very next request. Only *which file wins* (or
//   whether one exists at all) can go stale, bounded by RESOLUTION_TTL_MS.
// - --watch: startServer's fs watcher already calls
//   invalidateResolutionCache() on every change, clearing this map, so a hit within that window is
//   already known-fresh -- re-stating it would only reconfirm what the
//   watcher guarantees. A hit returns the cached ResolvedFile (including
//   size/mtimeMs) directly, no statSync. This is the dominant cost on the
//   handler hot path (~45%), so skipping it matters more here than the TTL
//   does in non-watch mode. staleness is instead bounded by the watcher's
//   event delivery (tens of ms), exactly as file existence already is.
//
// If the cached candidate no longer stats as a file (deleted, replaced by
// a dir, symlink now escapes root), resolution falls through and re-probes
// for real instead of trusting the stale entry -- this only applies to the
// non-watch re-stat path; a watch-mode hit is trusted outright.
//
// The directory-resolution side (resolveDirCached) mirrors the non-watch
// contract in both modes: it always re-confirms readKind() on a fresh
// hit, since a stale directory listing is comparatively cheap to redo.
function createResolutionCache(
  rootAbs: string,
  realRoot: string | null,
  watch: boolean,
) {
  const files = new Map<string, Cached<ResolvedFile>>();
  const dirs = new Map<string, Cached<string>>();

  // A fresh cached winner still goes through `revalidate`, since it can be
  // deleted or change kind; its null forces a re-probe.
  function lookup<T>(
    map: Map<string, Cached<T>>,
    pathname: string,
    probe: (pathname: string) => T | null,
    revalidate: (value: T) => T | null,
  ): T | null {
    const cached = map.get(pathname);
    if (cached && (watch || Date.now() - cached.at < RESOLUTION_TTL_MS)) {
      const hit = cached.value === null ? null : revalidate(cached.value);
      if (cached.value === null || hit !== null) {
        markRecent(map, pathname, cached);
        return hit;
      }
    }

    const value = probe(pathname);
    evictOldest(map, RESOLUTION_CACHE_LIMIT);
    map.set(pathname, { value, at: Date.now() });
    return value;
  }

  const probeFile = (pathname: string) =>
    resolveFileWithRoot(rootAbs, realRoot, pathname);
  const probeDir = (pathname: string) =>
    resolveDirWithRoot(rootAbs, realRoot, pathname);
  // A cached path was real, so one that now leads elsewhere was swapped
  // for a symlink, which may leave the root.
  const unmoved = (path: string) =>
    realRoot !== null && containedPath(realRoot, path) === path;
  const revalidateFile = watch
    ? (file: ResolvedFile) => file
    : (file: ResolvedFile) =>
        unmoved(file.path) ? statFile(file.path, file.kind) : null;
  const revalidateDir = (dir: string) =>
    unmoved(dir) && readKind(dir) === "directory" ? dir : null;

  return {
    resolveCached: (pathname: string) =>
      lookup(files, pathname, probeFile, revalidateFile),
    resolveDirCached: (pathname: string) =>
      lookup(dirs, pathname, probeDir, revalidateDir),
    invalidate: () => {
      files.clear();
      dirs.clear();
    },
    size: () => files.size,
  };
}

function readKind(path: string): "directory" | "other" | "missing" {
  try {
    return statSync(path).isDirectory() ? "directory" : "other";
  } catch {
    return "missing";
  }
}

function candidateKind(candidate: string): ResolvedFile["kind"] {
  if (candidate.endsWith("/index.html")) return "dir-index";
  if (candidate.endsWith(".html")) return "html-ext";
  return "file";
}

export function buildCandidates(relative: string): string[] {
  if (!relative || relative === ".") {
    return ["index.html"];
  }

  const trailingSlash = relative.endsWith("/");
  const base = trailingSlash ? relative.slice(0, -1) : relative;
  if (!base) return ["index.html"];

  if (trailingSlash) {
    return [`${base}/index.html`];
  }

  return [base, `${base}.html`, `${base}/index.html`];
}

function isWithin(root: string, path: string): boolean {
  // Not always added, since a root of `/` already ends in one.
  const prefix = root.endsWith(sep) ? root : root + sep;
  return path === root || path.startsWith(prefix);
}

export function safeJoin(root: string, relative: string): string | null {
  // join() already normalizes its result, and every caller here already
  // passes an absolute root -- resolve() only matters for the rare caller
  // that doesn't, so skip it (and the cwd lookup it implies) when we can.
  const rootAbs = isAbsolute(root) ? root : resolve(root);
  const full = join(rootAbs, relative);
  return isWithin(rootAbs, full) ? full : null;
}

function containedPath(realRoot: string, full: string): string | null {
  try {
    const real = realpathSync(full);
    return isWithin(realRoot, real) ? real : null;
  } catch {
    return null;
  }
}

function realpathRoot(rootAbs: string): string | null {
  try {
    return realpathSync(rootAbs);
  } catch {
    return null;
  }
}

export function resolveDirWithRoot(
  rootAbs: string,
  realRoot: string | null,
  pathname: string,
): string | null {
  if (!realRoot) return null;
  const relative = pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  const full = safeJoin(rootAbs, relative || ".");
  if (!full) return null;
  const real = containedPath(realRoot, full);
  return real && readKind(real) === "directory" ? real : null;
}

type DirEntry = {
  name: string;
  dir: boolean;
  size: number | null;
  mtimeMs: number | null;
};

function formatSize(bytes: number | null): string {
  if (bytes === null) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(mtimeMs: number | null): string {
  if (mtimeMs === null) return "-";
  const d = new Date(mtimeMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const date = String(d.getDate()).padStart(2, "0");
  const hours = String(d.getHours()).padStart(2, "0");
  const minutes = String(d.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${date} ${hours}:${minutes}`;
}

export function listDir(dir: string): DirEntry[] {
  const dirents = readdirSync(dir, { withFileTypes: true });
  const entries: DirEntry[] = [];

  for (const e of dirents) {
    if (e.name.startsWith(".")) continue;
    const isDir = e.isDirectory();
    let size: number | null = null;
    let mtimeMs: number | null = null;
    if (!isDir) {
      try {
        const st = statSync(join(dir, e.name));
        size = st.size;
        mtimeMs = st.mtimeMs;
      } catch {}
    }
    entries.push({ name: e.name, dir: isDir, size, mtimeMs });
  }

  return entries.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export function directoryListing(
  pathname: string,
  entries: DirEntry[],
): string {
  // One slash, because a link that starts with two leads to another host.
  const path = pathname.replace(/^\/+/, "/");
  const base = path.endsWith("/") ? path : `${path}/`;
  const encodedBase = encodeUrlPath(base);
  const parent = parentPath(path);
  const escapedPathname = escapeHTML(pathname);

  const rows = entries
    .map((e) => {
      const href =
        joinUrl(encodedBase, encodeURIComponent(e.name)) + (e.dir ? "/" : "");
      const label = e.dir ? `${e.name}/` : e.name;
      const size = formatSize(e.size);
      const date = formatDate(e.mtimeMs);
      return `  <li><a href="${escapeHTML(href)}">${escapeHTML(label)}</a> <span class="meta">${escapeHTML(size)}</span> <span class="meta">${escapeHTML(date)}</span></li>`;
    })
    .join("\n");

  const up =
    parent !== null
      ? `  <li><a href="${escapeHTML(encodeUrlPath(parent))}">../</a> <span class="meta">-</span> <span class="meta">-</span></li>\n`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Index of ${escapedPathname}</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    body { max-width: 60rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
    h1 { font-size: 1.1rem; font-weight: 600; }
    ul { list-style: none; padding: 0; }
    li { padding: 0.2rem 0; display: flex; gap: 2rem; }
    li a { color: inherit; text-decoration: none; flex: 1; }
    li a:hover { text-decoration: underline; }
    .meta { text-align: right; min-width: 5rem; opacity: 0.6; }
  </style>
</head>
<body>
  <h1>Index of ${escapedPathname || "/"}</h1>
  <ul>
${up}${rows}
  </ul>
</body>
</html>
`;
}

function parentPath(pathname: string): string | null {
  if (pathname === "/" || pathname === "") return null;
  const trimmed = pathname.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx + 1);
}

function encodeUrlPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function joinUrl(base: string, name: string): string {
  if (base === "/") return `/${name}`;
  return `${base.replace(/\/+$/, "")}/${name}`;
}

type NotFoundCache = { size: number; mtimeMs: number; html: string };

type HandlerContext = {
  opts: Options;
  hub: Hub | undefined;
  resolveCached: (pathname: string) => ResolvedFile | null;
  resolveDirCached: (pathname: string) => string | null;
  getCompressed: GetCompressed;
  copies: CopiesCache;
  notFound: NotFoundCache | null;
};

// Cheaper than `new URL(req.url).pathname` (~74ns vs ~4ns) on the hot
// path; only the pathname is needed there, and Bun's req.url is always an
// absolute URL (http://host:port/path?query#hash).
function extractPathname(url: string): string {
  const schemeEnd = url.indexOf("//");
  const start = url.indexOf("/", schemeEnd === -1 ? 0 : schemeEnd + 2);
  if (start === -1) return "/";
  let end = url.length;
  const q = url.indexOf("?", start);
  if (q !== -1 && q < end) end = q;
  const h = url.indexOf("#", start);
  if (h !== -1 && h < end) end = h;
  const path = url.slice(start, end);
  return path === "" ? "/" : path;
}

/**
 * A `fetch` function for `Bun.serve()` that answers every request as the
 * CLI does, `spa`, `cache` and `compress` included; `watch` and
 * `precompress` need `serve()`.
 */
export function createHandler(
  options: Partial<Options> = {},
  hub?: Hub,
): Handler {
  const opts: Options = { ...DEFAULT_OPTIONS, ...options };
  const rootAbs = resolve(opts.root);
  const realRoot = realpathRoot(rootAbs);
  const resolution = createResolutionCache(rootAbs, realRoot, opts.watch);
  const compression = createCompressionCache();
  const copies = createCopiesCache();
  const ctx: HandlerContext = {
    opts,
    hub,
    resolveCached: resolution.resolveCached,
    resolveDirCached: resolution.resolveDirCached,
    getCompressed: compression.getCompressed,
    copies,
    notFound: null,
  };

  const handle = async function handle(req: Request): Promise<Response> {
    const rawPathname = extractPathname(req.url);
    const method = req.method.toUpperCase();

    let pathname: string;
    if (rawPathname.includes("%")) {
      try {
        pathname = decodeURIComponent(rawPathname);
      } catch {
        const res = new Response("Bad Request", { status: 400 });
        return finish(method, rawPathname, opts, res);
      }
    } else {
      pathname = rawPathname;
    }

    try {
      return await handleDecoded(req, method, pathname, rawPathname, ctx);
    } catch (err) {
      console.error(err);
      const res = new Response("Internal Server Error", { status: 500 });
      return finish(method, rawPathname, opts, res);
    }
  };

  return Object.assign(handle, {
    invalidateResolutionCache: () => {
      resolution.invalidate();
      ctx.notFound = null;
    },
    // A copy can appear beside a file that didn't change, so a watch
    // event drops the copies found too.
    invalidateCompressedCache: () => {
      compression.invalidate();
      copies.invalidate();
    },
    resolutionCacheSize: resolution.size,
    compressedCacheBytes: compression.bytes,
  });
}

function finish(
  method: string,
  pathname: string,
  opts: Options,
  res: Response,
): Response {
  logRequest(method, res.status, pathname, opts.quiet);
  return headify(method, withCors(res, opts));
}

// rawPathname (not the decoded `pathname`) so a percent-encoded request
// like /my%20docs redirects to /my%20docs/, not an unencoded literal
// space. reqUrl is only parsed here, lazily, for the query string.
// Leading slashes collapse to one: `//evil.com/` in a Location header is
// protocol-relative, i.e. an open redirect to another host.
function directoryRedirect(rawPathname: string, reqUrl: string): Response {
  const path = rawPathname.replace(/^\/+/, "/");
  return new Response(null, {
    status: 301,
    headers: { Location: `${path}/${new URL(reqUrl).search}` },
  });
}

function htmlPage(html: string, opts: Options, status = 200): Response {
  return new Response(opts.watch ? injectLiveReload(html) : html, {
    status,
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}

async function handleDecoded(
  req: Request,
  method: string,
  pathname: string,
  rawPathname: string,
  ctx: HandlerContext,
): Promise<Response> {
  const { opts, hub, resolveCached, resolveDirCached, getCompressed, copies } =
    ctx;
  const send = (res: Response) => finish(method, pathname, opts, res);

  if (opts.cors && method === "OPTIONS") {
    return send(new Response(null, { status: 204 }));
  }

  if (method !== "GET" && method !== "HEAD") {
    const res = new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
    return send(res);
  }

  if (opts.watch && pathname === LIVE_PATH) {
    const res = new Response(LIVE_SCRIPT, {
      headers: {
        "Content-Type": "text/javascript;charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
    return send(res);
  }

  if (opts.watch && pathname === EVENTS_PATH && hub) {
    // HEAD gets the stream's headers without subscribing a client.
    if (method === "HEAD") {
      return send(new Response(null, { headers: SSE_HEADERS }));
    }
    // An open-ended stream skips send(): headify() would drop its body.
    const res = hub.subscribe();
    logRequest(method, 200, pathname, opts.quiet);
    return withCors(res, opts);
  }

  // Stale tabs may still ask after --watch was used; stay quiet.
  if (pathname === LIVE_PATH || pathname === EVENTS_PATH) {
    return headify(
      method,
      withCors(new Response("Not Found", { status: 404 }), opts),
    );
  }

  const hidden = isHiddenPath(pathname);
  const resolved = hidden ? null : resolveCached(pathname);

  if (resolved) {
    if (resolved.kind === "dir-index" && !pathname.endsWith("/")) {
      return send(directoryRedirect(rawPathname, req.url));
    }
    return send(
      await serveFile(getCompressed, copies, req, pathname, resolved, opts),
    );
  }

  const wantsHtml = acceptsHtml(req);

  if (opts.spa && wantsHtml && shouldSpaFallback(pathname, isNavigation(req))) {
    const index = resolveCached("/");
    if (index) {
      return send(
        await serveFile(
          getCompressed,
          copies,
          req,
          pathname,
          index,
          opts,
          true,
        ),
      );
    }
  }

  if (opts.dir && !hidden) {
    const dir = resolveDirCached(pathname);
    if (dir) {
      if (!pathname.endsWith("/"))
        return send(directoryRedirect(rawPathname, req.url));
      const html = directoryListing(pathname, listDir(dir));
      return send(htmlPage(html, opts));
    }
  }

  if (wantsHtml) {
    const notFoundPage = resolveCached("/404.html");
    if (notFoundPage) {
      // Error pages are small; skip compression to keep this path simple.
      // resolveCached above always re-stats the winner, so the cache below
      // only needs to compare against that fresh (size, mtimeMs).
      const cached = ctx.notFound;
      const html =
        cached &&
        cached.size === notFoundPage.size &&
        cached.mtimeMs === notFoundPage.mtimeMs
          ? cached.html
          : await (async () => {
              const text = await notFoundPage.file.text();
              ctx.notFound = {
                size: notFoundPage.size,
                mtimeMs: notFoundPage.mtimeMs,
                html: text,
              };
              return text;
            })();
      return send(htmlPage(html, opts, 404));
    }
  }

  return send(new Response("Not Found", { status: 404 }));
}

type CompressedEntry = {
  size: number;
  mtimeMs: number;
  // Blob, not Uint8Array: `new Response(Blob)` is ~95ns regardless of size
  // while `new Response(Uint8Array)` copies the buffer on every hit.
  data: Blob;
};

// Bounded by total retained bytes, not entry count -- payload sizes vary
// too widely (a few KB of CSS vs a near-2MB image) for a count cap to
// bound memory in any useful way. Map iteration order is insertion order,
// and every touch (read or write) re-inserts its key, so the front of the
// map is always the least-recently-used entry -- evicting from there
// gives LRU behavior without a separate linked list.
export const COMPRESSED_CACHE_BYTE_BUDGET: number = 64 * 1024 * 1024;

// Bun 1.4's CompressionStream is native, so gzip runs off the main thread
// the same way Bun.zstdCompress does.
async function gzipCompress(
  raw: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  writer.write(raw);
  writer.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

// Quality 5 of 11: on two built sites it came out 10 to 11.5% smaller
// than zstd 3, at about 100 MB/s, 0.35 ms for a 30 KB page, paid once per
// version of a file since the result is cached. Quality 4 was only 4%
// smaller than zstd 3; 6 and 9 gained 0.5 to 1.3% more. node:zlib's
// async call runs off the main thread, as Bun.zstdCompress does.
const BROTLI_QUALITY = 5;

function brotliCompressAsync(
  raw: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const params = {
    [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
    [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
  };
  return new Promise((done, fail) => {
    brotliCompress(raw, { params }, (err, out) => {
      if (err) fail(err);
      else done(new Uint8Array(out));
    });
  });
}

export async function compress(
  encoding: CompressionEncoding,
  raw: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (encoding === "br") return brotliCompressAsync(raw);
  if (encoding === "zstd") {
    return new Uint8Array(await Bun.zstdCompress(raw));
  }
  return gzipCompress(raw);
}

type GetCompressed = (
  resolved: { key: string; size: number; mtimeMs: number },
  encoding: CompressionEncoding,
  loadRaw: () => Promise<Uint8Array<ArrayBuffer>>,
) => Promise<Blob | null>;

type PendingCompression = {
  size: number;
  mtimeMs: number;
  promise: Promise<Blob | null>;
};

// Scoped to one handler, so its buffers are freed with the handler, where
// a module-level cache would pin them for the life of the process.
function createCompressionCache() {
  const cache = new Map<string, CompressedEntry>();
  let bytes = 0;

  // In-flight compressions, keyed the same as cache plus the file version
  // being compressed, so concurrent requests for a stale version in-flight
  // don't get handed a promise for an even-older result.
  const pending = new Map<string, PendingCompression>();

  function touch(cacheKey: string, entry: CompressedEntry): void {
    const prev = cache.get(cacheKey);
    if (prev) bytes -= prev.data.size;
    markRecent(cache, cacheKey, entry);
    bytes += entry.data.size;

    while (bytes > COMPRESSED_CACHE_BYTE_BUDGET && cache.size > 1) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) bytes -= oldest.data.size;
    }
  }

  // Keyed by (key, encoding, size, mtimeMs), so a caller must pick a
  // distinct key when one path can yield different bytes, as watch-injected
  // HTML does. Concurrent misses for one entry share one compression.
  const getCompressed: GetCompressed = async (resolved, encoding, loadRaw) => {
    const cacheKey = `${resolved.key}:${encoding}`;
    const cached = cache.get(cacheKey);
    if (
      cached &&
      cached.size === resolved.size &&
      cached.mtimeMs === resolved.mtimeMs
    ) {
      touch(cacheKey, cached);
      return cached.data;
    }

    const inFlight = pending.get(cacheKey);
    if (
      inFlight &&
      inFlight.size === resolved.size &&
      inFlight.mtimeMs === resolved.mtimeMs
    ) {
      return inFlight.promise;
    }

    const promise = (async () => {
      try {
        const raw = await loadRaw();
        const data = new Blob([await compress(encoding, raw)]);
        touch(cacheKey, {
          size: resolved.size,
          mtimeMs: resolved.mtimeMs,
          data,
        });
        return data;
      } catch {
        return null;
      }
    })();

    const entry: PendingCompression = {
      size: resolved.size,
      mtimeMs: resolved.mtimeMs,
      promise,
    };
    pending.set(cacheKey, entry);
    // Only drop our own entry: a newer version may have replaced it.
    promise.finally(() => {
      if (pending.get(cacheKey) === entry) pending.delete(cacheKey);
    });
    return promise;
  };

  // The byte budget above only bounds *how much* a stale entry can cost,
  // not *whether* one lingers -- a path that's deleted (e.g. a bundler's
  // content-hashed output on rebuild) is never requested again, so its
  // entry is never naturally replaced or evicted. Watch mode already knows
  // a change happened; the caller wires this into that same signal so
  // deleted paths' compressed bytes don't outlive the file.
  function invalidate(): void {
    cache.clear();
    bytes = 0;
    pending.clear();
  }

  return { getCompressed, invalidate, bytes: () => bytes };
}

async function tryCompress(
  getCompressed: GetCompressed,
  encoding: CompressionEncoding,
  headers: Record<string, string>,
  cacheKey: { key: string; size: number; mtimeMs: number },
  loadRaw: () => Promise<Uint8Array<ArrayBuffer>>,
): Promise<Response | null> {
  const compressed = await getCompressed(cacheKey, encoding, loadRaw);
  if (!compressed) return null;
  headers["Content-Encoding"] = encoding;
  headers["Content-Length"] = String(compressed.size);
  headers.ETag = weaken(headers.ETag ?? "");
  delete headers["Accept-Ranges"];
  headers.Vary = "Accept-Encoding";
  return new Response(compressed, { status: 200, headers });
}

async function serveFile(
  getCompressed: GetCompressed,
  copies: CopiesCache,
  req: Request,
  pathname: string,
  resolved: ResolvedFile,
  opts: Options,
  forceHtmlCache = false,
): Promise<Response> {
  const { path, file, size, mtimeMs } = resolved;
  const type = contentType(file, path);
  const htmlish = forceHtmlCache || isHtml(type);
  // --cache keeps for good only a file a rebuild renames; HTML, and
  // anything changed in place, revalidates against its ETag.
  const immutable =
    opts.cache && !opts.watch && !htmlish && hasContentHash(pathname);
  // Injected HTML must not share the raw-file ETag or a later non-watch
  // run will 304 the old body (still requesting /__live.js).
  const etag = makeEtag(size, mtimeMs, opts.watch && htmlish ? "-live" : "");
  const compressible = opts.compress && isCompressible(type);
  const liveHtml = opts.watch && htmlish;
  // perf[handle: cache hit (identity)]: each header is read once, since
  // reading Accept-Encoding and Range again for the copies cost 1.3K
  // instructions a request, 41.2K to 42.5K.
  const accepted = compressible ? req.headers.get("Accept-Encoding") : null;
  const rangeHeader = req.headers.get("Range");
  const encoding =
    accepted && (liveHtml || size < 2_000_000) ? pickCoding(accepted) : null;

  // A copy the build compressed goes first, at any size, since sending
  // it costs no CPU. A range counts the file's own bytes, so it gets the
  // file, and a live page's injected script isn't in any copy.
  const found =
    accepted && !liveHtml && !rangeHeader
      ? (copies.held(path, size, mtimeMs) ??
        (await copies.read(path, size, mtimeMs)))
      : undefined;
  const copy = accepted && found?.length ? pickCopy(accepted, found) : null;
  if (copy) {
    // Strong, since a copy's bytes are the same on every request, unlike
    // a body compressed on the fly.
    const copyEtag = makeEtag(size, mtimeMs, `-${copy.coding}`);
    const headers = baseHeaders(copyEtag, immutable, mtimeMs);
    headers.Vary = "Accept-Encoding";
    if (isNotModified(req, copyEtag, mtimeMs)) {
      return new Response(null, { status: 304, headers });
    }
    headers["Content-Type"] = type;
    headers["Content-Encoding"] = copy.coding;
    headers["Content-Length"] = String(copy.size);
    return new Response(Bun.file(copy.path), { status: 200, headers });
  }

  if (isNotModified(req, etag, mtimeMs)) {
    const notModifiedHeaders = baseHeaders(etag, immutable, mtimeMs);
    if (compressible) notModifiedHeaders.Vary = "Accept-Encoding";
    if (encoding) notModifiedHeaders.ETag = weaken(etag);
    return new Response(null, {
      status: 304,
      headers: notModifiedHeaders,
    });
  }

  const headers = baseHeaders(etag, immutable, mtimeMs);
  headers["Content-Type"] = type;
  headers["Accept-Ranges"] = "bytes";
  if (compressible) headers.Vary = "Accept-Encoding";

  const range =
    rangeHeader && ifRangeSatisfied(req, etag, mtimeMs) ? rangeHeader : null;
  if (range && req.method === "GET") {
    const parsed = parseRange(range, size);
    if (parsed === "invalid") {
      headers["Content-Range"] = `bytes */${size}`;
      return new Response(null, {
        status: 416,
        headers,
      });
    }
    if (parsed) {
      const { start, end } = parsed;
      const length = end - start + 1;
      headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
      headers["Content-Length"] = String(length);
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers,
      });
    }
  }

  // HEAD takes the same path as GET (finish() drops the body) so it
  // reports the same Content-Encoding and Content-Length a GET would.
  // Compressed output is cached, so a HEAD costs at most one compression.

  if (liveHtml) {
    if (encoding) {
      // NUL can't appear in a real path, so it safely namespaces the
      // live-injected variant from the raw-file cache entry below.
      const res = await tryCompress(
        getCompressed,
        encoding,
        headers,
        { key: `${path}\0live`, size, mtimeMs },
        async () => encoder.encode(injectLiveReload(await file.text())),
      );
      if (res) return res;
    }

    const html = injectLiveReload(await file.text());
    headers["Content-Length"] = String(Buffer.byteLength(html));
    return new Response(html, { status: 200, headers });
  }

  if (encoding) {
    const res = await tryCompress(
      getCompressed,
      encoding,
      headers,
      { key: path, size, mtimeMs },
      () => file.bytes(),
    );
    if (res) return res;
  }

  headers["Content-Length"] = String(size);
  return new Response(file, { status: 200, headers });
}

// Requests under load repeatedly hit the same handful of files, so the
// same mtimeMs recurs far more often than it changes; skip reformatting
// the date string when it hasn't.
let lastMtimeMs = Number.NaN;
let lastHttpDate = "";

function httpDate(mtimeMs: number): string {
  if (mtimeMs !== lastMtimeMs) {
    lastMtimeMs = mtimeMs;
    lastHttpDate = new Date(mtimeMs).toUTCString();
  }
  return lastHttpDate;
}

// perf[baseHeaders]: a plain object, not Headers: `new Headers()` and 3
// `set()` calls cost 153 ns against 5.7 ns for the object literal, and
// `new Response(..., {headers})` accepts either. Response still builds a
// real Headers instance from it.
export function baseHeaders(
  etag: string,
  immutable: boolean,
  mtimeMs: number,
): Record<string, string> {
  return {
    ETag: etag,
    "Last-Modified": httpDate(mtimeMs),
    "Cache-Control": immutable
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  };
}

export function parseRange(
  header: string,
  size: number,
): { start: number; end: number } | null | "invalid" {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;

  const startStr = m[1];
  const endStr = m[2];

  let start: number;
  let end: number;

  if (startStr === "" && endStr === "") return "invalid";

  if (startStr === "") {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? size - 1 : Number(endStr);
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end < start ||
    start >= size
  ) {
    return "invalid";
  }

  end = Math.min(end, size - 1);
  return { start, end };
}

function withCors(res: Response, opts: Options): Response {
  if (!opts.cors) return res;
  res.headers.set("Access-Control-Allow-Origin", "*");
  res.headers.set("Access-Control-Allow-Headers", "*");
  res.headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  return res;
}

function headify(method: string, res: Response): Response {
  if (method !== "HEAD") return res;
  return new Response(null, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}
