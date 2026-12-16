// User intent: one definition of which files under runs/<id>/splat/ may be served, synced from a runner and
// published, so the routes, run sync and deploy/publish-runs.sh cannot drift. model.ply and the training
// datasets are hundreds of MB and stay on the runner: nothing here ever admits them.
// Contract: docs/design/2026-11-19-splat-viewer-selection.md + the scene-loading-011 task brief.

export const SPLAT_DIR = "splat";
/** The streamed SOG LOD entry; a run offers the SPLAT view only when this file exists. */
export const SPLAT_ENTRY = "lod/lod-meta.json";

/**
 * The run files a splat job reads on the runner (scene.blend for the renders, metrics.json for the task and frame).
 * Seeding uploads exactly these, metrics.json last so the runner only sees a finished run once the rest is there.
 */
export const SPLAT_JOB_INPUTS = ["scene.blend", "metrics.json"] as const;
/** Sent when present: the runner's own blank-hero check (capture.run_hero_is_blank) reads this sidecar. */
export const SPLAT_JOB_OPTIONAL_INPUTS = ["renders/capture_result.json"] as const;

/** Files (and the lod/ tree) a published run carries. Keep in step with deploy/splat-publish-allowlist.txt. */
export const SPLAT_PUBLISH_PATHS = ["lod/", "views.json", "status.json", "sky_equirect.png"] as const;
/** Sync also carries train.json (a few hundred bytes) because the /dev/splats tracker reads it to show TRAINED. */
export const SPLAT_SYNC_PATHS = [...SPLAT_PUBLISH_PATHS, "train.json"] as const;
/** What the viewer routes serve: the LOD tree, the sanitized views, the sky. Never status.json/train.json. */
export const SPLAT_SERVED_PATHS = ["lod/", "views.json", "sky_equirect.png"] as const;
/**
 * Is this splat good enough for AUTO to open on? status.json's job stage is "done" and its quality verdict "ok" (the held-out
 * PSNR gate in train.json). Anything else can still be opened with the explicit SPLAT button, never by AUTO.
 */
export function splatAutoReady(status: unknown): boolean {
  const s = status as { stage?: unknown; quality?: unknown } | null;
  return !!s && typeof s === "object" && s.stage === "done" && s.quality === "ok";
}

/**
 * Served but never stored, synced or published: derived on request from files that are (see lib/splatServe.ts).
 * `sky_equirect.webp` is the sky re-encoded (6 MB PNG -> ~15 KB), `camera.json` the hero camera for the splat view
 * (renders/camera.json, else the exported GLB's camera, else the splat's own hero view; orthographic heroes included).
 */
export const SPLAT_DERIVED_PATHS = ["sky_equirect.webp", "camera.json"] as const;

const LOD_EXT_TYPE: Record<string, string> = {
  json: "application/json",
  webp: "image/webp",
  sog: "application/octet-stream",
};
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/** A relative POSIX path made only of benign segments (no "..", no dotfiles, no empty parts, no separators). */
function safeSegments(rel: string): string[] | null {
  if (!rel || rel.length > 200) return null;
  const parts = rel.split("/");
  return parts.every((p) => SEGMENT_RE.test(p) && p !== "..") ? parts : null;
}

/** `lod/<file>` or `lod/<chunk dir>/<file>` with a streamed-LOD extension (json, webp, sog). */
function lodFileType(rel: string): string | null {
  const parts = safeSegments(rel);
  if (!parts || parts[0] !== "lod" || parts.length < 2 || parts.length > 3) return null;
  const ext = parts[parts.length - 1].split(".").pop()?.toLowerCase() ?? "";
  return Object.hasOwn(LOD_EXT_TYPE, ext) && parts[parts.length - 1].includes(".") ? LOD_EXT_TYPE[ext] : null;
}

/** Content type for a path relative to splat/ that the viewer routes may serve, else null (404). */
export function splatServedType(rel: string): string | null {
  if (rel === "views.json") return "application/json";
  if (rel === "sky_equirect.png") return "image/png";
  if (rel === "sky_equirect.webp") return "image/webp";
  if (rel === "camera.json") return "application/json";
  return lodFileType(rel);
}

function isInside(rel: string, allowed: readonly string[]): boolean {
  return allowed.some((entry) => (entry.endsWith("/") ? lodFileType(rel) !== null : rel === entry));
}

/** Is `rel` (relative to splat/) something a published run may carry? */
export const isSplatPublishPath = (rel: string) => isInside(rel, SPLAT_PUBLISH_PATHS);
/** Is `rel` (relative to splat/) something run sync may pull? */
export const isSplatSyncPath = (rel: string) => isInside(rel, SPLAT_SYNC_PATHS);

/**
 * Run sync filter, for a path relative to the RUN dir. Anything outside splat/ is not this module's concern
 * (true); inside splat/ only the sync allowlist passes, so model.ply, datasets and stray files never download.
 */
/** Runner-only folders (harness splat_contract.RUNNER_ONLY_DIRS): an open FINISH attempt, the raw 4D model. */
export const RUNNER_ONLY_DIRS = [".resume-attempt", "splat4d/model"] as const;

export function isSyncablePath(runRel: string): boolean {
  if (RUNNER_ONLY_DIRS.some((d) => runRel === d || runRel.startsWith(d + "/"))) return false;
  if (runRel !== SPLAT_DIR && !runRel.startsWith(SPLAT_DIR + "/")) return true;
  return runRel.length > SPLAT_DIR.length + 1 && isSplatSyncPath(runRel.slice(SPLAT_DIR.length + 1));
}
