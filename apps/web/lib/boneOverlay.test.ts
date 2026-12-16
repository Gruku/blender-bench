// User intent: guard the bone overlay's geometry, skeleton detection (all skins, leaf stubs), pose-following and cleanup.
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  boneEdges,
  createBoneOverlay,
  FLOATS_PER_BONE,
  findBones,
  writeBoneOctahedron,
} from "./boneOverlay";
import { createShadingController } from "./sceneShading";

/** A chain of bones along +Y spaced `gap` apart; returns the root group and the bones. */
function chain(n: number, gap = 1, at = new THREE.Vector3()): { root: THREE.Group; bones: THREE.Bone[] } {
  const root = new THREE.Group();
  const bones: THREE.Bone[] = [];
  let parent: THREE.Object3D = root;
  for (let i = 0; i < n; i++) {
    const b = new THREE.Bone();
    b.position.set(i === 0 ? at.x : 0, i === 0 ? at.y : gap, i === 0 ? at.z : 0);
    parent.add(b);
    bones.push(b);
    parent = b;
  }
  return { root, bones };
}

describe("writeBoneOctahedron", () => {
  it("writes 8 triangles whose apexes are the head and tail", () => {
    const out = new Float32Array(FLOATS_PER_BONE);
    expect(writeBoneOctahedron(0, 0, 0, 0, 2, 0, out, 0)).toBe(FLOATS_PER_BONE);
    const verts = Array.from({ length: 24 }, (_, i) => [out[i * 3], out[i * 3 + 1], out[i * 3 + 2]]);
    expect(verts.filter((v) => v[0] === 0 && v[1] === 0 && v[2] === 0)).toHaveLength(4);
    expect(verts.filter((v) => v[0] === 0 && v[1] === 2 && v[2] === 0)).toHaveLength(4);
  });

  it("scales its width with the bone length so tiny and huge rigs both read", () => {
    const width = (len: number) => {
      const out: number[] = [];
      writeBoneOctahedron(0, 0, 0, 0, len, 0, out, 0);
      let max = 0;
      for (let i = 0; i < out.length; i += 3) max = Math.max(max, Math.hypot(out[i], out[i + 2]));
      return max / len;
    };
    expect(width(0.001)).toBeCloseTo(width(1000), 6);
    expect(width(1)).toBeGreaterThan(0.05);
  });

  it("is stable for a bone along the helper axis and skips a zero-length bone", () => {
    const out = new Float32Array(FLOATS_PER_BONE);
    expect(writeBoneOctahedron(0, 0, 0, 0, 0, 0, out, 0)).toBe(0);
    expect(writeBoneOctahedron(0, 0, 0, 0, 5, 0, out, 0)).toBe(FLOATS_PER_BONE);
    expect(Array.from(out).every(Number.isFinite)).toBe(true);
    writeBoneOctahedron(0, 0, 0, 3, 0.0001, 0, out, 0);
    expect(Array.from(out).every(Number.isFinite)).toBe(true);
  });
});

describe("findBones / boneEdges", () => {
  it("finds the bones of every skin once, and none in a skeleton-less model", () => {
    const a = chain(3);
    const b = chain(2);
    const root = new THREE.Group();
    root.add(a.root, b.root);
    expect(findBones(root)).toHaveLength(5);
    expect(findBones(new THREE.Group().add(new THREE.Mesh()))).toHaveLength(0);
  });

  it("links each bone to its nearest bone ancestor (skipping plain nodes) and adds a stub to each leaf", () => {
    const root = new THREE.Group();
    const top = new THREE.Bone();
    const node = new THREE.Object3D(); // non-bone node between two bones
    const low = new THREE.Bone();
    root.add(top);
    top.add(node);
    node.add(low);
    const edges = boneEdges(findBones(root));
    expect(edges).toHaveLength(2);
    expect(edges.some((e) => e.head === top && e.tail === low)).toBe(true);
    expect(edges.some((e) => e.head === low && e.tail === null && e.from === top)).toBe(true);
  });

  it("draws a branching joint once per child", () => {
    const root = new THREE.Group();
    const hip = new THREE.Bone();
    const l = new THREE.Bone();
    const r = new THREE.Bone();
    root.add(hip);
    hip.add(l, r);
    const edges = boneEdges(findBones(root));
    expect(edges.filter((e) => e.head === hip)).toHaveLength(2);
    expect(edges).toHaveLength(4); // hip->l, hip->r, stub l, stub r
  });
});

