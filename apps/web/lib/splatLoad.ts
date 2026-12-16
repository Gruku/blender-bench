// User intent: the SPLAT viewer tells the user what it is waiting for in two honest stages, PREVIEW (the first
// renderable level) and FULL QUALITY (every streamed level), from real counters: bytes the browser has finished
// receiving per LOD directory divided by the file sizes the server reported, never a timer. Pure so it is tested
// without a GPU; splatEngine.ts feeds it.

/** Bytes per LOD directory ("" = lod/lod-meta.json), as served in views.json `lod_sizes`. */
export type LodSizes = Record<string, number>;

export type LodMetaInfo = {
  /** Chunk files in the order lod-meta.json lists them. That order is NOT by level: real trees list [0_0, 2_0, 1_0, 3_0]. */
  files: string[];
  /** Directory of each file ("3_0/meta.json" -> "3_0"). */
  dirs: string[];
  /**
   * Directory of the coarsest level (highest leading N of "N_k"), the first one the loader draws and so what PREVIEW
   * waits for. Falls back to the first listed directory when none is named that way.
   */
  previewDir: string;
};

/** Leading level number of an "N_k" chunk directory, or -1. */
const levelOf = (dir: string) => {
  const m = /^(\d+)_/.exec(dir);
  return m ? Number(m[1]) : -1;
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The `filenames` list of lod-meta.json, or null when unusable. */
export function parseLodMeta(raw: unknown): LodMetaInfo | null {
  if (!isRecord(raw) || !Array.isArray(raw.filenames)) return null;
  const files = raw.filenames.filter((f): f is string => typeof f === "string" && f.length > 0);
  if (files.length === 0) return null;
  const dirs = files.map((f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : ""));
  let previewDir = dirs[0];
  for (const d of dirs) if (levelOf(d) > levelOf(previewDir)) previewDir = d;
  return { files, dirs, previewDir };
}

/** `lod_sizes` of the projected views.json, or null when absent or malformed. */
export function parseLodSizes(raw: unknown): LodSizes | null {
  const sizes = isRecord(raw) && isRecord(raw.lod_sizes) ? raw.lod_sizes : null;
  if (!sizes) return null;
  const out: LodSizes = {};
  for (const [k, v] of Object.entries(sizes)) if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  return Object.keys(out).length ? out : null;
}

/**
 * Directory a finished LOD request belongs to, or null for anything that is not under `lodBase`. `lodBase` is the
 * absolute URL of the lod/ directory with its trailing slash; a request for lod-meta.json itself maps to "".
 */
export function lodDirOf(url: string, lodBase: string): string | null {
  if (!url.startsWith(lodBase)) return null;
  const rel = url.slice(lodBase.length).split(/[?#]/)[0];
  if (!rel) return null;
  return rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
}

/** Add one finished request's body bytes to the per-directory tally; unrelated URLs are ignored. */
export function tally(received: Record<string, number>, url: string, lodBase: string, bytes: number): boolean {
  const dir = lodDirOf(url, lodBase);
  if (dir === null || !(bytes >= 0)) return false;
  received[dir] = (received[dir] ?? 0) + bytes;
  return true;
}

export type LoadPhase = "preview" | "full" | "done";

export type LoadProgress = {
  phase: LoadPhase;
  /** 0..1 toward the first renderable level; 1 once it is drawn. */
  preview: number;
  /** 0..1 toward every level; 1 once all requested levels are in. */
  full: number;
  receivedBytes: number;
  /** Total bytes of the LOD tree when the server told us, else null. */
  totalBytes: number | null;
  /** False while the denominators are unknown (the bars then show no percentage). */
  measurable: boolean;
};

export type LoadInput = {
  received: Record<string, number>;
  sizes: LodSizes | null;
  meta: LodMetaInfo | null;
  firstReady: boolean;
  full: boolean;
};

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
/** Held below 1 until the loader itself says a stage is complete: bytes can finish a moment before the draw does. */
const HOLD = 0.98;

export function computeProgress(i: LoadInput): LoadProgress {
  const receivedBytes = Object.values(i.received).reduce((a, b) => a + b, 0);
  const totalBytes = i.sizes ? Object.values(i.sizes).reduce((a, b) => a + b, 0) : null;
  const measurable = !!i.sizes && totalBytes !== null && totalBytes > 0;
  const firstDir = i.meta?.previewDir;
  let preview = 0;
  if (i.firstReady) preview = 1;
  else if (measurable && firstDir !== undefined) {
    const need = (i.sizes![firstDir] ?? 0) + (i.sizes![""] ?? 0);
    const have = (i.received[firstDir] ?? 0) + (i.received[""] ?? 0);
    preview = need > 0 ? Math.min(HOLD, clamp01(have / need)) : 0;
  }
  let full = 0;
  if (i.full) full = 1;
  else if (measurable) full = Math.min(HOLD, clamp01(receivedBytes / totalBytes!));
  return {
    phase: i.full ? "done" : i.firstReady ? "full" : "preview",
    preview, full, receivedBytes, totalBytes: measurable ? totalBytes : null, measurable,
  };
}

export const mb = (bytes: number) => (bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0);
