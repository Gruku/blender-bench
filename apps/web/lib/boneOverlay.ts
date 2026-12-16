// User intent: let the operator inspect a rigged GLB's skeleton — bones drawn over the model, on top of
// everything, following the playing/scrubbed animation, readable at any model scale (sceneShading owns the toggle).
import * as THREE from "three";

/**
 * One drawn bone: an octahedral stick from `head` to `tail`. A leaf bone has no tail node: a stub continues `from` -> `head`.
 * A bone with neither parent nor child (rigid-part rigs: one unparented bone per part) points along its own local +Y.
 */
export type BoneEdge = { head: THREE.Object3D; tail: THREE.Object3D | null; from: THREE.Object3D | null };

/** Fill / outline colours: a saturated cyan reads on the dark viewport and on light scenes, the near-black outline keeps the shape on pale surfaces. */
export const BONE_FILL = 0x2ec4ff;
export const BONE_OUTLINE = 0x04141f;
export const BONE_FILL_OPACITY = 0.6;
export const BONE_OUTLINE_OPACITY = 0.9;
/** Bone half-width as a share of its length (Blender's octahedral look) -- this is what makes it scale-aware. */
export const BONE_WIDTH = 0.1;
/** Where along the bone the octahedron is widest. */
export const BONE_WAIST = 0.15;
/** A leaf bone's stub is this share of the bone that leads to it. */
export const LEAF_STUB = 0.5;
/** An isolated bone's stick is this share of the rig's extent (the bounding box diagonal of all its joints). */
export const ISOLATED_STICK = 0.04;
/** Floats written per bone: 8 triangles x 3 vertices x 3 coordinates. */
export const FLOATS_PER_BONE = 72;

// Scratch for the octahedron's waist ring (4 corners x xyz): the per-frame path allocates nothing.
const RING = new Float64Array(12);

/**
 * Write the octahedron for a bone head -> tail into `out` at `offset`; returns the floats written
 * (FLOATS_PER_BONE, or 0 when head and tail coincide so nothing degenerate is drawn).
 */
export function writeBoneOctahedron(
  hx: number, hy: number, hz: number,
  tx: number, ty: number, tz: number,
  out: Float32Array | number[], offset: number,
): number {
  const dx = tx - hx;
  const dy = ty - hy;
  const dz = tz - hz;
  const len = Math.hypot(dx, dy, dz);
  if (!(len > 1e-12)) return 0;
  const nx = dx / len;
  const ny = dy / len;
  const nz = dz / len;
  // Any axis not parallel to the bone gives a stable cross product: world Y, or X when the bone is near-vertical.
  const vertical = Math.abs(ny) >= 0.99;
  const hX = vertical ? 1 : 0;
  const hY = vertical ? 0 : 1;
  let ux = ny * 0 - nz * hY;
  let uy = nz * hX - nx * 0;
  let uz = nx * hY - ny * hX;
  const ul = Math.hypot(ux, uy, uz);
  ux /= ul; uy /= ul; uz /= ul;
  const vx = ny * uz - nz * uy;
  const vy = nz * ux - nx * uz;
  const vz = nx * uy - ny * ux;
  const w = len * BONE_WIDTH;
  const mx = hx + dx * BONE_WAIST;
  const my = hy + dy * BONE_WAIST;
  const mz = hz + dz * BONE_WAIST;
  RING[0] = mx + ux * w; RING[1] = my + uy * w; RING[2] = mz + uz * w;
  RING[3] = mx + vx * w; RING[4] = my + vy * w; RING[5] = mz + vz * w;
  RING[6] = mx - ux * w; RING[7] = my - uy * w; RING[8] = mz - uz * w;
  RING[9] = mx - vx * w; RING[10] = my - vy * w; RING[11] = mz - vz * w;
  let o = offset;
  for (let i = 0; i < 4; i++) {
    const r0 = i * 3;
    const r1 = ((i + 1) % 4) * 3;
    // head, ring[i], ring[i+1]
    out[o++] = hx; out[o++] = hy; out[o++] = hz;
    out[o++] = RING[r0]; out[o++] = RING[r0 + 1]; out[o++] = RING[r0 + 2];
    out[o++] = RING[r1]; out[o++] = RING[r1 + 1]; out[o++] = RING[r1 + 2];
    // tail, ring[i+1], ring[i]
    out[o++] = tx; out[o++] = ty; out[o++] = tz;
    out[o++] = RING[r1]; out[o++] = RING[r1 + 1]; out[o++] = RING[r1 + 2];
    out[o++] = RING[r0]; out[o++] = RING[r0 + 1]; out[o++] = RING[r0 + 2];
  }
  return o - offset;
}

/** Every skeleton joint under `root` (GLTFLoader makes a Bone of each node a skin uses), across all skins, once each. */
export function findBones(root: THREE.Object3D): THREE.Bone[] {
  const bones: THREE.Bone[] = [];
  root.traverse((o) => {
    if ((o as THREE.Bone).isBone) bones.push(o as THREE.Bone);
  });
  return bones;
}

