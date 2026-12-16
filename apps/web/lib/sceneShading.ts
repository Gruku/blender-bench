import * as THREE from "three";
import { boneEdges, createBoneOverlay, findBones, type BoneOverlay } from "./boneOverlay";

/**
 * Viewport shading modes, mirroring Blender's Z-menu:
 *  - "preview": the GLB's authored materials under the viewer's own neutral rig
 *    (the flattering default look — clearly labelled "viewer lighting").
 *  - "scene": the same authored materials but lit ONLY by the GLB's own exported
 *    lights (an eval criterion — no viewer rig; a lightless GLB reads unlit).
 *  - "solid": a uniform light-independent matcap clay so geometry reads on its own.
 *  - "wire": unlit wireframe in a single neutral color, readable on the dark bg.
 *
 * Independent of the mode there is a WIREFRAME OVERLAY (setOverlay): the mesh edges
 * drawn over whichever shaded look is active (PREVIEW / SCENE / SOLID). WIRE mode
 * is already all edges, so the overlay is hidden there rather than drawn twice.
 *
 * A second, independent BONES overlay (lib/boneOverlay) draws the skeleton on top of everything in every
 * mode, only when the GLB has one; `updateBones` re-reads the pose each frame so it follows playback.
 *
 * PREVIEW and SCENE differ only in LIGHTING (owned by the component); both keep
 * the authored materials, so this controller treats them identically — it only
 * swaps materials for WIRE/SOLID and restores the originals otherwise. Three-only
 * (no DOM) so it unit-tests in node; the solid matcap is passed in.
 */
export type ShadingMode = "wire" | "solid" | "preview" | "scene";

// Z cycles preview → scene → solid → wire → preview (Blender muscle memory).
const CYCLE: ShadingMode[] = ["preview", "scene", "solid", "wire"];

export function nextShadingMode(mode: ShadingMode): ShadingMode {
  return CYCLE[(CYCLE.indexOf(mode) + 1) % CYCLE.length];
}

/** Light neutral gray — reads against the #45474b viewport background. */
export const WIRE_COLOR = 0xc9d1d9;
/** Overlay edge colours: dark on light surfaces, light on dark ones (picked per mesh). */
export const OVERLAY_DARK = 0x0a0c10;
export const OVERLAY_LIGHT = 0xf2f4f7;
export const OVERLAY_OPACITY = 0.55;
/** Linear luminance above which a surface gets the dark edge colour (mid-grey ≈ 0.18). */
const OVERLAY_LUM_SPLIT = 0.18;
/** Pushes the filled surface back a hair so overlay edges at the same depth win (no z-fighting). */
const SURFACE_OFFSET = { factor: 1, units: 1 };
/** Matcap base tint when no matcap texture is supplied (flat clay fallback). */
export const SOLID_COLOR = 0xbfc3c9;

type Original = THREE.Material | THREE.Material[];

export type ShadingController = {
  /** Swap all mesh materials to reflect `mode` (idempotent). */
  set(mode: ShadingMode): void;
  /** Currently applied mode. */
  current(): ShadingMode;
  /** Show/hide the wireframe overlay on top of the shaded modes (independent of the mode). */
  setOverlay(on: boolean): void;
  /** Whether the overlay is switched on (it still draws nothing in WIRE mode). */
  overlay(): boolean;
  /** Whether the model has a skeleton to draw (so the toggle is only offered when it does). */
  hasBones(): boolean;
  /** Show/hide the skeleton overlay (drawn over every shading mode, no depth test). */
  setBones(on: boolean): void;
  /** Whether the skeleton overlay is switched on. */
  bonesOn(): boolean;
  /** Re-read the bones' poses; call once per frame after the animation mixer ticked. No-op while off, or when `moved` is false (nothing posed them since the last read). */
  updateBones(moved?: boolean): void;
  /** Dispose the generated wire/solid override materials (not the originals). */
  dispose(): void;
};

function mapMat(src: Original, fn: (m: THREE.Material) => THREE.Material): Original {
  return Array.isArray(src) ? src.map(fn) : fn(src);
}

function disposeMat(mat: Original | undefined): void {
  if (!mat) return;
  if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
  else mat.dispose();
}

