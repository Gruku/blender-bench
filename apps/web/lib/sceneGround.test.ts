import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { buildGround, enableMeshShadows, frameLightShadow, setupKeyShadow } from "./sceneGround";

function boxFrom(min: [number, number, number], max: [number, number, number]): THREE.Box3 {
  return new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max));
}

describe("buildGround", () => {
  it("sits at the model base, centered under it, sized to the model", () => {
    const box = boxFrom([2, 4, 2], [6, 10, 6]); // center (4,7,4), base y=4, span 4
    const group = buildGround(box);
    const grid = group.children.find((c) => c instanceof THREE.GridHelper)!;
    const catcher = group.children.find((c) => (c as THREE.Mesh).isMesh) as THREE.Mesh;
    expect(grid.position.x).toBe(4);
    expect(grid.position.z).toBe(4);
    expect(grid.position.y).toBe(4); // model base, not center
    expect(catcher.position.y).toBe(4);
    // Extent scales with the model (span 4 → extent 24), so it reads at any scale.
    const geom = catcher.geometry as THREE.PlaneGeometry;
    expect(geom.parameters.width).toBe(24);
  });

  it("catcher uses a receive-only ShadowMaterial", () => {
    const catcher = buildGround(boxFrom([-1, -1, -1], [1, 1, 1])).children.find(
      (c) => (c as THREE.Mesh).isMesh,
    ) as THREE.Mesh;
    expect(catcher.material).toBeInstanceOf(THREE.ShadowMaterial);
    expect(catcher.receiveShadow).toBe(true);
    expect(catcher.castShadow).toBe(false);
  });
});

describe("enableMeshShadows", () => {
  it("marks every mesh as caster and receiver, returning the count", () => {
    const root = new THREE.Group();
    const a = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    const b = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    root.add(a, b, new THREE.Object3D()); // a non-mesh child is ignored
    expect(enableMeshShadows(root)).toBe(2);
    for (const m of [a, b]) {
      expect(m.castShadow).toBe(true);
      expect(m.receiveShadow).toBe(true);
    }
  });
});

describe("frameLightShadow", () => {
  it("frames a directional light's orthographic shadow camera to the box", () => {
    const light = new THREE.DirectionalLight();
    frameLightShadow(light, boxFrom([-2, -2, -2], [2, 2, 2])); // maxDim 4 → radius 2.48
    const cam = light.shadow.camera;
    expect(cam.right).toBeCloseTo(2.48, 2);
    expect(cam.left).toBeCloseTo(-2.48, 2);
    expect(light.shadow.mapSize.width).toBe(2048);
    expect(light.shadow.bias).toBeLessThan(0);
  });

  it("is a no-op for lights without a shadow (hemisphere)", () => {
    expect(() => frameLightShadow(new THREE.HemisphereLight(), boxFrom([0, 0, 0], [1, 1, 1]))).not.toThrow();
  });
});

describe("setupKeyShadow", () => {
  it("preserves the light's direction while re-centering on the model", () => {
    const key = new THREE.DirectionalLight();
    key.position.set(5, 10, 7); // original placement (target at origin)
    const originalDir = new THREE.Vector3().subVectors(new THREE.Vector3(), key.position).normalize();

    const target = new THREE.Object3D();
    const box = boxFrom([10, 10, 10], [14, 14, 14]); // center (12,12,12)
    setupKeyShadow(key, target, box);

    expect(target.position.x).toBe(12);
    expect(key.target).toBe(target);
    // Direction from key toward its (new) target must equal the original ray.
    const newDir = new THREE.Vector3().subVectors(target.position, key.position).normalize();
    expect(newDir.x).toBeCloseTo(originalDir.x, 5);
    expect(newDir.y).toBeCloseTo(originalDir.y, 5);
    expect(newDir.z).toBeCloseTo(originalDir.z, 5);
  });
});