function boneParent(b: THREE.Object3D): THREE.Object3D | null {
  for (let p = b.parent; p; p = p.parent) if ((p as THREE.Bone).isBone) return p;
  return null;
}

/** The sticks to draw: one per parent -> child bone link, plus a stub for each leaf so the chain's end is visible. */
export function boneEdges(bones: THREE.Bone[]): BoneEdge[] {
  const edges: BoneEdge[] = [];
  const hasChild = new Set<THREE.Object3D>();
  for (const b of bones) {
    const p = boneParent(b);
    if (!p) continue;
    hasChild.add(p);
    edges.push({ head: p, tail: b, from: null });
  }
  for (const b of bones) {
    const p = boneParent(b);
    if (p && !hasChild.has(b)) edges.push({ head: b, tail: null, from: p });
    else if (!p && !hasChild.has(b)) edges.push({ head: b, tail: null, from: null });
  }
  return edges;
}

export type BoneOverlay = {
  /** Add this to the model root; it draws nothing until `update` has run. */
  object: THREE.Group;
  /** Number of sticks (not counting degenerate ones skipped this frame). */
  count(): number;
  /** Re-read the bones' current world poses (call after the animation mixer ticked, once per frame). */
  update(): void;
  dispose(): void;
};

/** Build the overlay for a set of edges. Geometry is dynamic and shared by the fill and outline meshes. */
export function createBoneOverlay(edges: BoneEdge[]): BoneOverlay {
  const positions = new Float32Array(edges.length * FLOATS_PER_BONE);
  const attr = new THREE.BufferAttribute(positions, 3);
  attr.setUsage(THREE.DynamicDrawUsage);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", attr);
  geometry.setDrawRange(0, 0);

  const common = { transparent: true, depthTest: false, depthWrite: false } as const;
  const fillMat = new THREE.MeshBasicMaterial({ ...common, color: BONE_FILL, opacity: BONE_FILL_OPACITY, side: THREE.DoubleSide });
  const lineMat = new THREE.MeshBasicMaterial({ ...common, color: BONE_OUTLINE, opacity: BONE_OUTLINE_OPACITY, wireframe: true });

  const group = new THREE.Group();
  group.name = "bone-overlay";
  for (const [mat, order] of [[fillMat, 10], [lineMat, 11]] as const) {
    const m = new THREE.Mesh(geometry, mat);
    m.frustumCulled = false; // positions change every frame; no bounding sphere to trust
    m.renderOrder = order;
    m.raycast = () => {};
    m.castShadow = false;
    m.receiveShadow = false;
    m.userData.wireOverlay = true; // other model traversals (shading entries) skip overlay meshes
    m.userData.boneOverlay = true;
    group.add(m);
  }

  const inv = new THREE.Matrix4();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  // Reads a node's world position into `out`, in the overlay's space. World matrices are fresh: update() refreshed them once.
  const posOf = (o: THREE.Object3D, out: THREE.Vector3) => out.setFromMatrixPosition(o.matrixWorld).applyMatrix4(inv);
  let drawn = 0;
  // Length of an isolated bone's stick: a share of the rig's extent in rest pose, measured on the first update.
  let isolatedLen = -1;
  const measure = (): number => {
    const box = new THREE.Box3();
    for (const e of edges) {
      box.expandByPoint(posOf(e.head, a));
      if (e.tail) box.expandByPoint(posOf(e.tail, a));
      if (e.from) box.expandByPoint(posOf(e.from, a));
    }
    const diag = box.isEmpty() ? 0 : box.getSize(a).length();
    return diag > 0 ? diag * ISOLATED_STICK : 0.1;
  };

  const update = (): void => {
    // One refresh of the whole model's world matrices (the bones live in it), then plain reads: no per-bone parent walks.
    (group.parent ?? group).updateMatrixWorld();
    group.updateWorldMatrix(true, false);
    inv.copy(group.matrixWorld).invert();
    if (isolatedLen < 0) isolatedLen = measure();
    let o = 0;
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      posOf(e.head, a);
      if (e.tail) posOf(e.tail, b);
      else if (e.from) {
        posOf(e.from, c);
        b.copy(a).sub(c).multiplyScalar(LEAF_STUB).add(a);
      } else {
        // Local +Y of the bone, in the overlay's space.
        c.set(0, 1, 0).transformDirection(e.head.matrixWorld).transformDirection(inv);
        b.copy(a).addScaledVector(c, isolatedLen);
      }
      o += writeBoneOctahedron(a.x, a.y, a.z, b.x, b.y, b.z, positions, o);
    }
    drawn = o / FLOATS_PER_BONE;
    geometry.setDrawRange(0, o / 3);
    attr.needsUpdate = true;
  };

  const dispose = (): void => {
    group.removeFromParent();
    geometry.dispose();
    fillMat.dispose();
    lineMat.dispose();
  };

  return { object: group, count: () => drawn, update, dispose };
}
