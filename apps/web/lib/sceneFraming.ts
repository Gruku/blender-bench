/**
 * Pure helper (no three import) for subject-aware auto-framing. Big flat planes
 * (cabin-pond-style Ground/Pond/Water) dominate a scene's bounding box and pull
 * the camera onto the ground with the real model tiny/off-center. A mesh is
 * treated as such a plane — and excluded from the framing box — when it is both
 * nearly flat (height < 3% of its own horizontal max) AND horizontally dominant
 * (its horizontal max covers > 60% of the whole scene's horizontal extent).
 *
 * That test needs separate flat meshes to work on, which material-baked preview
 * GLBs do not have: `bench material-preview` merges geometry per material, so
 * cabin-pond arrives as `BB_PREVIEW_Ground` / `BB_PREVIEW_HillFar` blobs that are
 * as tall as they are wide and never read as flat. `isHorizontallyDominant` below
 * is the fallback for those — see `frameSubject`.
 */

export type Extent = { x: number; y: number; z: number };

const FLAT_RATIO = 0.03;
const DOMINANT_RATIO = 0.6;

/** True when a mesh's world-bbox size marks it as a ground/water plane to skip. */
export function isFlatDominant(mesh: Extent, sceneHorizontalMax: number): boolean {
  const horizontalMax = Math.max(mesh.x, mesh.z);
  if (horizontalMax <= 0) return false;
  const flat = mesh.y < FLAT_RATIO * horizontalMax;
  const dominant = horizontalMax > DOMINANT_RATIO * sceneHorizontalMax;
  return flat && dominant;
}

/**
 * True when a mesh is a big flat PLATE at any orientation — thin in one axis,
 * scene-spanning in another. The rule above only recognises horizontal planes
 * (ground/water), so a studio backdrop or side wall — a plane stood on its edge —
 * sailed through it and kept the framing box scene-sized. That is what made
 * robotic-arm frame a 16x16x16 box around a 1.7m desk: the arm read as a speck
 * between two vertical plates that exist only to flatter the hero render.
 *
 * Measured against the scene's largest dimension (not its horizontal extent) so
 * an upright plate counts as dominant on its tall axis too.
 */
export function isPlate(mesh: Extent, sceneMax: number): boolean {
  const dims = [mesh.x, mesh.y, mesh.z].sort((a, b) => a - b);
  if (dims[2] <= 0) return false;
  return dims[0] < FLAT_RATIO * dims[2] && dims[2] > DOMINANT_RATIO * sceneMax;
}

/**
 * True when a plate stands UPRIGHT — its thin axis is horizontal, so it is a
 * backdrop or side wall rather than a floor.
 *
 * Excluding these from the framing box is not enough for a turntable: they still
 * render, and for a third of the orbit the camera sits behind one and the panel
 * is a flat grey wall. A close-up hides them for that reason and says so. Ground
 * planes are deliberately NOT in this set — a floor never occludes a level orbit,
 * and hiding it would leave the model floating.
 */
export function isUprightPlate(mesh: Extent, sceneMax: number): boolean {
  if (!isPlate(mesh, sceneMax)) return false;
  const thinnest = Math.min(mesh.x, mesh.y, mesh.z);
  return thinnest === mesh.x || thinnest === mesh.z;
}

/**
 * True when a mesh spans most of the scene horizontally, whatever its height.
 *
 * Used only as a second pass, when the flat-plane test failed to shrink the
 * framing box (see `frameSubject`). On its own this rule is unsafe — a scene that
 * IS one big object would have its subject excluded — so the caller applies it
 * only when something smaller survives to frame.
 */
export function isHorizontallyDominant(mesh: Extent, sceneHorizontalMax: number): boolean {
  const horizontalMax = Math.max(mesh.x, mesh.z);
  if (horizontalMax <= 0) return false;
  return horizontalMax > DOMINANT_RATIO * sceneHorizontalMax;
}
