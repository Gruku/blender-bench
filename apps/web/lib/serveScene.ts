// User intent: one scene-serving handler for the public and blind-vote routes, so
// variant selection and cache policy cannot drift and the blind route leaks nothing.
import path from "node:path";
import { serveFile } from "./serveArtifact";
import { IMMUTABLE_CACHE, resolveSceneVariant, type SceneSourceName, type SceneVariant } from "./sceneVariants";

const GLB = "model/gltf-binary";

/**
 * Serve a run's scene. `?source=preview` picks the baked GLB; `?variant=web|proxy`
 * picks the optimised companion (404 when missing, so the viewer falls back).
 * A request whose `v` equals the companion's current content key is immutable-cached
 * for a year (the URL itself changes when the file is rebuilt); any other request
 * keeps the short revalidating policy. `blind` (vote route): no keys, no validators, private max-age=600.
 * Responses carry no filename or run id.
 */
export function serveScene(req: Request, runDir: string, opts: { blind?: boolean } = {}): Response {
  const url = new URL(req.url);
  const source: SceneSourceName = url.searchParams.get("source") === "preview" ? "preview" : "raw";
  const variantParam = url.searchParams.get("variant");

  if (variantParam === "web" || variantParam === "proxy") {
    const hit = resolveSceneVariant(runDir, source, variantParam as SceneVariant);
    if (!hit) return new Response("Not found", { status: 404 });
    // Blind (vote) responses never use content keys or validators: they would let a
    // voter recognise a run across pairs, or match it to the public pages.
    const immutable = !opts.blind && url.searchParams.get("v") === hit.key;
    return serveFile(
      path.join(runDir, hit.file),
      GLB,
      req,
      opts.blind ? { blind: true } : immutable ? { cacheControl: IMMUTABLE_CACHE } : undefined,
    );
  }
  return serveFile(
    path.join(runDir, source === "preview" ? "scene.preview.glb" : "scene.glb"),
    GLB,
    req,
    opts.blind ? { blind: true } : undefined,
  );
}
