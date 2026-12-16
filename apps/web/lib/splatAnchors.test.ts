// @vitest-environment jsdom
// User intent: pin the marked-weak-view maths (viewer camera <-> Blender-world anchor), the saved list's calls and the texts.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import {
  addAnchor, anchorDistance, anchorFromShot, anchorLabel, anchorResultLine, announceAnchors, canMark, jobAnchors, listAnchors,
  MAX_ANCHORS, navFromAnchor, onAnchors, rearmAnchor, removeAnchor, squareFovDeg, type Anchor, type CameraShot,
} from "./splatAnchors";
import { rotateByQuat } from "./splatView";

const anchor = (over: Partial<Anchor> = {}): Anchor => ({ id: "a1", position: [0, 4, 1.5], target: [0, 0, 1], fov_deg: 50, note: "", ...over });
const forward = (q: [number, number, number, number]) => rotateByQuat(q, [0, 0, -1]);

describe("camera <-> anchor", () => {
  it("an identity camera looks along Blender +Y (glTF -Z)", () => {
    const shot: CameraShot = { pos: [0, 0, 0], quat: [0, 0, 0, 1], dist: 2, fovY: 50, aspect: 1 };
    const a = anchorFromShot(shot);
    expect(a.position).toEqual([0, 0, 0]);
    expect(a.target[0]).toBeCloseTo(0);
    expect(a.target[1]).toBeCloseTo(2); // (x, y, z)_gltf -> (x, -z, y)_blender: -Z looks along +Y
    expect(a.target[2]).toBeCloseTo(0);
  });

  it("converts a Y-up position to Blender Z-up (the harness hero_pose convention)", () => {
    const shot: CameraShot = { pos: [1, 1.5, 4], quat: [0, 0, 0, 1], dist: 1, fovY: 50, aspect: 1 };
    expect(anchorFromShot(shot).position).toEqual([1, -4, 1.5]);
  });

  it("round-trips a free camera through the anchor and back", () => {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.3, 2.2, 0, "YXZ")); // yaw + pitch, no roll
    const shot: CameraShot = { pos: [3, 1.2, -2], quat: [q.x, q.y, q.z, q.w], dist: 4.5, fovY: 50, aspect: 1.6 };
    const nav = navFromAnchor(anchorFromShot(shot));
    expect(nav.pos.toArray()).toEqual(expect.arrayContaining([expect.closeTo(3, 4), expect.closeTo(1.2, 4), expect.closeTo(-2, 4)]));
    expect(nav.dist).toBeCloseTo(4.5, 3);
    const f0 = forward(shot.quat);
    const f1 = forward([nav.quat.x, nav.quat.y, nav.quat.z, nav.quat.w]);
    f0.forEach((v, i) => expect(f1[i]).toBeCloseTo(v, 4));
    // and the camera stays upright: its local +Y has a positive world-up component
    expect(new THREE.Vector3(0, 1, 0).applyQuaternion(nav.quat).y).toBeGreaterThan(0);
  });

  it("goes to an anchor from Blender coordinates", () => {
    const nav = navFromAnchor(anchor({ position: [0, -4, 1.5], target: [0, 0, 1.5] }));
    expect(nav.pos.toArray()).toEqual([0, 1.5, 4]); // Blender (0,-4,1.5) = glTF (0,1.5,4)
    const f = forward([nav.quat.x, nav.quat.y, nav.quat.z, nav.quat.w]);
    expect(f[2]).toBeCloseTo(-1); // looking toward the origin = glTF -Z
    expect(nav.dist).toBeCloseTo(4);
  });

  it("survives a camera looking straight down", () => {
    const nav = navFromAnchor(anchor({ position: [0, 0, 5], target: [0, 0, 0] }));
    expect(Number.isFinite(nav.quat.x + nav.quat.y + nav.quat.z + nav.quat.w)).toBe(true);
    expect(forward([nav.quat.x, nav.quat.y, nav.quat.z, nav.quat.w])[1]).toBeCloseTo(-1);
  });
});

describe("squareFovDeg", () => {
  it("is the vertical FOV for a landscape viewport and narrows for a portrait one", () => {
    expect(squareFovDeg(50, 1.78)).toBeCloseTo(50, 2);
    expect(squareFovDeg(50, 0.5)).toBeLessThan(squareFovDeg(50, 1));
    expect(squareFovDeg(50, 0.5)).toBeCloseTo((2 * Math.atan(Math.tan((25 * Math.PI) / 180) * 0.5) * 180) / Math.PI, 2);
  });
  it("is clamped to what the harness accepts and tolerates a bad aspect", () => {
    expect(squareFovDeg(170, 1)).toBe(110);
    expect(squareFovDeg(2, 1)).toBe(15);
    expect(squareFovDeg(50, NaN)).toBeCloseTo(50, 2);
  });
});

