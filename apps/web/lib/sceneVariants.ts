// User intent: the website loads a run's scene progressively (tiny proxy, then the
// web-optimised GLB, then the raw GLB). This is the one place that maps a run
// folder + glb_optimize.json manifest to those files and to their content keys,
// shared by the public /api/scene route and the blind /api/vote-scene route.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

import type { SceneKeys, SceneSourceName, SceneVariant } from "./sceneLoadPlan";

export type { SceneKeys, SceneSourceName, SceneVariant };

const WEB_FILE: Record<SceneSourceName, string> = { raw: "scene.web.glb", preview: "scene.preview.web.glb" };
const PROXY_FILE = "scene.proxy.glb";
const SOURCE_FILE: Record<SceneSourceName, string> = { raw: "scene.glb", preview: "scene.preview.glb" };

type ManifestEntry = { source?: unknown; source_sha256?: unknown; source_bytes?: unknown; bytes?: unknown };

type Manifest = { tool: string; outputs: Record<string, ManifestEntry> };

function readManifest(dir: string): Manifest | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, "glb_optimize.json"), "utf8"));
    if (m && typeof m === "object" && m.outputs && typeof m.outputs === "object") {
      return { tool: typeof m.tool === "string" ? m.tool : "", outputs: m.outputs };
    }
  } catch {
    /* no manifest = no companions */
  }
  return null;
}

/**
 * Key for one companion: derived from the build tool version, the source GLB's sha256 and
 * the output's byte size (what the manifest records), so it changes exactly when the file is rebuilt
 * and is stable across restarts, deploys and run sync. Opaque, so safe in blind URLs.
 * Returns null unless the file exists on disk at the size the manifest promises
 * (a stale or half-written companion is never offered).
 */
function companionKey(dir: string, manifest: Manifest, file: string, source?: string): string | null {
  const e = manifest.outputs[file];
  if (!e || typeof e.source_sha256 !== "string" || typeof e.bytes !== "number") return null;
  // A companion built from another source file (a legacy proxy made from the bake) is not offered for this one.
  if (source && e.source !== source) return null;
  // Mirror harness glb_optimize.valid_companions: the output AND its source must still
  // be the sizes the manifest recorded, or the raw GLB changed after the companion was built.
  if (typeof e.source !== "string" || typeof e.source_bytes !== "number" || e.source !== path.basename(e.source)) return null;
  try {
    if (fs.statSync(path.join(dir, file)).size !== e.bytes) return null;
    if (fs.statSync(path.join(dir, e.source)).size !== e.source_bytes) return null;
  } catch {
    return null;
  }
  return createHash("sha256").update(`${manifest.tool}:${file}:${e.source_sha256}:${e.bytes}`).digest("hex").slice(0, 16);
}

export function sceneKeysFor(dir: string): SceneKeys {
  const manifest = readManifest(dir);
  if (!manifest) return {};
  const keys: SceneKeys = {};
  const web = companionKey(dir, manifest, WEB_FILE.raw);
  const webPreview = companionKey(dir, manifest, WEB_FILE.preview);
  const proxy = companionKey(dir, manifest, PROXY_FILE, SOURCE_FILE.raw);
  const proxyPreview = companionKey(dir, manifest, PROXY_FILE, SOURCE_FILE.preview);
  if (web) keys.web = web;
  if (webPreview) keys.webPreview = webPreview;
  if (proxy) keys.proxy = proxy;
  if (proxyPreview) keys.proxyPreview = proxyPreview;
  return keys;
}

/** The file + its current key for a requested variant, or null when unusable. */
export function resolveSceneVariant(
  dir: string,
  source: SceneSourceName,
  variant: SceneVariant,
): { file: string; key: string } | null {
  const manifest = readManifest(dir);
  if (!manifest) return null;
  const file = variant === "proxy" ? PROXY_FILE : WEB_FILE[source];
  const key = companionKey(dir, manifest, file, variant === "proxy" ? SOURCE_FILE[source] : undefined);
  return key ? { file, key } : null;
}

export const IMMUTABLE_CACHE = "private, max-age=31536000, immutable";
