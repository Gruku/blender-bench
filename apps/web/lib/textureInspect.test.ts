// User intent: pin the texture inspector's pure logic: what a GLB's textures are called, which material slots use them, how big they
// are, and how the channel filter and zoom behave, without needing WebGL.
import { describe, expect, it } from "vitest";
import {
  applyChannel, centred, collectMaterials, clampZoom, describeTexture, fitScale, formatBytes, formatLabel, gltfTextureMeta, imageSize, listTextures,
  materialSlots, summarizeUses, zoomAt, visibleRect, anonymizeEntries, MAX_ZOOM, MIN_ZOOM, type MaterialLike, type TextureLike,
} from "./textureInspect";

const tex = (over: Record<string, unknown> = {}): TextureLike & { isTexture: true } =>
  ({ isTexture: true, name: "", image: { width: 512, height: 256 }, userData: { mimeType: "image/png" }, source: {}, ...over }) as TextureLike & { isTexture: true };
const mat = (name: string, props: Record<string, unknown>): MaterialLike => ({ name, ...props });

describe("collectMaterials", () => {
  it("gathers each material once, from single and array materials", () => {
    const a = mat("A", {});
    const b = mat("B", {});
    const objs = [{ material: a }, { material: [a, b] }, {}, { material: null }];
    expect(collectMaterials({ traverse: (fn) => objs.forEach(fn) })).toEqual([a, b]);
  });
});

describe("materialSlots", () => {
  it("names the slots the way glTF does and skips non-textures", () => {
    const base = tex();
    const normal = tex();
    const slots = materialSlots(mat("Body", { map: base, normalMap: normal, aoMap: null, color: { r: 1 } }));
    expect(slots.map((s) => s.slot)).toEqual(["Base colour", "Normal"]);
  });
  it("reports a shared metalness/roughness image as one Metallic-roughness slot", () => {
    const orm = tex();
    expect(materialSlots(mat("M", { metalnessMap: orm, roughnessMap: orm })).map((s) => s.slot)).toEqual(["Metallic-roughness"]);
  });
  it("keeps Metalness and Roughness apart when they are different images", () => {
    expect(materialSlots(mat("M", { metalnessMap: tex(), roughnessMap: tex() })).map((s) => s.slot)).toEqual(["Metalness", "Roughness"]);
  });
});

describe("listTextures", () => {
  it("is empty for flat-colour materials", () => {
    expect(listTextures([mat("Flat", { color: { r: 1 } }), mat("Flat2", {})])).toEqual([]);
  });
  it("lists one entry per image with every material and slot that uses it", () => {
    const shared = tex({ name: "atlas" });
    const normal = tex({ name: "n", image: { width: 1024, height: 1024 } });
    const list = listTextures([mat("A", { map: shared, normalMap: normal }), mat("B", { map: shared, emissiveMap: shared })]);
    expect(list).toHaveLength(2);
    const atlas = list.find((e) => e.name === "atlas")!;
    expect(atlas.uses).toEqual([
      { material: "A", slot: "Base colour" },
      { material: "B", slot: "Base colour" },
      { material: "B", slot: "Emissive" },
    ]);
    expect(atlas).toMatchObject({ width: 512, height: 256, format: "PNG", previewable: true });
  });
  it("counts two Texture objects over one source once (a sampler difference must not double it)", () => {
    const source = {};
    const a = tex({ source });
    const b = tex({ source });
    expect(listTextures([mat("A", { map: a }), mat("B", { map: b })])).toHaveLength(1);
  });
  it("counts a material shared by several meshes once", () => {
    const m = mat("A", { map: tex() });
    expect(listTextures([m, m, { ...m }])[0].uses).toHaveLength(1);
  });
  it("puts base colour first, then the other slots", () => {
    const list = listTextures([mat("A", { normalMap: tex({ name: "n" }), aoMap: tex({ name: "ao" }), map: tex({ name: "c" }) })]);
    expect(list.map((e) => e.name)).toEqual(["c", "n", "ao"]);
  });
  it("takes MIME and byte size from the file's own record, and names anonymous textures", () => {
    const t = tex({ userData: {} });
    const [e] = listTextures([mat("A", { map: t })], () => ({ mime: "image/webp", bytes: 2048, name: null }));
    expect(e).toMatchObject({ format: "WebP", bytes: 2048, name: "Texture 1" });
    expect(describeTexture(e)).toBe("512 × 256 · WebP · 2.0 KB");
  });
  it("ignores a data: URI used as a name", () => {
    const [e] = listTextures([mat("A", { map: tex({ name: "data:image/png;base64,xx" }) })]);
    expect(e.name).toBe("Texture 1");
  });
  it("marks GPU-compressed and zero-sized images as not previewable", () => {
    const ktx = tex({ isCompressedTexture: true, userData: {}, image: { width: 256, height: 256 } });
    const closed = tex({ image: { width: 0, height: 0 } });
    const [a, b] = listTextures([mat("A", { map: ktx, normalMap: closed })]);
    expect(a).toMatchObject({ previewable: false, format: "KTX2" });
    expect(b.previewable).toBe(false);
  });
});

