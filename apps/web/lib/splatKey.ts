// User intent: splats must load fast through a CDN (Cloudflare, 2026-12-15). A CDN can only cache a URL that never
// changes meaning, so every splat URL carries a content key in its path, and the blind vote booth gets an opaque
// secret-keyed id instead of the run id. One module owns both, for the routes, the run summaries and the vote slots.
import fs from "node:fs";
import path from "node:path";
import { createHash, createHmac } from "node:crypto";
import { SPLAT_DIR, SPLAT_ENTRY } from "./splatContract";

/** Size of every streamed LOD file, keyed by its path relative to splat/ (`lod/lod-meta.json`, `lod/0_0/means_l.webp`). */
function lodFileSizes(splatDir: string): Map<string, number> {
  const out = new Map<string, number>();
  const root = path.join(splatDir, "lod");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  const add = (dir: string, rel: string, files: fs.Dirent[]) => {
    for (const f of files) {
      if (!f.isFile()) continue;
      try {
        out.set(`${rel}/${f.name}`, fs.statSync(path.join(dir, f.name)).size);
      } catch {
        /* vanished mid-sync */
      }
    }
  };
  add(root, "lod", entries);
  for (const d of entries) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    try {
      add(dir, `lod/${d.name}`, fs.readdirSync(dir, { withFileTypes: true }));
    } catch {
      /* skip */
    }
  }
  return out;
}

/** Per-directory totals ("" = the lod/ root) of a per-file size map. */
function dirTotals(files: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [rel, size] of files) {
    const parts = rel.split("/");
    const dir = parts.length === 2 ? "" : parts[1];
    out[dir] = (out[dir] ?? 0) + size;
  }
  return out;
}

/**
 * Bytes of every streamed LOD file, keyed by its directory ("" = the lod/ root, i.e. lod-meta.json). The viewer
 * divides what it has received by these for the loading indicator, so the denominators are real, not guesses.
 */
export function lodSizes(splatDir: string): Record<string, number> {
  const files = lodFileSizes(splatDir);
  if (!files.size) {
    try {
      fs.readdirSync(path.join(splatDir, "lod"));
      return { "": 0 };
    } catch {
      return {};
    }
  }
  const totals = dirTotals(files);
  totals[""] ??= 0;
  return totals;
}

/** Every response on a keyed or blind-id URL: the CDN host is another origin than the page. */
export const SPLAT_CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  // The viewer's progress bar reads byte counts from Resource Timing, which are 0 cross-origin without this.
  "Timing-Allow-Origin": "*",
};

/** What a current keyed (or blind-id) splat response is served with: a year, shared caches allowed, readable cross-origin. */
export const SPLAT_IMMUTABLE_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "public, max-age=31536000, immutable",
  ...SPLAT_CORS_HEADERS,
};

const statOf = (p: string) => {
  try {
    const s = fs.statSync(p);
    return s.isFile() ? s : null;
  } catch {
    return null;
  }
};
const bytesOf = (p: string) => {
  try {
    return fs.readFileSync(p);
  } catch {
    return Buffer.alloc(0);
  }
};

type KeyEntry = { stamp: string; key: string; at: number; files: Map<string, number> };
// The stamp already covers lod-meta.json and views.json; the TTL only bounds a LOD rewrite that kept both unchanged.
const KEY_TTL_MS = 60 * 60 * 1000;
const keyCache = ((globalThis as Record<string, unknown>).__benchSplatKeys ??= new Map<string, KeyEntry>()) as Map<string, KeyEntry>;

/**
 * Content key of a run's served splat: everything the splat routes serve or derive from (the LOD entry, every LOD
 * file's size, views.json, the sky, the hero camera inputs). Derived from bytes and sizes only, never mtimes, so the
 * dev PC and the VPS agree and a re-sync with the same content keeps its cached URLs. Null when there is no splat.
 * Stat-stamped and cached, so a request costs a few stats.
 */
