import * as THREE from "three";

/**
 * Geometry complexity of a loaded GLB — total triangles and vertices across every
 * mesh. Surfaced as small viewport chrome so a voter can weigh how much geometry a
 * contestant actually built (a dense scene vs. a few blocks reads very differently
 * for the same silhouette). Pure/three-only so it unit-tests on synthetic geometry.
 */
export type GeometryStats = { tris: number; verts: number };

/**
 * Sum triangles + vertices over all meshes under `root`. Triangle count comes from
 * the index buffer when present (index/3), else the position count (/3) for a
 * non-indexed soup. InstancedMesh multiplies by its live instance count so a scene
 * scattered from one geometry reports its real on-screen weight, not the base mesh.
 */
export function countGeometry(root: THREE.Object3D): GeometryStats {
  let tris = 0;
  let verts = 0;
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const geo = mesh.geometry as THREE.BufferGeometry;
    const pos = geo.getAttribute("position");
    if (!pos) return;
    const instances = (mesh as THREE.InstancedMesh).isInstancedMesh
      ? (mesh as THREE.InstancedMesh).count
      : 1;
    const meshTris = geo.index ? geo.index.count / 3 : pos.count / 3;
    verts += pos.count * instances;
    tris += Math.floor(meshTris) * instances;
  });
  return { tris, verts };
}

/** Chrome string: "▲ 12,345 tris · 6,789 verts" (thousands-separated). */
export function formatStats(s: GeometryStats): string {
  return `▲ ${s.tris.toLocaleString("en-US")} tris · ${s.verts.toLocaleString("en-US")} verts`;
}
