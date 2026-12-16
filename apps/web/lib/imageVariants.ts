import "server-only";
import sharp from "sharp";
import { createHash } from "node:crypto";
import { promises as fs, statSync } from "node:fs";

import type { ImageWidth } from "./imageUrl";

type Variant = { bytes: Buffer; etag: string };
/** What an image request may ask for: a resize width (with its WebP quality) or the full-size sky re-encode. */
const QUALITY: Record<ImageWidth, number> = { 160: 90, 320: 85, 640: 75, 960: 90, 1280: 80 };
type Spec = { tag: string; width?: number; quality: number; limitInputPixels: number };
type State = { cache: Map<string, Variant>; pending: Map<string, Promise<Variant>>; bytes: number; active: number; queue: (() => void)[] };
const state = ((globalThis as Record<string, unknown>).__benchImages ??= {
  cache: new Map(), pending: new Map(), bytes: 0, active: 0, queue: [],
}) as State;
const BUDGET = 64 * 1024 * 1024;

/** Runs `fn` in one of the two encoder slots shared by every WebP encode (variants, sky, LQIP). */
async function inEncoderSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (state.active >= 2) await new Promise<void>(resolve => state.queue.push(resolve));
  else state.active++;
  try {
    return await fn();
  } finally {
    const next = state.queue.shift();
    if (next) next(); else state.active--;
  }
}

/** Key by source file version, not the per-visitor blind token. Two encodes at
 * once, coalesced misses, bounded queue and 64 MiB LRU keep launch spikes from
 * spawning thousands of decoders. Originals are never modified. */
export function serveImageVariant(file: string, width: ImageWidth, req: Request): Promise<Response> {
  return serveWebp(file, { tag: String(width), width, quality: QUALITY[width], limitInputPixels: 25_000_000 }, req);
}

/**
 * The splat sky: a Blender equirect render (4096x2048, mostly a smooth gradient) re-encoded at full size as WebP.
 * 6 MB of PNG becomes ~15 KB. Generated on first request from the PNG already on disk and cached by file version,
 * so runs that were published or synced before this existed get it with no re-run. `blind` drops the validators.
 */
export function serveSkyWebp(file: string, req: Request, opts: { blind?: boolean; headers?: Record<string, string> } = {}): Promise<Response> {
  return serveWebp(file, { tag: "sky", quality: 85, limitInputPixels: 64_000_000 }, req, opts);
}

async function serveWebp(file: string, spec: Spec, req: Request, opts: { blind?: boolean; headers?: Record<string, string> } = {}): Promise<Response> {
  const stat = await fs.stat(file);
  if (!stat.isFile()) return new Response("Not found", { status: 404 });
  const key = `${file}:${stat.size}:${stat.mtimeMs}:${spec.tag}`;
  let result = state.cache.get(key);
  if (result) { state.cache.delete(key); state.cache.set(key, result); }
  else {
    let pending = state.pending.get(key);
    if (!pending) {
      if (state.pending.size >= 128) return new Response("Image processing busy", { status: 503, headers: { "Retry-After": "2", "Cache-Control": "no-store" } });
      pending = inEncoderSlot(async () => {
        let img = sharp(file, { limitInputPixels: spec.limitInputPixels }).rotate();
        if (spec.width) img = img.resize({ width: spec.width, withoutEnlargement: true });
        const bytes = await img.webp({ quality: spec.quality }).toBuffer();
        const variant = { bytes, etag: `"${createHash("sha256").update(bytes).digest("hex")}"` };
        while (state.bytes + bytes.length > BUDGET && state.cache.size) {
          const oldest = state.cache.keys().next().value!;
          state.bytes -= state.cache.get(oldest)!.bytes.length; state.cache.delete(oldest);
        }
        if (bytes.length <= BUDGET) { state.cache.set(key, variant); state.bytes += bytes.length; }
        return variant;
      });
      state.pending.set(key, pending);
      void pending.finally(() => state.pending.delete(key)).catch(() => {});
    }
    result = await pending;
  }
  // Blind tokens: no validator (a content hash must not tie two sightings of a run together), 10 min private cache.
  const headers: Record<string, string> = {
    ...(opts.blind
      ? { "Content-Type": "image/webp", "Cache-Control": "private, max-age=600" }
      : { "Content-Type": "image/webp", "Cache-Control": "private, max-age=60, must-revalidate", "ETag": result.etag }),
    ...opts.headers,
  };
  if (!opts.blind && req.headers.get("if-none-match")?.split(",").some(tag => tag.trim() === result!.etag || tag.trim() === "*")) return new Response(null, { status: 304, headers });
  return new Response(req.method === "HEAD" ? null : new Uint8Array(result.bytes), { headers: { ...headers, "Content-Length": String(result.bytes.length) } });
}

// ---- poster LQIP: a ~200 byte inline WebP so the poster's first frame paints with the HTML ----
const LQIP_WIDTH = 24;
const lqipCache = new Map<string, string>();
const lqipPending = new Map<string, Promise<string | null>>();
const lqipKey = (file: string) => {
  try {
    const s = statSync(file);
    return s.isFile() ? `${file}:${s.size}:${s.mtimeMs}` : null;
  } catch {
    return null;
  }
};

/** data: URI of a 24 px WebP of `file`, or null when it cannot be made. Cached by file version. */
export async function posterLqip(file: string): Promise<string | null> {
  const key = lqipKey(file);
  if (!key) return null;
  const hit = lqipCache.get(key);
  if (hit) return hit;
  let p = lqipPending.get(key);
  if (!p) {
    p = inEncoderSlot(() => sharp(file, { limitInputPixels: 50_000_000 }).rotate().resize({ width: LQIP_WIDTH }).webp({ quality: 40 }).toBuffer())
      .then((b) => {
        const uri = `data:image/webp;base64,${b.toString("base64")}`;
        if (lqipCache.size > 512) lqipCache.delete(lqipCache.keys().next().value!);
        lqipCache.set(key, uri);
        return uri;
      })
      .catch(() => null)
      .finally(() => lqipPending.delete(key));
    lqipPending.set(key, p);
  }
  return p;
}

/**
 * Sync read for code that cannot await (the blind vote booth builds its pair synchronously): the cached LQIP, and
 * a background encode on a miss so the next deal has it. The first visitor of a run after a restart gets none.
 */
export function peekPosterLqip(file: string): string | null {
  const key = lqipKey(file);
  if (!key) return null;
  const hit = lqipCache.get(key);
  if (!hit) void posterLqip(file);
  return hit ?? null;
}
