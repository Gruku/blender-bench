// User intent: serve published transcripts through the public redaction without paying its CPU on every
// request — the redacted copy of a run file is made once per (file version, rules, terms), shared by
// concurrent requests, kept on disk under an LRU byte cap, and served with a Content-Length from then on.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { once } from "node:events";
import { Readable } from "node:stream";
import type { Env } from "./redact";

const DEFAULT_CAP_MB = 2048;
/** A .partial untouched this long belongs to a generation that died (a live one writes continuously). */
const STALE_PARTIAL_MS = 15 * 60 * 1000;

/** Where redacted copies live (BENCH_REDACT_CACHE_DIR, else the OS temp dir) — never the read-only runs mount. */
export function redactCacheDir(env: Env = process.env): string {
  return env.BENCH_REDACT_CACHE_DIR || path.join(os.tmpdir(), "bench-redacted");
}

/** Byte cap for the whole cache (BENCH_REDACT_CACHE_MB; 0 turns caching off). */
export function redactCacheCap(env: Env = process.env): number {
  const mb = Number(env.BENCH_REDACT_CACHE_MB ?? DEFAULT_CAP_MB);
  return Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 0;
}

const inflight = new Map<string, Promise<string | null>>();
/** Copies being read right now (path -> open readers): eviction never deletes them. */
const pinned = new Map<string, number>();
/** Bytes promised to generations still writing, per cache dir: the cap counts them before they land. */
const reserved = new Map<string, number>();
const swept = new Set<string>();

function pin(file: string): void {
  pinned.set(file, (pinned.get(file) ?? 0) + 1);
}

function unpin(file: string): void {
  const left = (pinned.get(file) ?? 1) - 1;
  if (left > 0) pinned.set(file, left);
  else pinned.delete(file);
}

/** Once per process and dir: delete .partial files a crashed or killed generation left behind. */
export function sweepStalePartials(dir: string, now: number = Date.now()): void {
  if (swept.has(dir)) return;
  swept.add(dir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".partial")) continue;
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > STALE_PARTIAL_MS) fs.rmSync(file, { force: true });
    } catch {
      // gone already, or still open elsewhere
    }
  }
}

/** Write transform(line) + "\n" for every line of src into dest, atomically (tmp + rename). */
async function generate(src: string, dest: string, transform: (line: string) => string): Promise<void> {
  const tmp = dest + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".partial";
  const out = fs.createWriteStream(tmp, { encoding: "utf8" });
  const lines = readline.createInterface({ input: fs.createReadStream(src, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!out.write(transform(line) + "\n")) await once(out, "drain");
    }
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
    fs.renameSync(tmp, dest);
  } catch (error) {
    lines.close();
    out.destroy();
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Drop the least recently used copies until the cache, plus 'extra' bytes about to be written, fits 'cap'
 * (a hit refreshes a copy's mtime). In-flight .partial files count toward the total; copies being read
 * (pinned) and 'keep' are never deleted. True when it fits afterwards.
 */
export function evictToCap(dir: string, cap: number, extra = 0, keep: ReadonlySet<string> = new Set()): boolean {
  let entries: { file: string; size: number; mtime: number; partial: boolean }[];
  try {
    entries = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl") || name.endsWith(".partial")).flatMap((name) => {
      try {
        const st = fs.statSync(path.join(dir, name));
        return [{ file: path.join(dir, name), size: st.size, mtime: st.mtimeMs, partial: name.endsWith(".partial") }];
      } catch {
        return [];
      }
    });
  } catch {
    return extra <= cap;
  }
  let total = extra + entries.reduce((sum, e) => sum + e.size, 0);
  for (const entry of entries.filter((e) => !e.partial).sort((a, b) => a.mtime - b.mtime)) {
    if (total <= cap) break;
    if (pinned.has(entry.file) || keep.has(entry.file)) continue;
    try {
      fs.rmSync(entry.file, { force: true });
      total -= entry.size;
    } catch {
      // still open on Windows: leave it for the next pass
    }
  }
  return total <= cap;
}

/**
 * The path of src's redacted copy, made on first use; null when caching is off, the file is bigger than the
 * cap, the cache cannot make room, or the copy could not be written (the caller then streams the redaction
 * directly). 'salt' must change whenever the output would (rules fingerprint, server terms). The path may be
 * evicted by the time the caller opens it: use openRedactedCopy, which pins and retries.
 */
export async function redactedCopy(
  src: string,
  transform: (line: string) => string,
  salt: string,
  env: Env = process.env,
): Promise<string | null> {
  const cap = redactCacheCap(env);
  if (!cap) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(src);
  } catch {
    return null;
  }
  if (stat.size > cap) return null;
  const dir = redactCacheDir(env);
  sweepStalePartials(dir);
  const key = crypto.createHash("sha256").update([path.resolve(src), stat.size, stat.mtimeMs, salt].join("\n")).digest("hex");
  const dest = path.join(dir, key + ".jsonl");
  try {
    const now = new Date();
    fs.utimesSync(dest, now, now);
    return dest;
  } catch {
    // not cached yet
  }
  let pending = inflight.get(key);
  if (!pending) {
    pending = (async () => {
      // Redaction output is about the size of its input: reserve that much before writing, so concurrent
      // generations cannot each fit under the cap and overflow it together.
      const ahead = reserved.get(dir) ?? 0;
      try {
        fs.mkdirSync(dir, { recursive: true });
        if (!evictToCap(dir, cap, ahead + stat.size)) return null;
        reserved.set(dir, ahead + stat.size);
        try {
          await generate(src, dest, transform);
        } finally {
          reserved.set(dir, Math.max(0, (reserved.get(dir) ?? 0) - stat.size));
        }
        evictToCap(dir, cap, reserved.get(dir) ?? 0, new Set([dest]));
        return fs.existsSync(dest) ? dest : null;
      } catch {
        return null;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, pending);
  }
  return pending;
}

export type OpenCopy = { body: ReadableStream<Uint8Array>; size: number };

/**
 * src's redacted copy opened for reading, pinned against eviction until the stream closes; null when there is
 * no copy to serve (stream the redaction directly instead). Opening happens in the same tick the path is
 * known, and a copy evicted in between is made again (once).
 */
export async function openRedactedCopy(
  src: string,
  transform: (line: string) => string,
  salt: string,
  env: Env = process.env,
): Promise<OpenCopy | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const file = await redactedCopy(src, transform, salt, env);
    if (!file) return null;
    pin(file);
    let fd: number;
    try {
      fd = fs.openSync(file, "r");
    } catch {
      unpin(file);
      continue;
    }
    const size = fs.fstatSync(fd).size;
    const stream = fs.createReadStream("", { fd, autoClose: true });
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        unpin(file);
      }
    };
    stream.once("close", release);
    stream.once("error", release);
    return { body: Readable.toWeb(stream) as ReadableStream<Uint8Array>, size };
  }
  return null;
}

/** Test hook: how many readers hold a copy. */
export function pinCount(file: string): number {
  return pinned.get(file) ?? 0;
}