function makeWireMaterial(src: THREE.Material, color: number): THREE.Material {
  const m = new THREE.MeshBasicMaterial({ color, wireframe: true });
  // Preserve two-sidedness so open/inverted geometry still draws its far edges.
  m.side = src.side;
  return m;
}

function luminance(src: Original): number {
  const mats = Array.isArray(src) ? src : [src];
  let sum = 0;
  let n = 0;
  for (const m of mats) {
    const c = (m as THREE.MeshStandardMaterial).color;
    if (c) {
      sum += 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
      n++;
    }
  }
  return n ? sum / n : 1;
}

/**
 * The edge copy of a mesh: same geometry, drawn as lines. Skinned meshes get a SkinnedMesh bound to the
 * SAME skeleton + bind matrix (so the lines follow the animation), instanced ones share the instance
 * attributes, and morph influences are shared by reference so the edges follow blend shapes too.
 */
function makeEdgeMesh(src: THREE.Mesh, material: THREE.Material): THREE.Mesh {
  const s = src as THREE.Mesh & Partial<THREE.SkinnedMesh> & Partial<THREE.InstancedMesh>;
  let edges: THREE.Mesh;
  if (s.isSkinnedMesh && s.skeleton && s.bindMatrix) {
    const sk = new THREE.SkinnedMesh(src.geometry, material);
    sk.bindMode = s.bindMode ?? THREE.AttachedBindMode;
    sk.bind(s.skeleton, s.bindMatrix);
    edges = sk;
  } else if (s.isInstancedMesh && s.instanceMatrix) {
    const im = new THREE.InstancedMesh(src.geometry, material, s.count ?? 0);
    im.instanceMatrix = s.instanceMatrix;
    if (s.instanceColor) im.instanceColor = s.instanceColor;
    edges = im;
  } else {
    edges = new THREE.Mesh(src.geometry, material);
  }
  if (src.morphTargetInfluences) {
    edges.morphTargetInfluences = src.morphTargetInfluences;
    edges.morphTargetDictionary = src.morphTargetDictionary;
  }
  edges.frustumCulled = src.frustumCulled;
  edges.userData.wireOverlay = true;
  edges.raycast = () => {};
  edges.castShadow = false;
  edges.receiveShadow = false;
  edges.renderOrder = 1;
  return edges;
}

function makeSolidMaterial(src: THREE.Material, matcap: THREE.Texture | null): THREE.Material {
  // MeshMatcapMaterial is lit purely by its matcap (screen-space), so scene
  // lights never touch solid mode — the Blender "solid" studio-light look.
  const m = new THREE.MeshMatcapMaterial({ color: SOLID_COLOR });
  if (matcap) m.matcap = matcap;
  m.side = src.side;
  return m;
}

/**
 * Bind a controller to a loaded GLB root. Captures each mesh's authored material
 * up front; wire/solid override materials are built lazily on first use and
 * cached (so mode-toggling never allocates repeatedly), then freed by dispose().
 */
