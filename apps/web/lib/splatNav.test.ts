// User intent: pin free SPLAT navigation: no distance/angle clamps that stop the user, reset returns exactly to the
// hero, fly reuses flyNav, and nothing can turn the pose non-finite.
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { flyDelta, flySpeed } from "./flyNav";
import { autoOrbitStep, cloneNav, flyLookBy, flyStep, heroNav, orbitBy, panBy, pivotOf, zoomBy } from "./splatNav";

const hero = () => heroNav([0, 1, 5], [0, 0, 0, 1], 6);
const near = (a: THREE.Vector3, b: THREE.Vector3, eps = 1e-9) => expect(a.distanceTo(b)).toBeLessThan(eps);

describe("orbit", () => {
  it("keeps the pivot fixed and the distance constant, for any amount of dragging", () => {
    let s = hero();
    const pivot = pivotOf(s);
    for (let i = 0; i < 200; i++) s = orbitBy(s, 37, -11); // far past any old +-100 degree yaw limit
    near(pivotOf(s), pivot, 1e-6);
    expect(s.dist).toBe(6);
    expect(Math.abs(new THREE.Euler().setFromQuaternion(s.quat, "YXZ").x)).toBeLessThan(Math.PI / 2); // never over the pole
  });
  it("turns past 180 degrees of yaw (no yaw clamp) and above the old pitch limits", () => {
    let s = hero();
    for (let i = 0; i < 100; i++) s = orbitBy(s, 10, 0); // ~ 5 rad
    const yaw = new THREE.Euler().setFromQuaternion(s.quat, "YXZ").y;
    expect(Math.abs(yaw)).toBeGreaterThan(0);
    s = hero();
    for (let i = 0; i < 100; i++) s = orbitBy(s, 0, -10); // look up, camera drops below the pivot: no floor
    expect(s.pos.y).toBeLessThan(0);
  });
});

describe("pan", () => {
  it("moves the pivot with the camera along the view plane and leaves the orientation alone", () => {
    const s = hero();
    const p = panBy(s, 100, 0, 60, 600);
    expect(p.quat.equals(s.quat)).toBe(true);
    expect(p.pos.x).toBeLessThan(s.pos.x); // dragging right moves the camera left: the scene follows the cursor
    expect(p.pos.z).toBeCloseTo(s.pos.z);
    expect(s.pos.x).toBe(0); // input not mutated
  });
});

describe("zoom", () => {
  it("dollies along the view ray toward the pivot and is unlimited for practical purposes", () => {
    const s = hero();
    const pivot = pivotOf(s);
    const z = zoomBy(s, 0.5, 6);
    expect(z.dist).toBeCloseTo(3);
    near(pivotOf(z), pivot, 1e-9);
    let far = s;
    for (let i = 0; i < 20; i++) far = zoomBy(far, 4, 6);
    expect(far.dist).toBeGreaterThan(6 * 100);
    expect(far.dist).toBeLessThanOrEqual(6 * 1e3);
    let close = s;
    for (let i = 0; i < 50; i++) close = zoomBy(close, 0.1, 6);
    expect(close.dist).toBeCloseTo(6e-3);
  });
});

describe("fly (flyNav reuse)", () => {
  it("one step equals flyNav's own vector at flyNav's own speed", () => {
    const s = orbitBy(hero(), 20, 5);
    const keys = new Set(["KeyW", "ShiftLeft"]);
    const expected = flyDelta(s.quat, keys, 0.016, flySpeed(6, 2, keys));
    const next = flyStep(s, keys, 0.016, 6, 2);
    near(next.pos.clone().sub(s.pos), expected);
    expect(flyStep(s, new Set(), 0.016, 6, 1)).toBe(s);
  });
  it("W moves along the view direction and the pivot rides with the camera", () => {
    const s = hero();
    const next = flyStep(s, new Set(["KeyW"]), 1, 6, 1);
    expect(next.pos.z).toBeLessThan(s.pos.z);
    near(pivotOf(next).sub(next.pos), pivotOf(s).sub(s.pos)); // pivot stays dist ahead
  });
  it("look turns in place without moving the camera", () => {
    const s = hero();
    const l = flyLookBy(s, 100, 40);
    near(l.pos, s.pos);
    expect(l.quat.equals(s.quat)).toBe(false);
  });
});

describe("reset target and safety", () => {
  it("a fresh hero state is independent of a moved clone", () => {
    const moved = orbitBy(cloneNav(hero()), 50, 50);
    near(hero().pos, new THREE.Vector3(0, 1, 5));
    expect(moved.pos.distanceTo(hero().pos)).toBeGreaterThan(0.1);
  });
  it("a non-finite input never poisons the pose", () => {
    const s = hero();
    expect(orbitBy(s, NaN, 3)).toBe(s);
    expect(panBy(s, Infinity, 0, 60, 600)).toBe(s);
    expect(zoomBy(s, NaN, 6)).toBe(s);
    expect(panBy(s, 5, 5, 60, 0)).toBe(s);
  });
});

describe("autoOrbitStep (idle auto-rotate)", () => {
  it("swings about the pivot: pivot and distance fixed, heading changes by degPerS * dt", () => {
    const s = hero();
    const p0 = pivotOf(s);
    const yaw = (n: typeof s) => new THREE.Euler().setFromQuaternion(n.quat, "YXZ").y;
    let cur = s;
    for (let i = 0; i < 60; i++) cur = autoOrbitStep(cur, 1 / 60, 6); // one second at 6 deg/s
    near(pivotOf(cur), p0, 1e-6);
    expect(cur.dist).toBe(s.dist);
    expect(Math.abs(yaw(cur) - yaw(s))).toBeCloseTo((6 * Math.PI) / 180, 5);
  });
  it("keeps one direction, never touches pitch, and a zero step is the identity", () => {
    const s = orbitBy(hero(), 0, 40);
    const pitch = (n: typeof s) => new THREE.Euler().setFromQuaternion(n.quat, "YXZ").x;
    const a = autoOrbitStep(s, 0.5, 6);
    const b = autoOrbitStep(a, 0.5, 6);
    const yawOf = (n: typeof s) => new THREE.Euler().setFromQuaternion(n.quat, "YXZ").y;
    expect(Math.sign(yawOf(b) - yawOf(a))).toBe(Math.sign(yawOf(a) - yawOf(s)));
    expect(pitch(b)).toBeCloseTo(pitch(s), 9);
    near(autoOrbitStep(s, 0, 6).pos, s.pos);
  });
  it("refuses to go non-finite", () => {
    const s = hero();
    expect(autoOrbitStep(s, Number.NaN, 6)).toBe(s);
  });
});
