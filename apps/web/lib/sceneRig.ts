import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { isFlatDominant, isHorizontallyDominant, isPlate } from "./sceneFraming";
import { lightGizmoKind, type LightKind } from "./sceneLights";
import type { ShadingMode } from "./sceneShading";

/**
 * Shared three helpers for the PREVIEW look — the neutral studio rig, the
 * subject-aware auto-framing, model-light capping and renderer tone-mapping.
 * Extracted from SceneViewer so the interactive viewer AND the offscreen clip
 * exporter (web-launch-022) light and frame a GLB identically: a clip panel must
 * read the same as the site's PREVIEW mode, not a look-alike.
 */

/** PREVIEW/viewport background grey (matches the site's 3D Viewport). */
export const PREVIEW_BG = 0x45474b;

// glTF/KHR_lights_punctual intensities (candela/lux) read very hot in three's
// default non-physical lighting; clamp per type so model scenes don't blow out.
export const LIGHT_CAP: Record<LightKind, number> = { point: 40, spot: 40, directional: 4 };

export type NeutralRig = {
  hemi: THREE.HemisphereLight;
  key: THREE.DirectionalLight;
  fill: THREE.DirectionalLight;
};

/**
 * Build the viewer's neutral PREVIEW rig (a warm key + cool fill + hemi) added to
 * `scene`. Intensities start at 0; drive them with applyPreviewLighting once the
 * GLB is known.
 */
export function buildNeutralRig(scene: THREE.Scene): NeutralRig {
  const hemi = new THREE.HemisphereLight(0xffffff, 0x404040, 0);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(0xfff0e0, 0);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xdfe8ff, 0);
  fill.position.set(-6, 4, -5);
  scene.add(fill);
  return { hemi, key, fill };
}

/**
 * Set bright, balanced PREVIEW-mode intensities. The studio rig stays consistent
 * even when a GLB contains authored lights: SCENE LIGHTS is the honest authored
 * view, while PREVIEW must remain a dependable inspection view. The `hasModel`
 * parameter remains part of the shared API because callers discover lights while
 * loading, but it intentionally does not change the neutral rig.
 *
 * The hemisphere is deliberately dimmer than a pure-rig setup would want: the
 * neutral IBL environment (buildNeutralEnvironment) now supplies the ambient fill
 * this light used to fake, so overall PREVIEW brightness stays put while metals
 * gain a studio to reflect. Callers that set scene.environment MUST also drive
 * environmentIntensity (environmentIntensityFor) for this balance to hold.
 */
export function applyPreviewLighting(rig: NeutralRig, _hasModel: boolean): void {
  rig.hemi.intensity = 0.75;
  rig.key.intensity = 2;
  rig.fill.intensity = 0.75;
}

// Per-mode neutral-IBL strength (scene.environmentIntensity). PREVIEW leans on the
// environment for fill + metal reflections; SCENE LIGHTS keeps the model's own
// lights as the story and applies only a whisper of environment so pure metals
// (metalness=1, no diffuse response) aren't rendered as black voids — never enough
// to read as scene lighting the GLB didn't author.
export const PREVIEW_ENV_INTENSITY = 0.5;
export const SCENE_ENV_INTENSITY = 0.12;

/** Neutral-IBL strength for the active shading mode (see the constants above). */
export function environmentIntensityFor(mode: ShadingMode): number {
  return mode === "scene" ? SCENE_ENV_INTENSITY : PREVIEW_ENV_INTENSITY;
}

/**
 * Build a neutral image-based-lighting environment (assign the returned texture to
 * scene.environment). Pure metals have no diffuse response, so under punctual
 * lights + ambient alone they render near-black; an environment gives them
 * something to reflect. RoomEnvironment is three's synthetic neutral studio,
 * bundled with the library (no network fetch → CSP-safe). The PMREM texture and
 * generator are the caller's to dispose on teardown; the transient RoomEnvironment
 * scene is freed here once prefiltered.
 */
export function buildNeutralEnvironment(renderer: THREE.WebGLRenderer): {
  texture: THREE.Texture;
  pmrem: THREE.PMREMGenerator;
} {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new RoomEnvironment();
  const texture = pmrem.fromScene(envScene, 0.04).texture;
  envScene.traverse((o) => {
    const mesh = o as THREE.Mesh;
    mesh.geometry?.dispose?.();
    const mat = mesh.material;
    if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
    else (mat as THREE.Material | undefined)?.dispose?.();
  });
  return { texture, pmrem };
}

/**
 * SCENE LIGHTS honesty floor for GLBs that exported NO lights: a flat,
 * non-directional ambient so the geometry is at all inspectable without faking
 * any form or key light. Deliberately dim and sub-flattering — an unlit scene
 * should look unlit (the point of the eval), not sculpted.
 */
export const AMBIENT_FLOOR = 0.32;

