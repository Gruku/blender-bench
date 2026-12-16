import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  createShadingController,
  nextShadingMode,
  OVERLAY_DARK,
  OVERLAY_LIGHT,
  SOLID_COLOR,
  WIRE_COLOR,
} from "./sceneShading";

function makeScene() {
  const root = new THREE.Group();
  const single = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0x336699, side: THREE.DoubleSide }),
  );
  const multi = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), [
    new THREE.MeshStandardMaterial({ color: 0x111111 }),
    new THREE.MeshStandardMaterial({ color: 0x222222 }),
  ]);
  root.add(single, multi);
  return { root, single, multi };
}

describe("nextShadingMode", () => {
  it("cycles preview → scene → solid → wire → preview", () => {
    expect(nextShadingMode("preview")).toBe("scene");
    expect(nextShadingMode("scene")).toBe("solid");
    expect(nextShadingMode("solid")).toBe("wire");
    expect(nextShadingMode("wire")).toBe("preview");
  });
});

describe("createShadingController", () => {
  it("defaults to preview, leaving authored materials untouched", () => {
    const { root, single } = makeScene();
    const original = single.material;
    const c = createShadingController(root);
    expect(c.current()).toBe("preview");
    expect(single.material).toBe(original);
  });

  it("keeps authored materials in SCENE mode too (lighting-only difference)", () => {
    const { root, single } = makeScene();
    const original = single.material;
    const c = createShadingController(root);
    c.set("wire");
    c.set("scene");
    expect(c.current()).toBe("scene");
    expect(single.material).toBe(original);
  });

  it("wire mode swaps to an unlit wireframe MeshBasicMaterial", () => {
    const { root, single } = makeScene();
    const c = createShadingController(root);
    c.set("wire");
    const m = single.material as unknown as THREE.MeshBasicMaterial;
    expect(m).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(m.wireframe).toBe(true);
    expect(m.color.getHex()).toBe(WIRE_COLOR);
    // Two-sidedness preserved from the source material.
    expect(m.side).toBe(THREE.DoubleSide);
  });

  it("solid mode swaps to a light-independent matcap material", () => {
    const { root, single } = makeScene();
    const c = createShadingController(root);
    c.set("solid");
    const m = single.material as unknown as THREE.MeshMatcapMaterial;
    expect(m).toBeInstanceOf(THREE.MeshMatcapMaterial);
    expect(m.color.getHex()).toBe(SOLID_COLOR);
  });

  it("preserves per-slot materials on multi-material meshes", () => {
    const { root, multi } = makeScene();
    const c = createShadingController(root);
    c.set("wire");
    expect(Array.isArray(multi.material)).toBe(true);
    const arr = multi.material as THREE.Material[];
    expect(arr).toHaveLength(2);
    arr.forEach((m) => expect(m).toBeInstanceOf(THREE.MeshBasicMaterial));
  });

  it("restores the exact original material identity on preview", () => {
    const { root, single, multi } = makeScene();
    const originalSingle = single.material;
    const originalMulti = multi.material;
    const c = createShadingController(root);
    c.set("wire");
    c.set("solid");
    c.set("preview");
    expect(single.material).toBe(originalSingle);
    expect(multi.material).toBe(originalMulti);
  });

  it("reuses cached override materials across mode toggles", () => {
    const { root, single } = makeScene();
    const c = createShadingController(root);
    c.set("wire");
    const firstWire = single.material;
    c.set("preview");
    c.set("wire");
    expect(single.material).toBe(firstWire);
  });

  it("honors an initial mode", () => {
    const { root, single } = makeScene();
    const c = createShadingController(root, { initial: "solid" });
    expect(c.current()).toBe("solid");
    expect(single.material).toBeInstanceOf(THREE.MeshMatcapMaterial);
  });

  it("dispose frees overrides without throwing", () => {
    const { root } = makeScene();
    const c = createShadingController(root);
    c.set("wire");
    c.set("solid");
    expect(() => c.dispose()).not.toThrow();
  });
});

