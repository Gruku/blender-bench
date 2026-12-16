// User intent: pin the SPLAT view's hero framing, orbit bounds and URL building without a GPU.
import { describe, expect, it } from "vitest";
import { heroPivotDistance, parseSplatFrame, projectionOffsetFor, rotateByQuat, splatAssetUrls, yUpToZUp, zUpToYUp } from "./splatView";

const IDENT: [number, number, number, number] = [0, 0, 0, 1];

describe("parseSplatFrame", () => {
  it("converts Blender Z-up points to Y-up unless the file says it is already Y-up", () => {
    const z = parseSplatFrame({ hero_target: [1, 2, 3], radius: 4, bounds: [[-1, -2, -3], [5, 6, 7]] });
    expect(z.heroTarget).toEqual([1, 3, -2]);
    expect(z.bounds).toEqual([[-1, -3, -6], [5, 7, 2]]);
    const y = parseSplatFrame({ hero_target: [1, 2, 3], viewer: { up: "y" } });
    expect(y.heroTarget).toEqual([1, 2, 3]);
    expect(zUpToYUp([1, 2, 3])).toEqual([1, 3, -2]);
    expect(z.lodUp).toBe("y"); // the runner bakes the Y-up rotation into the LOD
    expect(parseSplatFrame({ viewer: { lod_up: "z" } }).lodUp).toBe("z");
  });
  it("ignores junk", () => {
    const f = parseSplatFrame({ hero_target: [1, "x", 3], radius: -1, bounds: [[0, 0, 0]] });
    expect(f).toEqual({
      heroTarget: null, center: null, radius: null, bounds: null, lodUp: "y", sceneCenter: null, sceneRadius: null, subjectMethod: null,
    });
    expect(parseSplatFrame(null).heroTarget).toBeNull();
  });
});

describe("parseSplatFrame, active-capture fields", () => {
  it("reads scene_center, scene_radius and subject.method; legacy files give null", () => {
    const f = parseSplatFrame({ radius: 4, scene_center: [1, 2, 3], scene_radius: 30, subject: { method: "importance-v1" } });
    expect(f.sceneCenter).toEqual([1, 3, -2]);
    expect(f.sceneRadius).toBe(30);
    expect(f.subjectMethod).toBe("importance-v1");
    const legacy = parseSplatFrame({ radius: 326, center: [0, 0, 0] });
    expect([legacy.sceneCenter, legacy.sceneRadius, legacy.subjectMethod]).toEqual([null, null, null]);
    expect(parseSplatFrame({ scene_radius: -1, subject: { method: 5 } }).subjectMethod).toBeNull();
  });
});

describe("rotateByQuat", () => {
  it("identity keeps the vector; 90 degrees about Y turns -Z into -X", () => {
    expect(rotateByQuat(IDENT, [0, 0, -1])).toEqual([0, 0, -1]);
    const s = Math.SQRT1_2;
    const r = rotateByQuat([0, s, 0, s], [0, 0, -1]);
    expect(r[0]).toBeCloseTo(-1);
    expect(r[2]).toBeCloseTo(0);
  });
});

describe("heroPivotDistance", () => {
  const cam = { position: [0, 1, 5] as [number, number, number], quaternion: IDENT };
  const frame = { heroTarget: [0, 1, -1] as [number, number, number], center: null, radius: 3, bounds: null, lodUp: "y" as const, sceneCenter: null, sceneRadius: null, subjectMethod: null };
  it("is the distance along the hero axis to the hero target", () => {
    expect(heroPivotDistance(cam, frame)).toBeCloseTo(6);
  });
  it("falls back to the trained centre, then the radius, when the hero target is unusable", () => {
    expect(heroPivotDistance(cam, { ...frame, heroTarget: null, center: [0, 1, 0] })).toBeCloseTo(5);
    expect(heroPivotDistance(cam, { ...frame, heroTarget: [0, 1, 9] })).toBeCloseTo(3); // behind the camera
    expect(heroPivotDistance(cam, { ...frame, heroTarget: null, radius: null })).toBe(3);
  });
});

describe("projectionOffsetFor", () => {
  it("is zero without lens shift and signed like Blender with it", () => {
    const base = { aspect: 1, shiftX: 0, shiftY: 0, sensorFit: "AUTO" as const };
    expect(projectionOffsetFor(base, 800, 600)).toEqual({ x: 0, y: 0 });
    // shift_x > 0: window moves right (+x); shift_y > 0: window moves up (+y). Hero frame 600x600 in 800x600.
    const o = projectionOffsetFor({ ...base, shiftX: 0.1, shiftY: 0.2 }, 800, 600);
    expect(o.x).toBeCloseTo((2 * 60) / 800);
    expect(o.y).toBeCloseTo((2 * 120) / 600);
  });
});

describe("splatAssetUrls", () => {
  it("builds absolute URLs so the engine resolves relative LOD chunks", () => {
    const u = splatAssetUrls("/api/vote-splat/tok/", "https://x.test");
    expect(u.lodMeta).toBe("https://x.test/api/vote-splat/tok/lod/lod-meta.json");
    expect(u.lodBase).toBe("https://x.test/api/vote-splat/tok/lod/");
    expect(u.camera).toBe("https://x.test/api/vote-splat/tok/camera.json");
    // WebP first (a few KB derived from the PNG), the PNG only as the fallback.
    expect(u.sky).toEqual(["https://x.test/api/vote-splat/tok/sky_equirect.webp", "https://x.test/api/vote-splat/tok/sky_equirect.png"]);
  });
});

describe("yUpToZUp", () => {
  it("inverts zUpToYUp", () => {
    const p: [number, number, number] = [1, 2, 3];
    expect(yUpToZUp(zUpToYUp(p))).toEqual(p);
    expect(zUpToYUp(yUpToZUp(p))).toEqual(p);
  });
});
