import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { countGeometry, formatStats } from "./sceneStats";

/** A non-indexed triangle soup: `n` triangles = 3n position vertices, no index. */
function triSoup(n: number): THREE.Mesh {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(n * 3 * 3), 3));
  return new THREE.Mesh(geo);
}

describe("countGeometry", () => {
  it("counts an indexed box (24 verts, 12 tris)", () => {
    const box = new THREE.Mesh(new THREE.BoxGeometry());
    expect(countGeometry(box)).toEqual({ tris: 12, verts: 24 });
  });

  it("counts a non-indexed soup from the position buffer", () => {
    expect(countGeometry(triSoup(5))).toEqual({ tris: 5, verts: 15 });
  });

  it("sums across a hierarchy of meshes", () => {
    const root = new THREE.Group();
    const child = new THREE.Group();
    child.add(triSoup(2)); // 2 tris, 6 verts
    root.add(child);
    root.add(new THREE.Mesh(new THREE.BoxGeometry())); // 12 tris, 24 verts
    expect(countGeometry(root)).toEqual({ tris: 14, verts: 30 });
  });

  it("multiplies an InstancedMesh by its instance count", () => {
    // BoxGeometry = 12 tris / 24 verts, scattered across 10 instances.
    const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 10);
    expect(countGeometry(inst)).toEqual({ tris: 120, verts: 240 });
  });

  it("ignores non-mesh objects (lights, empties, points)", () => {
    const root = new THREE.Group();
    root.add(new THREE.DirectionalLight());
    root.add(new THREE.Object3D());
    root.add(triSoup(3));
    expect(countGeometry(root)).toEqual({ tris: 3, verts: 9 });
  });

  it("returns zero for an empty scene", () => {
    expect(countGeometry(new THREE.Group())).toEqual({ tris: 0, verts: 0 });
  });
});

describe("formatStats", () => {
  it("thousands-separates both counts", () => {
    expect(formatStats({ tris: 12345, verts: 6789 })).toBe("▲ 12,345 tris · 6,789 verts");
  });

  it("handles small counts without separators", () => {
    expect(formatStats({ tris: 12, verts: 24 })).toBe("▲ 12 tris · 24 verts");
  });
});