/**
 * Drive the lighting for a shading mode. PREVIEW (and the unlit WIRE/SOLID modes,
 * which ignore lights anyway) use the neutral rig; SCENE LIGHTS drops the rig
 * entirely and shows only the GLB's own lights, or the flat ambient floor when it
 * exported none.
 *
 * Shared by the interactive viewer AND the clip exporter: the exporter can now
 * render any mode, and both must agree on what each mode MEANS. A clip that
 * claims SCENE LIGHTS while quietly keeping the rig would misrepresent the run.
 */
export function applyModeLighting(
  mode: ShadingMode,
  rig: NeutralRig | null,
  ambient: THREE.AmbientLight | null,
  hasModel: boolean,
): void {
  if (!rig || !ambient) return;
  if (mode === "scene") {
    rig.hemi.intensity = 0;
    rig.key.intensity = 0;
    rig.fill.intensity = 0;
    ambient.intensity = hasModel ? 0 : AMBIENT_FLOOR;
  } else {
    applyPreviewLighting(rig, hasModel);
    ambient.intensity = 0;
  }
}

/**
 * Collect a GLB's own KHR_lights_punctual lights, clamping each recognized
 * light's intensity to its per-type cap so hot exports don't blow out. Ambient/
 * hemisphere lights (no gizmo kind) are returned uncapped but included.
 */
export function collectModelLights(root: THREE.Object3D): THREE.Light[] {
  const lights: THREE.Light[] = [];
  root.traverse((o) => {
    const light = o as THREE.Light;
    if (!light.isLight) return;
    const kind = lightGizmoKind(light as unknown as Parameters<typeof lightGizmoKind>[0]);
    if (kind) light.intensity = Math.min(light.intensity, LIGHT_CAP[kind]);
    lights.push(light);
  });
  return lights;
}

/** Configure a renderer for the PREVIEW look (ACES filmic tone-mapping). */
export function configurePreviewRenderer(renderer: THREE.WebGLRenderer): void {
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;
}

export type Framing = {
  /** Framing center to orbit/aim at. */
  center: THREE.Vector3;
  /** A good camera distance from center for a full-subject view. */
  dist: number;
  /** Full model bounding box (for shadow framing, ground sizing). */
  box: THREE.Box3;
  /** The box actually framed — `box` minus set plates. Equal to `box` when the
   *  scene is all subject. Callers that solve their own camera distance (the clip
   *  exporter's fit-to-panel framing) need its per-axis extents, not just `dist`. */
  subject: THREE.Box3;
  /** Largest dimension of the FULL box (near/far planes, gizmo scale). */
  maxDim: number;
};

/**
 * Subject-aware auto-framing: build the bounding box of the real model, excluding
 * big flat ground/water planes (which otherwise pull the camera onto the terrain
 * with the model tiny/off-center). Returns the subject center and a camera
 * distance of 1.8× the subject's largest dimension — the same framing the site's
 * SceneViewer uses when a GLB carries no camera of its own.
 */
export function frameSubject(root: THREE.Object3D): Framing {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const sceneHoriz = Math.max(size.x, size.z);

  // Pass 1: drop set plates — ground/water planes AND upright backdrops or side
  // walls, which are the same object stood on its edge and were previously kept.
  const collect = (skip: (e: { x: number; y: number; z: number }) => boolean) => {
    const acc = new THREE.Box3();
    let any = false;
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mbox = new THREE.Box3().setFromObject(mesh);
      const ms = mbox.getSize(new THREE.Vector3());
      if (skip({ x: ms.x, y: ms.y, z: ms.z })) return;
      acc.union(mbox);
      any = true;
    });
    return any && !acc.isEmpty() ? acc : null;
  };

  let subject = collect((e) => isFlatDominant(e, sceneHoriz) || isPlate(e, maxDim));

  // Pass 2: material-baked preview GLBs merge geometry per material, so the
  // terrain arrives as a tall blob that pass 1 cannot recognise and the box stays
  // effectively scene-sized. Retry dropping anything scene-spanning regardless of
  // height, and keep that result only if it actually shrinks the box to something
  // still substantial — never zoom into a stray small part of a single-object scene.
  const spanOf = (b: THREE.Box3) => {
    const s = b.getSize(new THREE.Vector3());
    return Math.max(s.x, s.z);
  };
  if (!subject || spanOf(subject) > 0.7 * sceneHoriz) {
    const tighter = collect((e) => isHorizontallyDominant(e, sceneHoriz));
    if (tighter) {
      const span = spanOf(tighter);
      if (span > 0.12 * sceneHoriz && span < 0.7 * sceneHoriz) subject = tighter;
    }
  }

  const fbox = subject ?? box;
  const fcenter = fbox.getCenter(new THREE.Vector3());
  const fsize = fbox.getSize(new THREE.Vector3());
  const fmax = Math.max(fsize.x, fsize.y, fsize.z) || 1;
  return { center: fcenter, dist: fmax * 1.8, box, subject: fbox, maxDim };
}
