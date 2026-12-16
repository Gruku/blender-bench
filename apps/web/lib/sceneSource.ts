// User intent: the GLB a viewer opens on is the RAW export (what a glb task is judged on); the material-preview bake
// (scene.preview.glb) is a legacy choice, never the default. Only a legacy SCENE-task run that still has a GLB and
// no splat yet keeps the bake as its opening view (it looks closer to the render than raw), until its splat lands.
import type { Deliverable } from "./autoView";

export type SceneSource = "baked" | "raw";

/** Which GLB a viewer opens on: RAW unless the caller asks for the legacy bake (and the run has one). */
export function initialSceneSource(
  previewSrc: string | null | undefined,
  requested?: SceneSource,
): SceneSource {
  if (!previewSrc) return "raw";
  return requested ?? "raw";
}

/**
 * A run's preferred opening source. RAW for every glb-task run (its own export is what is judged) and for any run with
 * a splat; BAKED only for a legacy scene-task run that has a bake but no splat yet (the bake is the closest to its
 * render until the splat backfill covers it).
 */
export function preferredSceneSource(
  deliverable: Deliverable | null | undefined,
  facts: { hasPreview: boolean; hasSplat: boolean },
): SceneSource {
  return deliverable === "scene" && facts.hasPreview && !facts.hasSplat ? "baked" : "raw";
}

/** Resolve the selected artifact while always retaining the raw GLB fallback. */
export function selectedSceneUrl(
  rawSrc: string,
  previewSrc: string | null | undefined,
  source: SceneSource,
): string {
  return source === "baked" && previewSrc ? previewSrc : rawSrc;
}

/**
 * The GLB a comparison clip renders. The clip pipeline renders GLBs only, so a splat never changes it: a scene task keeps
 * its bake when it has one (procedural materials, merged-by-material framing), a glb task is its RAW export.
 */
export function clipSceneUrl(
  deliverable: Deliverable | null | undefined,
  rawSrc: string | null,
  previewSrc: string | null | undefined,
): string | null {
  if (!rawSrc) return previewSrc ?? null;
  return selectedSceneUrl(rawSrc, previewSrc, preferredSceneSource(deliverable, { hasPreview: !!previewSrc, hasSplat: false }));
}