describe("wireframe overlay", () => {
  const overlayOf = (mesh: THREE.Mesh) => mesh.children.find((c) => c.userData.wireOverlay) as THREE.Mesh | undefined;

  it("is off by default and allocates nothing until switched on", () => {
    const { root, single } = makeScene();
    const c = createShadingController(root);
    expect(c.overlay()).toBe(false);
    expect(overlayOf(single)).toBeUndefined();
  });

  it("draws edges over every shaded mode while keeping that mode's materials", () => {
    const { root, single } = makeScene();
    const original = single.material;
    const c = createShadingController(root);
    c.setOverlay(true);
    for (const mode of ["preview", "scene"] as const) {
      c.set(mode);
      expect(single.material).toBe(original);
      expect(overlayOf(single)?.visible).toBe(true);
    }
    c.set("solid");
    expect(single.material).toBeInstanceOf(THREE.MeshMatcapMaterial);
    expect(overlayOf(single)?.visible).toBe(true);
  });

  it("shares the parent's geometry, uses a wireframe material, and cannot be picked", () => {
    const { root, single } = makeScene();
    createShadingController(root, { overlay: true });
    const o = overlayOf(single)!;
    expect(o.geometry).toBe(single.geometry);
    expect((o.material as THREE.MeshBasicMaterial).wireframe).toBe(true);
    const hits: THREE.Intersection[] = [];
    o.raycast(new THREE.Raycaster(), hits);
    expect(hits).toHaveLength(0);
  });

  it("is hidden in WIRE mode (already all edges) and returns after", () => {
    const { root, single } = makeScene();
    const c = createShadingController(root, { overlay: true });
    c.set("wire");
    expect(c.overlay()).toBe(true);
    expect(overlayOf(single)?.visible).toBe(false);
    c.set("preview");
    expect(overlayOf(single)?.visible).toBe(true);
  });

  it("picks dark edges on light surfaces and light edges on dark ones", () => {
    const root = new THREE.Group();
    const light = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0xeeeeee }));
    const dark = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0x101010 }));
    root.add(light, dark);
    const c = createShadingController(root, { overlay: true });
    expect((overlayOf(light)!.material as THREE.MeshBasicMaterial).color.getHex()).toBe(OVERLAY_DARK);
    expect((overlayOf(dark)!.material as THREE.MeshBasicMaterial).color.getHex()).toBe(OVERLAY_LIGHT);
    c.set("solid"); // matcap clay is light: every mesh gets dark edges
    expect((overlayOf(dark)!.material as THREE.MeshBasicMaterial).color.getHex()).toBe(OVERLAY_DARK);
  });

  it("pushes the surface back while on and restores the exact original offset when off", () => {
    const { root, single } = makeScene();
    const mat = single.material as THREE.MeshStandardMaterial;
    mat.polygonOffset = false;
    const c = createShadingController(root);
    c.setOverlay(true);
    expect(mat.polygonOffset).toBe(true);
    expect(mat.polygonOffsetFactor).toBeGreaterThan(0);
    c.setOverlay(false);
    expect(mat.polygonOffset).toBe(false);
    expect(mat.polygonOffsetFactor).toBe(0);
  });

  it("covers skinned meshes with a SkinnedMesh on the same skeleton and bind matrix", () => {
    const root = new THREE.Group();
    const bone = new THREE.Bone();
    const geo = new THREE.BoxGeometry();
    const n = geo.getAttribute("position").count;
    geo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(new Array(n * 4).fill(0), 4));
    geo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(new Array(n).fill([1, 0, 0, 0]).flat(), 4));
    const skinned = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial({ color: 0x888888 }));
    skinned.add(bone);
    skinned.bind(new THREE.Skeleton([bone]));
    root.add(skinned);
    createShadingController(root, { overlay: true });
    const o = overlayOf(skinned) as THREE.SkinnedMesh;
    expect(o.isSkinnedMesh).toBe(true);
    expect(o.skeleton).toBe(skinned.skeleton);
    expect(o.bindMatrix.equals(skinned.bindMatrix)).toBe(true);
    expect(o.geometry).toBe(skinned.geometry);
  });

  it("covers instanced meshes sharing the instance attributes", () => {
    const root = new THREE.Group();
    const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(), 3);
    root.add(inst);
    createShadingController(root, { overlay: true });
    const o = overlayOf(inst) as THREE.InstancedMesh;
    expect(o.isInstancedMesh).toBe(true);
    expect(o.instanceMatrix).toBe(inst.instanceMatrix);
    expect(o.count).toBe(3);
  });

  it("shares morph target influences so edges follow blend shapes", () => {
    const { root, single } = makeScene();
    single.geometry.morphAttributes.position = [single.geometry.getAttribute("position").clone()];
    single.updateMorphTargets();
    createShadingController(root, { overlay: true });
    expect(overlayOf(single)!.morphTargetInfluences).toBe(single.morphTargetInfluences);
  });

  it("dispose removes the overlay meshes and restores offsets", () => {
    const { root, single } = makeScene();
    const mat = single.material as THREE.MeshStandardMaterial;
    const c = createShadingController(root, { overlay: true });
    c.dispose();
    expect(overlayOf(single)).toBeUndefined();
    expect(mat.polygonOffset).toBe(false);
  });
});
