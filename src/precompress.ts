// --precompress: writes the copies precompressed.ts serves, once, at the
// highest levels, which take too long for a first request but cost
// nothing once written. A copy is fresh by the rule the server reads it
// by, so a start after the first writes only what a rebuild changed.

import {
  type Dirent,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, relative } from "node:path";
import { brotliCompress, constants, gzip } from "node:zlib";

import { mapLimit } from "./bounded";
import { contentType, isCompressible } from "./handlers";
import {
  type Coding,
  CODINGS,
  EXTENSION,
  olderBySeconds,
} from "./precompressed";

/** What a run of `precompress()` found and wrote. */
export type PrecompressResult = {
  /** Every file under the root it looked at. */
  scanned: number;
  /** Of those, the text files big enough to gain from a copy. */
  files: number;
  /** Copies written, each beside its file. */
  written: number;
  /** Copies already there and not older than their file, left alone. */
  fresh: number;
  /** One line per copy that couldn't be written: its path, the reason. */
  errors: string[];
};

// A smaller file gets no copy, since its copy would save a few hundred
// bytes at best.
const MIN_SIZE = 1024;
// A copy saving less than this share of its file isn't written, so a
// file that's already compressed, or random, gets none.
const MIN_SAVING = 0.05;
// The compressions run on Bun's thread pool, so the bound keeps a large
// site from taking every core of a machine others share.
const CONCURRENCY = 4;

// The highest levels, since they're paid once: brotli 11 came out 8 to
// 9.4% smaller than brotli 5 on two built sites, at 18 to 25 times
// the time.
function compressFully(
  coding: Coding,
  raw: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> {
  if (coding === "zstd") return Bun.zstdCompress(raw, { level: 19 });
  return new Promise((done, fail) => {
    const callback = (err: Error | null, out: Buffer) => {
      if (err) fail(err);
      else done(out);
    };
    if (coding === "br") {
      const params = {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      };
      brotliCompress(raw, { params }, callback);
    } else {
      gzip(raw, { level: 9 }, callback);
    }
  });
}

type Found = { path: string; size: number; mtimeMs: number };

// A copy beside its file, `page.html.br` beside `page.html`, so a second
// run counts the same files as the first.
function isCopy(name: string, names: ReadonlySet<string>): boolean {
  const dot = name.lastIndexOf(".");
  return (
    dot > 0 &&
    COPY_EXTENSIONS.has(name.slice(dot)) &&
    names.has(name.slice(0, dot))
  );
}

const COPY_EXTENSIONS = new Set(Object.values(EXTENSION));

// Dotfiles and node_modules are skipped, as the server never sends the
// one and a watch ignores the other; symlinks aren't followed, so no copy
// lands outside the root.
function walk(dir: string, out: Found[], seen: { files: number }): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    // A folder it can't read is a folder the server can't send.
    return;
  }
  const names = new Set(entries.map((entry) => entry.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(path, out, seen);
      continue;
    }
    if (!entry.isFile() || isCopy(entry.name, names)) continue;
    seen.files++;
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat || stat.size < MIN_SIZE) continue;
    if (!isCompressible(contentType(Bun.file(path), path))) continue;
    out.push({ path, size: stat.size, mtimeMs: stat.mtimeMs });
  }
}

// The rule the server reads a copy by, so the two never disagree.
function statFresh(copy: string, fileMs: number): boolean {
  const stat = statSync(copy, { throwIfNoEntry: false });
  return stat?.isFile() === true && !olderBySeconds(stat.mtimeMs, fileMs);
}

type FileResult = { written: number; fresh: number; errors: string[] };

async function precompressFile(root: string, file: Found): Promise<FileResult> {
  const result: FileResult = { written: 0, fresh: 0, errors: [] };
  const stale: Coding[] = [];
  for (const coding of CODINGS) {
    if (statFresh(file.path + EXTENSION[coding], file.mtimeMs)) result.fresh++;
    else stale.push(coding);
  }
  if (stale.length === 0) return result;
  let raw: Uint8Array<ArrayBuffer> | undefined;
  for (const coding of stale) {
    const copy = file.path + EXTENSION[coding];
    // Written beside the copy, then renamed over it, so a server reading
    // the folder meanwhile never sends half a copy.
    const temp = `${copy}.${process.pid}.tmp`;
    try {
      raw ??= await Bun.file(file.path).bytes();
      const out = await compressFully(coding, raw);
      if (out.length > raw.length * (1 - MIN_SAVING)) continue;
      await Bun.write(temp, out);
      renameSync(temp, copy);
      result.written++;
    } catch (err) {
      rmSync(temp, { force: true });
      const reason = err instanceof Error ? err.message : String(err);
      result.errors.push(`${relative(root, copy)}: ${reason}`);
    }
  }
  return result;
}

// A brotli, zstd and gzip copy beside each text file under `root`, one
// file's three in turn, so at most CONCURRENCY files are read at once.
export async function writeCopies(root: string): Promise<PrecompressResult> {
  const found: Found[] = [];
  const seen = { files: 0 };
  walk(root, found, seen);
  const results = await mapLimit(found, CONCURRENCY, (file) =>
    precompressFile(root, file),
  );
  const total: PrecompressResult = {
    scanned: seen.files,
    files: found.length,
    written: 0,
    fresh: 0,
    errors: [],
  };
  for (const r of results) {
    total.written += r.written;
    total.fresh += r.fresh;
    total.errors.push(...r.errors);
  }
  return total;
}