describe("rigid-part rigs (one unparented bone per part)", () => {
  function parts(scale = 1) {
    const root = new THREE.Group();
    const bones = [0, 1, 2].map((i) => {
      const b = new THREE.Bone();
      b.position.set(i * 10 * scale, 0, 0);
      root.add(b);
      return b;
    });
    return { root, bones };
  }

  it("draws an isolated bone as a stick along its own +Y, sized by the rig's extent", () => {
    for (const scale of [0.01, 1, 100]) {
      const { root, bones } = parts(scale);
      bones[1].rotation.z = Math.PI / 2; // local +Y now points along world -X
      const edges = boneEdges(bones);
      expect(edges).toHaveLength(3);
      const ov = createBoneOverlay(edges);
      root.add(ov.object);
      ov.update();
      expect(ov.count()).toBe(3);
      const arr = (ov.object.children[0] as THREE.Mesh).geometry.getAttribute("position").array as Float32Array;
      // Second stick: its first triangle starts at head (bone 1) and the 5th vertex is the tail.
      const o = FLOATS_PER_BONE;
      const head = new THREE.Vector3(arr[o], arr[o + 1], arr[o + 2]);
      const tail = new THREE.Vector3(arr[o + 9], arr[o + 10], arr[o + 11]);
      expect(head.x).toBeCloseTo(10 * scale, 4);
      const len = tail.clone().sub(head);
      expect(len.x).toBeLessThan(0); // rotated: points toward -X
      expect(len.length()).toBeCloseTo(20 * scale * 0.04, 3); // 4% of the 20-unit rig extent
    }
  });

  it("makes the toggle available for such a rig", () => {
    expect(createShadingController(parts().root).hasBones()).toBe(true);
  });
});

describe("createBoneOverlay", () => {
  it("skips the pose read while told nothing moved, and reads it when something did", () => {
    const { root, bones } = chain(3);
    const c = createShadingController(root, { bones: true });
    const attr = (root.children.find((o) => o.name === "bone-overlay")!.children[0] as THREE.Mesh).geometry.getAttribute("position") as THREE.BufferAttribute;
    const before = Array.from(attr.array);
    bones[2].position.z = 3;
    c.updateBones(false);
    expect(Array.from(attr.array)).toEqual(before);
    c.updateBones(true);
    expect(Array.from(attr.array)).not.toEqual(before);
  });

  it("refreshes world matrices itself, so a moved ancestor is picked up without a render", () => {
    const { root, bones } = chain(2);
    const ov = createBoneOverlay(boneEdges(bones));
    root.add(ov.object);
    ov.update();
    const arr = (ov.object.children[0] as THREE.Mesh).geometry.getAttribute("position").array as Float32Array;
    expect(arr[1]).toBeCloseTo(0);
    bones[0].position.y = 5; // no updateMatrixWorld call here
    ov.update();
    expect(arr[1]).toBeCloseTo(5);
  });

  it("draws every stick after update and follows the pose when a bone moves", () => {
    const { root, bones } = chain(3);
    const ov = createBoneOverlay(boneEdges(bones));
    root.add(ov.object);
    ov.update();
    expect(ov.count()).toBe(3); // 2 links + 1 leaf stub
    const mesh = ov.object.children[0] as THREE.Mesh;
    const pos = () => Array.from((mesh.geometry.getAttribute("position") as THREE.BufferAttribute).array.slice(0, 72));
    const before = pos();
    bones[1].position.x = 2;
    ov.update();
    expect(pos()).not.toEqual(before);
  });

  it("keeps world positions right when the model root is moved and scaled", () => {
    const { root, bones } = chain(2);
    root.position.set(10, 0, 0);
    root.scale.setScalar(2);
    const ov = createBoneOverlay(boneEdges(bones));
    root.add(ov.object);
    root.updateMatrixWorld(true);
    ov.update();
    const mesh = ov.object.children[0] as THREE.Mesh;
    const arr = (mesh.geometry.getAttribute("position") as THREE.BufferAttribute).array;
    // First triangle's apex is the head (bone 0 at the root origin) in LOCAL space; the mesh's matrixWorld maps it to world.
    const v = new THREE.Vector3(arr[0], arr[1], arr[2]).applyMatrix4(mesh.matrixWorld);
    expect(v.x).toBeCloseTo(10);
    expect(v.y).toBeCloseTo(0);
  });

  it("renders on top: no depth test or write, transparent, un-pickable, never culled", () => {
    const { root, bones } = chain(2);
    const ov = createBoneOverlay(boneEdges(bones));
    root.add(ov.object);
    for (const m of ov.object.children as THREE.Mesh[]) {
      const mat = m.material as THREE.MeshBasicMaterial;
      expect(mat.depthTest).toBe(false);
      expect(mat.depthWrite).toBe(false);
      expect(mat.transparent).toBe(true);
      expect(m.frustumCulled).toBe(false);
      const hits: THREE.Intersection[] = [];
      m.raycast(new THREE.Raycaster(), hits);
      expect(hits).toHaveLength(0);
    }
  });

  it("dispose detaches it from the model", () => {
    const { root, bones } = chain(2);
    const ov = createBoneOverlay(boneEdges(bones));
    root.add(ov.object);
    ov.dispose();
    expect(ov.object.parent).toBeNull();
  });
});