export function createShadingController(
  root: THREE.Object3D,
  opts: { matcap?: THREE.Texture | null; wireColor?: number; initial?: ShadingMode; overlay?: boolean; bones?: boolean } = {},
): ShadingController {
  const wireColor = opts.wireColor ?? WIRE_COLOR;
  const matcap = opts.matcap ?? null;

  type Entry = {
    mesh: THREE.Mesh;
    original: Original;
    lum: number;
    wire?: Original;
    solid?: Original;
    edges?: THREE.Mesh;
  };
  const entries: Entry[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || mesh.userData.wireOverlay) return;
    entries.push({ mesh, original: mesh.material, lum: luminance(mesh.material) });
  });

  // Bones: detected up front (cheap), drawn objects built on first use so a skeleton-less or bones-off model pays nothing.
  const edges = boneEdges(findBones(root));
  let boneView: BoneOverlay | null = null;
  let bonesOn = false;
  const syncBones = (): void => {
    if (bonesOn && edges.length && !boneView) {
      boneView = createBoneOverlay(edges);
      root.add(boneView.object);
    }
    if (boneView) boneView.object.visible = bonesOn;
    if (bonesOn) boneView?.update();
  };

  let current: ShadingMode = "preview";
  let overlayOn = false;
  let overlayDark: THREE.Material | null = null;
  let overlayLight: THREE.Material | null = null;
  const savedOffset = new WeakMap<THREE.Material, { on: boolean; factor: number; units: number }>();

  const edgeMaterial = (dark: boolean): THREE.Material => {
    if (dark) {
      overlayDark ??= new THREE.MeshBasicMaterial({
        color: OVERLAY_DARK, wireframe: true, transparent: true, opacity: OVERLAY_OPACITY, depthWrite: false,
      });
      return overlayDark;
    }
    overlayLight ??= new THREE.MeshBasicMaterial({
      color: OVERLAY_LIGHT, wireframe: true, transparent: true, opacity: OVERLAY_OPACITY, depthWrite: false,
    });
    return overlayLight;
  };

  const setOffset = (src: Original | undefined, on: boolean): void => {
    if (!src) return;
    for (const m of Array.isArray(src) ? src : [src]) {
      if (on) {
        if (!savedOffset.has(m)) {
          savedOffset.set(m, { on: m.polygonOffset, factor: m.polygonOffsetFactor, units: m.polygonOffsetUnits });
        }
        m.polygonOffset = true;
        m.polygonOffsetFactor = SURFACE_OFFSET.factor;
        m.polygonOffsetUnits = SURFACE_OFFSET.units;
      } else {
        const s = savedOffset.get(m);
        if (!s) continue;
        m.polygonOffset = s.on;
        m.polygonOffsetFactor = s.factor;
        m.polygonOffsetUnits = s.units;
        savedOffset.delete(m);
      }
    }
  };

  // The overlay is a child mesh sharing the parent's geometry (no copy; three builds the
  // edge index once per geometry), so cost is one extra line draw per mesh, only while on.
  const syncOverlay = (): void => {
    const draw = overlayOn && current !== "wire";
    for (const e of entries) {
      setOffset(e.original, draw);
      setOffset(e.solid, draw);
      if (!draw) {
        if (e.edges) e.edges.visible = false;
        continue;
      }
      if (!e.edges) {
        e.edges = makeEdgeMesh(e.mesh, edgeMaterial(true));
        e.mesh.add(e.edges);
      }
      if ((e.edges as THREE.InstancedMesh).isInstancedMesh) (e.edges as THREE.InstancedMesh).count = (e.mesh as THREE.InstancedMesh).count;
      e.edges.material = edgeMaterial(current === "solid" || e.lum > OVERLAY_LUM_SPLIT);
      e.edges.visible = true;
    }
  };

  const overrideFor = (e: Entry, mode: "wire" | "solid"): Original => {
    if (mode === "wire") {
      e.wire ??= mapMat(e.original, (s) => makeWireMaterial(s, wireColor));
      return e.wire;
    }
    e.solid ??= mapMat(e.original, (s) => makeSolidMaterial(s, matcap));
    return e.solid;
  };

  const set = (mode: ShadingMode): void => {
    // WIRE/SOLID swap to override materials; PREVIEW and SCENE both keep the
    // authored originals (they differ only in lighting, applied by the component).
    const override = mode === "wire" || mode === "solid";
    for (const e of entries) {
      e.mesh.material = override ? overrideFor(e, mode as "wire" | "solid") : e.original;
    }
    current = mode;
    syncOverlay();
  };

  const setOverlay = (on: boolean): void => {
    overlayOn = on;
    syncOverlay();
  };

  const dispose = (): void => {
    overlayOn = false;
    syncOverlay();
    for (const e of entries) {
      e.edges?.removeFromParent();
    }
    bonesOn = false;
    boneView?.dispose();
    boneView = null;
    overlayDark?.dispose();
    overlayLight?.dispose();
    for (const e of entries) {
      disposeMat(e.wire);
      disposeMat(e.solid);
    }
    matcap?.dispose();
  };

  overlayOn = opts.overlay ?? false;
  set(opts.initial ?? "preview");
  bonesOn = opts.bones ?? false;
  syncBones();
  return {
    set,
    current: () => current,
    setOverlay,
    overlay: () => overlayOn,
    hasBones: () => edges.length > 0,
    setBones: (on) => {
      bonesOn = on;
      syncBones();
    },
    bonesOn: () => bonesOn,
    updateBones: (moved = true) => {
      if (bonesOn && moved) boneView?.update();
    },
    dispose,
  };
}