export function splatContentKey(splatDir: string, now: number = Date.now()): string | null {
  const meta = statOf(path.join(splatDir, ...SPLAT_ENTRY.split("/")));
  if (!meta) return null;
  const runDir = path.dirname(splatDir);
  const files = [
    path.join(splatDir, "views.json"),
    path.join(splatDir, "sky_equirect.png"),
    path.join(runDir, "renders", "camera.json"),
    path.join(runDir, "scene.glb"),
    // heroCameraForSplat takes the frame's aspect from the hero render.
    path.join(runDir, "renders", "hero.png"),
  ];
  const stats = files.map(statOf);
  const stamp = [meta, ...stats].map((s) => (s ? `${s.size}:${s.mtimeMs}` : "-")).join("|");
  const hit = keyCache.get(splatDir);
  if (hit && hit.stamp === stamp && now - hit.at < KEY_TTL_MS) return hit.key;
  const lod = lodFileSizes(splatDir);
  const h = createHash("sha256").update("splat-key-v1\0");
  h.update(bytesOf(path.join(splatDir, ...SPLAT_ENTRY.split("/")))).update("\0");
  h.update(bytesOf(files[0])).update("\0");
  h.update(JSON.stringify(lodSizes(splatDir))).update("\0");
  h.update(JSON.stringify([...lod].sort(([a], [b]) => (a < b ? -1 : 1)))).update("\0");
  h.update(String(stats[1]?.size ?? -1)).update("\0");
  h.update(bytesOf(files[2])).update("\0");
  h.update(String(stats[3]?.size ?? -1)).update("\0");
  h.update(String(stats[4]?.size ?? -1));
  const key = h.digest("hex").slice(0, 16);
  keyCache.set(splatDir, { stamp, key, at: now, files: lod });
  return key;
}

/**
 * Is the LOD file `rel` (relative to splat/) still the size it had when the current key was computed? A file being
 * rewritten in place by a sync is shorter until it is done, and must never go out under an immutable URL: a CDN
 * would keep the partial bytes for a year. Non-LOD paths are covered by the key's stamp already (true).
 */
export function lodFileMatchesKey(splatDir: string, rel: string): boolean {
  if (!rel.startsWith("lod/")) return true;
  const want = keyCache.get(splatDir)?.files.get(rel);
  if (want === undefined) return false;
  return statOf(path.join(splatDir, ...rel.split("/")))?.size === want;
}

/** Secret for blind splat ids; unset = the vote booth keeps its per-pair tokens (never cached, never on the CDN). */
const blindSecret = () => process.env.BENCH_ASSET_SECRET?.trim() || "";

const BLIND_ID_RE = /^b[0-9a-f]{32}$/;
export const isBlindSplatId = (s: string) => BLIND_ID_RE.test(s);

/**
 * Opaque, cacheable id for a run's splat in the vote booth: an HMAC of run id + content key under a server secret, so
 * it shares nothing with the public URL (neither the run id nor the public key) and changes when the splat does.
 * Null without a secret or a splat.
 */
export function blindSplatId(runId: string, key: string | null): string | null {
  const secret = blindSecret();
  if (!secret || !key) return null;
  return "b" + createHmac("sha256", secret).update(`splat:${runId}:${key}`).digest("hex").slice(0, 32);
}

type BlindIndex = { secret: string; root: string; at: number; ids: Map<string, string> };
const REBUILD_MIN_MS = 30 * 1000;
const blindState = ((globalThis as Record<string, unknown>).__benchBlindSplat ??= { index: null as BlindIndex | null }) as {
  index: BlindIndex | null;
};

function buildIndex(root: string, secret: string, now: number): BlindIndex {
  const ids = new Map<string, string>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    /* no runs */
  }
  for (const run of names) {
    const id = blindSplatId(run, splatContentKey(path.join(root, run, SPLAT_DIR), now));
    if (id) ids.set(id, run);
  }
  return { secret, root, at: now, ids };
}

/**
 * The run behind a blind splat id among the runs directly under `root` (the vote pool), or null. A miss rebuilds the
 * index at most every 30 s, so a new or re-trained splat is found without letting junk ids force full scans.
 */
export function resolveBlindSplat(id: string, root: string, now: number = Date.now()): string | null {
  const secret = blindSecret();
  if (!secret || !isBlindSplatId(id)) return null;
  let idx = blindState.index;
  if (!idx || idx.secret !== secret || idx.root !== root) idx = blindState.index = buildIndex(root, secret, now);
  let run = idx.ids.get(id);
  if (!run && now - idx.at >= REBUILD_MIN_MS) {
    idx = blindState.index = buildIndex(root, secret, now);
    run = idx.ids.get(id);
  }
  if (!run) return null;
  // The id must still name the current content: a stale id is a miss, never a different splat under an immutable URL.
  return blindSplatId(run, splatContentKey(path.join(root, run, SPLAT_DIR), now)) === id ? run : null;
}

/** Test hook: forget cached keys and the blind index. */
export function resetSplatKeyCaches(): void {
  keyCache.clear();
  blindState.index = null;
}
