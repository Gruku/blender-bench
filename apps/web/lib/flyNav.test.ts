import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { flyDelta, flySpeed, isFlyKey, lookRotation, scaleSpeed, SPEED_SCALE_MAX } from "./flyNav";

const identity = new THREE.Quaternion();

describe("flyDelta", () => {
  it("W moves along the view direction (-Z for an unrotated camera)", () => {
    const d = flyDelta(identity, new Set(["KeyW"]), 1, 2);
    expect(d.x).toBeCloseTo(0);
    expect(d.y).toBeCloseTo(0);
    expect(d.z).toBeCloseTo(-2);
  });

  it("follows pitch: looking up, W climbs", () => {
    const up = lookRotation(identity, 0, -400); // mouse up → pitch up
    const d = flyDelta(up, new Set(["KeyW"]), 1, 1);
    expect(d.y).toBeGreaterThan(0.5);
  });

  it("Q/E move along world up regardless of pitch", () => {
    const down = lookRotation(identity, 0, 400);
    const d = flyDelta(down, new Set(["KeyE"]), 1, 1);
    expect(d.x).toBeCloseTo(0);
    expect(d.y).toBeCloseTo(1);
    expect(d.z).toBeCloseTo(0);
  });

  it("normalises diagonals so they are not faster", () => {
    const d = flyDelta(identity, new Set(["KeyW", "KeyD"]), 1, 1);
    expect(d.length()).toBeCloseTo(1);
  });

  it("opposite keys cancel; no keys → no motion", () => {
    expect(flyDelta(identity, new Set(["KeyW", "KeyS"]), 1, 1).length()).toBe(0);
    expect(flyDelta(identity, new Set(), 1, 1).length()).toBe(0);
  });
});

describe("lookRotation", () => {
  it("clamps pitch short of the pole and never rolls", () => {
    const q = lookRotation(identity, 0, -100000);
    const e = new THREE.Euler().setFromQuaternion(q, "YXZ");
    expect(e.x).toBeLessThan(Math.PI / 2);
    expect(e.z).toBeCloseTo(0);
  });

  it("mouse right turns right (yaw decreases)", () => {
    const q = lookRotation(identity, 100, 0);
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
    expect(fwd.x).toBeGreaterThan(0);
  });
});

describe("speed", () => {
  it("scales with framing distance and Shift/Alt", () => {
    const base = flySpeed(10, 1, new Set());
    expect(flySpeed(20, 1, new Set())).toBeCloseTo(base * 2);
    expect(flySpeed(10, 1, new Set(["ShiftLeft"]))).toBeCloseTo(base * 4);
    expect(flySpeed(10, 1, new Set(["AltLeft"]))).toBeCloseTo(base / 4);
  });

  it("wheel up speeds up, wheel down slows, clamped", () => {
    expect(scaleSpeed(1, -100)).toBeGreaterThan(1);
    expect(scaleSpeed(1, 100)).toBeLessThan(1);
    expect(scaleSpeed(1, 0)).toBe(1);
    let s = 1;
    for (let i = 0; i < 100; i++) s = scaleSpeed(s, -1);
    expect(s).toBe(SPEED_SCALE_MAX);
  });

  it("owns movement + modifier keys only", () => {
    expect(isFlyKey("KeyW")).toBe(true);
    expect(isFlyKey("ShiftLeft")).toBe(true);
    expect(isFlyKey("KeyZ")).toBe(false);
    expect(isFlyKey("Digit1")).toBe(false);
  });
});