describe("lists and texts", () => {
  it("trims the note and leaves id and time to the runner", () => {
    const a = anchorFromShot({ pos: [0, 0, 0], quat: [0, 0, 0, 1], dist: 1, fovY: 50, aspect: 1 }, "  back of the dog  ");
    expect(a.note).toBe("back of the dog");
    expect("id" in a).toBe(false);
  });
  it("sends only what the job takes", () => {
    expect(jobAnchors([anchor({ created_at: "x", note: "n" })])).toEqual([{ id: "a1", position: [0, 4, 1.5], target: [0, 0, 1], fov_deg: 50, note: "n" }]);
    // applied anchors (an upgrade already planned for them) are not sent again
    expect(jobAnchors([anchor({ applied_at: "t" }), anchor({ id: "a2" })]).map((a) => a.id)).toEqual(["a2"]);
  });
  it("labels and measures", () => {
    const list = [anchor({ id: "a", note: "back" }), anchor({ id: "b" })];
    expect(anchorLabel(list, "a")).toBe("Weak view 1 · back");
    expect(anchorLabel(list, "b")).toBe("Weak view 2");
    expect(anchorDistance(anchor())).toBeCloseTo(Math.hypot(4, 0.5));
    expect(canMark(list)).toBe(true);
    expect(canMark(Array.from({ length: MAX_ANCHORS }, () => anchor()))).toBe(false);
  });
  it("reads the before / after report", () => {
    expect(anchorResultLine({ id: "a", note: "back", views: 9, before_psnr: 24, after_psnr: 27.5, delta_db: 3.5 }, 0)).toBe(
      "Weak view 1 · back: 24.0 → 27.5 dB (+3.5) · 9 cameras around it");
    expect(anchorResultLine({ id: "a", views: 5, error: "boom" }, 1)).toBe("Weak view 2: 5 cameras around it (before / after not measured)");
    expect(anchorResultLine({ id: "a", before_psnr: 25, after_psnr: 24.5 }, 0)).toContain("(-0.5)");
  });
});

describe("runner calls", () => {
  afterEach(() => vi.unstubAllGlobals());
  const reply = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body });

  it("lists, adds and removes through the runner proxy of the run's holder", async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply({ anchors: [anchor()] }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await listAnchors("run 1", "renderbox")).toEqual([anchor()]);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/dev/runner/api/splat-anchors/run%201?bench_runner=renderbox");
    await addAnchor("r", null, { position: [0, 4, 1.5], target: [0, 0, 1], fov_deg: 50, note: "x" });
    expect(fetchMock.mock.calls[1][0]).toBe("/api/dev/runner/api/splat-anchors/r");
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: "POST", headers: { "content-type": "application/json" } });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).note).toBe("x");
    await removeAnchor("r", "local", "a1");
    expect(fetchMock.mock.calls[2][0]).toBe("/api/dev/runner/api/splat-anchors/r/a1?bench_runner=local");
    expect(fetchMock.mock.calls[2][1].method).toBe("DELETE");
  });

  it("surfaces the runner's error text", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply({ error: "this run already has 12 marked views" }, false, 400)));
    await expect(addAnchor("r", null, { position: [0, 4, 1], target: [0, 0, 0], fov_deg: 50, note: "" })).rejects.toThrow("12 marked views");
  });

  it("tells every listener of one run, and only that run", () => {
    const seen: string[] = [];
    const off = onAnchors("r1", (a) => seen.push(...a.map((x) => x.id)));
    announceAnchors("r2", [anchor({ id: "other" })]);
    announceAnchors("r1", [anchor({ id: "mine" })]);
    off();
    announceAnchors("r1", [anchor({ id: "late" })]);
    expect(seen).toEqual(["mine"]);
  });
});

describe("re-arming an applied anchor", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("posts to the anchor's rearm path through the runner proxy", async () => {
    const f = vi.fn(async () => Response.json({ anchors: [anchor()] }));
    vi.stubGlobal("fetch", f);
    expect(await rearmAnchor("run 1", "r2", "a1")).toEqual([anchor()]);
    expect(f.mock.calls[0]).toEqual(["/api/dev/runner/api/splat-anchors/run%201/a1/rearm?bench_runner=r2", expect.objectContaining({ method: "POST" })]);
  });
});
