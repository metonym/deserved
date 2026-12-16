// Copies a build compressed ahead of time, `page.html.br` beside
// `page.html`, sent in place of compressing on every request: no CPU
// per response, at the highest levels, too slow for a first request.

export type Coding = "br" | "zstd" | "gzip";

// Best first, since a client that weighs codings alike gets the first:
// on two built sites brotli 5 came out 10 to 11.5% smaller than zstd 3,
// and zstd 3 within 5% of gzip's size at 2.7 times its speed.
export const CODINGS: readonly Coding[] = ["br", "zstd", "gzip"];

export const EXTENSION: Record<Coding, string> = {
  br: ".br",
  zstd: ".zst",
  gzip: ".gz",
};

type Copy = { coding: Coding; path: string; size: number };

type Accepted = { weights: Map<string, number>; coding: Coding | null };

// A few header values make up nearly every request, so each is parsed
// once; the cap keeps a client sending a new one per request from growing
// the map.
const parsed = new Map<string, Accepted>();
const PARSED_MAX = 64;

// compat: `x-gzip` is gzip's old name, so a client naming it takes gzip,
// and `*` weighs every coding the header doesn't name (RFC 9110 §12.5.3).
const weightOf = (w: Map<string, number>, coding: Coding): number =>
  w.get(coding) ??
  (coding === "gzip" ? w.get("x-gzip") : undefined) ??
  w.get("*") ??
  0;

// Each coding's weight (RFC 9110 §12.5.3): one that doesn't parse counts
// as 1, and a coding listed twice keeps its best. The coding to compress
// with is the one weighed highest, and of those weighed alike, the first
// in CODINGS, since it's the smallest.
function accepted(header: string): Accepted {
  const had = parsed.get(header);
  if (had) return had;
  const weights = new Map<string, number>();
  for (const part of header.split(",")) {
    const [name = "", ...params] = part.split(";");
    const token = name.trim().toLowerCase();
    if (!token) continue;
    let q = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([\d.]+)\s*$/i.exec(p);
      if (m) q = Math.min(1, Number(m[1]) || 0);
    }
    weights.set(token, Math.max(q, weights.get(token) ?? 0));
  }
  let coding: Coding | null = null;
  let top = 0;
  for (const c of CODINGS) {
    const q = weightOf(weights, c);
    if (q > top) {
      coding = c;
      top = q;
    }
  }
  const out = { weights, coding };
  if (parsed.size >= PARSED_MAX) parsed.clear();
  parsed.set(header, out);
  return out;
}

// Of the copies the client weighs highest, the smallest: a browser weighs
// br, zstd and gzip alike, so it gets whichever the build made smallest.
// `q=0` refuses a coding.
export function pickCopy(header: string, copies: readonly Copy[]): Copy | null {
  const w = accepted(header).weights;
  let best: Copy | null = null;
  let top = 0;
  for (const copy of copies) {
    const q = weightOf(w, copy.coding);
    if (q > top || (q > 0 && q === top && best && copy.size < best.size)) {
      best = copy;
      top = q;
    }
  }
  return best;
}

// The coding to compress a response with, so a browser gets brotli; null
// when the client refuses all three, or names none.
// perf[handle: cache hit (browser)]: chosen once per header value, since
// weighing each coding on every request cost 48.2K instructions,
// not 46.0K.
export const pickCoding = (header: string): Coding | null =>
  accepted(header).coding;

// `gzip -k` and `zstd -k` give a copy its file's mtime, but only to the
// microsecond or the second, so a copy counts as older only by a whole
// second: one from the same second is the same build's.
export const olderBySeconds = (copyMs: number, fileMs: number): boolean =>
  Math.floor(copyMs / 1000) < Math.floor(fileMs / 1000);

type Held = { size: number; mtimeMs: number; copies: readonly Copy[] };

// A file's copies, looked up on its first request and again when its
// size or mtime changes, as a rebuild changes both. A copy older than its
// file is left out: it was compressed from an earlier build. At most
// `max` files are held, the one read longest ago dropped first, since a
// hit then costs one lookup and moves nothing. `held` answers a hit
// without an `await`, which cost the request path about 2.8K
// instructions; `read` looks the copies up.
export type CopiesCache = {
  held(
    path: string,
    size: number,
    mtimeMs: number,
  ): readonly Copy[] | undefined;
  read(path: string, size: number, mtimeMs: number): Promise<readonly Copy[]>;
  invalidate(): void;
};

export function createCopiesCache(max = 1024): CopiesCache {
  const held = new Map<string, Held>();

  function heldCopies(
    path: string,
    size: number,
    mtimeMs: number,
  ): readonly Copy[] | undefined {
    const had = held.get(path);
    return had?.size === size && had.mtimeMs === mtimeMs
      ? had.copies
      : undefined;
  }

  async function read(
    path: string,
    size: number,
    mtimeMs: number,
  ): Promise<readonly Copy[]> {
    const copies: Copy[] = [];
    for (const coding of CODINGS) {
      const copyPath = path + EXTENSION[coding];
      const file = Bun.file(copyPath);
      // A missing copy throws; it's the common case, so it isn't logged.
      const stat = await file.stat().catch(() => null);
      if (stat?.isFile() && !olderBySeconds(stat.mtimeMs, mtimeMs)) {
        copies.push({ coding, path: copyPath, size: stat.size });
      }
    }
    held.delete(path);
    held.set(path, { size, mtimeMs, copies });
    for (const key of held.keys()) {
      if (held.size <= max) break;
      held.delete(key);
    }
    return copies;
  }

  return { held: heldCopies, read, invalidate: () => held.clear() };
}