describe("shading controller bones", () => {
  function rigged() {
    const { root, bones } = chain(3);
    const mesh = new THREE.SkinnedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    mesh.add(bones[0]);
    mesh.bind(new THREE.Skeleton(bones));
    root.add(mesh);
    return { root, bones, mesh };
  }

  it("offers bones only when the model has a skeleton", () => {
    expect(createShadingController(new THREE.Group().add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()))).hasBones()).toBe(false);
    expect(createShadingController(rigged().root).hasBones()).toBe(true);
  });

  it("allocates nothing until switched on, then adds a visible overlay in every mode", () => {
    const { root } = rigged();
    const before = root.children.length;
    const c = createShadingController(root);
    expect(root.children.length).toBe(before);
    c.setBones(true);
    expect(c.bonesOn()).toBe(true);
    const group = root.children.find((o) => o.name === "bone-overlay")!;
    expect(group.visible).toBe(true);
    for (const mode of ["preview", "scene", "solid", "wire"] as const) {
      c.set(mode);
      expect(group.visible).toBe(true);
    }
    c.setBones(false);
    expect(group.visible).toBe(false);
  });

  it("is independent of the wireframe overlay and does not count as a model mesh", () => {
    const { root, mesh } = rigged();
    const c = createShadingController(root, { overlay: true, bones: true });
    c.set("solid");
    expect(c.overlay()).toBe(true);
    expect(c.bonesOn()).toBe(true);
    // The bone meshes are skipped by the shading entries: the skinned mesh keeps exactly one edge overlay.
    expect(mesh.children.filter((o) => o.userData.wireOverlay)).toHaveLength(1);
  });

  it("updateBones follows the pose; dispose removes the overlay", () => {
    const { root, bones } = rigged();
    const c = createShadingController(root, { bones: true });
    const group = root.children.find((o) => o.name === "bone-overlay") as THREE.Group;
    const attr = (group.children[0] as THREE.Mesh).geometry.getAttribute("position") as THREE.BufferAttribute;
    const before = Array.from(attr.array);
    bones[2].position.z = 3;
    c.updateBones();
    expect(Array.from(attr.array)).not.toEqual(before);
    c.dispose();
    expect(group.parent).toBeNull();
  });
});