describe("gltfTextureMeta", () => {
  const t = tex();
  const parser = {
    associations: new Map([[t, { textures: 1 }]]),
    json: {
      textures: [{ source: 0 }, { source: 0, extensions: { EXT_texture_webp: { source: 1 } } }],
      images: [{ mimeType: "image/png", bufferView: 0 }, { mimeType: "image/webp", bufferView: 1, name: "albedo" }],
      bufferViews: [{ byteLength: 10 }, { byteLength: 4096 }],
    },
  };
  it("follows the extension source to the image the viewer actually decoded", () => {
    expect(gltfTextureMeta(parser, t)).toEqual({ mime: "image/webp", bytes: 4096, name: "albedo" });
  });
  it("measures an embedded data URI", () => {
    const p = { associations: new Map([[t, { textures: 0 }]]), json: { textures: [{ source: 0 }], images: [{ uri: "data:image/png;base64,QUJD" }] } };
    expect(gltfTextureMeta(p, t).bytes).toBe(3);
  });
  it("is empty when the parser does not know the texture", () => {
    expect(gltfTextureMeta(parser, tex())).toEqual({});
    expect(gltfTextureMeta(null, t)).toEqual({});
  });
});

describe("labels", () => {
  it("formats bytes and mime", () => {
    expect(formatBytes(null)).toBe("size unknown");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(412 * 1024)).toBe("412 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatLabel("image/jpeg")).toBe("JPEG");
    expect(formatLabel(null)).toBe("unknown");
  });
  it("reads image size from any decoded image kind", () => {
    expect(imageSize({ naturalWidth: 10, naturalHeight: 20 })).toEqual({ width: 10, height: 20 });
    expect(imageSize({ width: 4, height: 8 })).toEqual({ width: 4, height: 8 });
    expect(imageSize(null)).toEqual({ width: 0, height: 0 });
  });
  it("summarizes uses slot first", () => {
    expect(summarizeUses([{ material: "A", slot: "Normal" }, { material: "B", slot: "Normal" }, { material: "C", slot: "Normal" }, { material: "A", slot: "Emissive" }]))
      .toBe("Normal · A, B +1 | Emissive · A");
  });
});

describe("applyChannel", () => {
  const px = new Uint8ClampedArray([10, 20, 30, 40, 200, 100, 50, 255]);
  it("keeps colour and alpha for RGB (a copy, not the source)", () => {
    const out = applyChannel(px, "rgb");
    expect([...out]).toEqual([...px]);
    expect(out).not.toBe(px);
  });
  it("shows a single channel as opaque grey", () => {
    expect([...applyChannel(px, "g")]).toEqual([20, 20, 20, 255, 100, 100, 100, 255]);
    expect([...applyChannel(px, "r")].slice(0, 4)).toEqual([10, 10, 10, 255]);
    expect([...applyChannel(px, "b")].slice(4)).toEqual([50, 50, 50, 255]);
    expect([...applyChannel(px, "a")]).toEqual([40, 40, 40, 255, 255, 255, 255, 255]);
  });
});

