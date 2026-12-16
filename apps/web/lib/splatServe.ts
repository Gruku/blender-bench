// User intent: one handler behind the public /api/splat and blind /api/vote-splat routes, so the file allowlist,
// traversal guard and blind-vote hygiene cannot drift between them (same idea as serveScene.ts).
import path from "node:path";
import { redactJsonForPublic } from "./redact";
import fs from "node:fs";
import { serveFile } from "./serveArtifact";
import { heroCameraForSplat } from "./heroCameraDerive";
import { SPLAT_DIR, splatServedType } from "./splatContract";
import { lodFileMatchesKey, lodSizes, SPLAT_CORS_HEADERS, SPLAT_IMMUTABLE_HEADERS, splatContentKey } from "./splatKey";

export { lodSizes };

// no-store: a CDN in front of the keyed URLs must never keep a 404 (a splat that lands later would stay hidden).
const notFound = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });

const isVec3 = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));

/**
 * views.json as emitted by render_views.py carries the .blend path of the runner (which embeds the model
 * slug) and the full camera set. The viewer needs none of that, so both routes serve only this projection:
 * the frame (hero target, centre, radius, trained-region bounds) and the Y-up flag. Null when unusable.
 */
export function projectSplatViews(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (isVec3(r.hero_target)) out.hero_target = r.hero_target;
  if (isVec3(r.center)) out.center = r.center;
  if (typeof r.radius === "number" && Number.isFinite(r.radius) && r.radius > 0) out.radius = r.radius;
  if (Array.isArray(r.bounds) && r.bounds.length === 2 && r.bounds.every(isVec3)) out.bounds = r.bounds;
  if (isVec3(r.scene_center)) out.scene_center = r.scene_center;
  if (typeof r.scene_radius === "number" && Number.isFinite(r.scene_radius) && r.scene_radius > 0) out.scene_radius = r.scene_radius;
  if (Array.isArray(r.scene_bounds) && r.scene_bounds.length === 2 && r.scene_bounds.every(isVec3)) out.scene_bounds = r.scene_bounds;
  const subject = r.subject as Record<string, unknown> | undefined;
  if (subject && typeof subject === "object" && typeof subject.method === "string") out.subject = { method: subject.method };
  const viewer = r.viewer as Record<string, unknown> | undefined;
  if (viewer && typeof viewer === "object") {
    const v: Record<string, string> = {};
    if (viewer.up === "y" || viewer.up === "z") v.up = viewer.up;
    if (viewer.lod_up === "y" || viewer.lod_up === "z") v.lod_up = viewer.lod_up;
    if (Object.keys(v).length) out.viewer = v;
  }
  return out;
}

/**
 * Serve `<splatDir>/<segments...>`. `segments` is the catch-all route param; only paths the contract names are
 * served (lod tree, sanitized views.json, sky_equirect.png). `blind` (vote route): no validators, private
 * max-age=600, and the response carries no filename, run id or key.
 *
 * Public paths may start with `k/<content key>/` (lib/splatKey): when the key is the splat's current one the response
 * is public, immutable for a year and readable cross-origin, so a CDN and the browser keep it; a stale key still gets
 * the current bytes under the short policy. `immutable` is the blind-id route's equivalent (its id already names the
 * content). The key sits in the path, not a query, because the LOD loader resolves child files relative to the meta.
 */
export async function serveSplat(
  req: Request,
  splatDir: string,
  segments: string[],
  opts: { blind?: boolean; runDir?: string; immutable?: boolean } = {},
): Promise<Response> {
  let immutable = opts.immutable === true;
  // Keyed and blind-id URLs are what the CDN host serves, cross-origin: every answer on them (a stale key, a 404) must
  // be readable, or the browser reports a CORS failure instead of the bytes or the miss.
  let crossOrigin = immutable;
  if (!opts.blind && segments[0] === "k" && segments.length >= 3) {
    immutable = segments[1] === splatContentKey(splatDir);
    crossOrigin = true;
    segments = segments.slice(2);
  }
  const miss = () => (crossOrigin ? new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store", ...SPLAT_CORS_HEADERS } }) : notFound());
  const rel = segments.join("/");
  const type = splatServedType(rel);
  if (!type) return miss();
  const filePath = path.join(splatDir, ...rel.split("/"));
  if (path.relative(splatDir, filePath).startsWith("..")) return miss();
  if (immutable && !lodFileMatchesKey(splatDir, rel)) immutable = false;

  const extra = immutable ? { ...SPLAT_IMMUTABLE_HEADERS } : crossOrigin ? { ...SPLAT_CORS_HEADERS } : undefined;
  const cache = opts.blind ? "private, max-age=600" : "private, max-age=60, must-revalidate";
  const json = (body: unknown) =>
    new Response(req.method === "HEAD" ? null : JSON.stringify(redactJsonForPublic(body)), {
      status: 200,
      headers: { "Content-Type": type, "Cache-Control": cache, ...extra },
    });

  if (rel === "camera.json") {
    const camera = heroCameraForSplat(opts.runDir ?? path.dirname(splatDir));
    return camera ? json(camera) : miss();
  }
  if (rel === "sky_equirect.webp") {
    // Derived from the PNG that is on disk: also serves runs published before the WebP existed.
    const png = path.join(splatDir, "sky_equirect.png");
    if (!fs.existsSync(png)) return miss();
    try {
      const { serveSkyWebp } = await import("./imageVariants");
      return await serveSkyWebp(png, req, { blind: opts.blind, headers: extra });
    } catch {
      return miss(); // codec unavailable: the viewer falls back to the PNG
    }
  }
  if (rel === "views.json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return miss();
    }
    const body = projectSplatViews(parsed);
    if (!body) return miss();
    const sizes = lodSizes(splatDir);
    return json(Object.keys(sizes).length > 1 ? { ...body, lod_sizes: sizes } : body);
  }
  return serveFile(filePath, type, req, { blind: opts.blind, headers: extra });
}

/** `runs/<id>/splat`, shared by the callers that already resolved a run dir. */
export const splatDirOf = (runDir: string) => path.join(runDir, SPLAT_DIR);