describe("pan and zoom", () => {
  it("fits the whole image, enlarging small ones up to 8x", () => {
    expect(fitScale(1000, 500, 500, 500)).toBe(0.5);
    expect(fitScale(64, 64, 640, 640)).toBe(8);
    expect(fitScale(0, 0, 100, 100)).toBe(1);
  });
  it("centres the image in the box", () => {
    expect(centred(100, 50, 300, 200, 2)).toEqual({ scale: 2, x: 50, y: 50 });
  });
  it("zooms about the pointer so the point under it stays put", () => {
    const v = { scale: 1, x: 10, y: 20 };
    const z = zoomAt(v, 2, 110, 120);
    // image point under the pointer before: (110-10)/1 = 100 ; after: (110 - z.x)/z.scale
    expect((110 - z.x) / z.scale).toBeCloseTo(100);
    expect((120 - z.y) / z.scale).toBeCloseTo(100);
    expect(z.scale).toBe(2);
  });
  it("clamps zoom", () => {
    expect(clampZoom(1000)).toBe(MAX_ZOOM);
    expect(clampZoom(0)).toBe(MIN_ZOOM);
    expect(zoomAt({ scale: MAX_ZOOM, x: 0, y: 0 }, 2, 0, 0).scale).toBe(MAX_ZOOM);
  });
});

describe("visibleRect", () => {
  it("is the whole image when it fits, in image and box pixels", () => {
    expect(visibleRect({ scale: 0.5, x: 10, y: 20 }, 100, 80, 300, 200)).toEqual({ dx: 10, dy: 20, dw: 50, dh: 40, sx: 0, sy: 0, sw: 100, sh: 80 });
  });
  it("clips to the box when zoomed in and maps back to the source area", () => {
    // 1000 px image at 4x, panned so image x=100 sits at the box's left edge.
    const r = visibleRect({ scale: 4, x: -400, y: 0 }, 1000, 1000, 300, 200)!;
    expect(r).toMatchObject({ dx: 0, dy: 0, dw: 300, dh: 200, sx: 100, sy: 0, sw: 75, sh: 50 });
  });
  it("never needs more pixels than the box, however large the image", () => {
    const r = visibleRect({ scale: 1, x: 0, y: 0 }, 8192, 8192, 400, 300)!;
    expect(r.dw * r.dh).toBeLessThanOrEqual(400 * 300);
  });
  it("is null when the image is off screen or the box is empty", () => {
    expect(visibleRect({ scale: 1, x: 500, y: 0 }, 100, 100, 300, 200)).toBeNull();
    expect(visibleRect({ scale: 1, x: 0, y: 0 }, 100, 100, 0, 200)).toBeNull();
  });
});

describe("anonymizeEntries", () => {
  it("replaces every authored name with a numbered generic one and keeps the slots", () => {
    const shared = tex({ name: "secret_hull" });
    const list = listTextures([mat("Dragon Scales", { map: shared, normalMap: tex({ name: "secret_n" }) }), mat("Dragon Eyes", { emissiveMap: tex({ name: "secret_e" }) })]);
    const anon = anonymizeEntries(list);
    expect(anon.map((e) => e.name)).toEqual(["Texture 1", "Texture 2", "Texture 3"]);
    expect(anon.flatMap((e) => e.uses)).toEqual([
      { slot: "Base colour", material: "Material 1" },
      { slot: "Normal", material: "Material 1" },
      { slot: "Emissive", material: "Material 2" },
    ]);
    expect(JSON.stringify(anon.map((e) => [e.name, e.uses]))).not.toMatch(/secret|Dragon/);
    expect(anon[0]).toMatchObject({ width: 512, format: "PNG" });
  });
});
