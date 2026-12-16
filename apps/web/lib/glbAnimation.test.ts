import { describe, expect, it } from "vitest";
import {
  advanceTime,
  ALL_CLIP_ID,
  clampTime,
  clipLabel,
  clipLocalTime,
  clipTargets,
  findByKey,
  formatClock,
  planClips,
  resolveOption,
  trackNode,
} from "./glbAnimation";

const clip = (name: string, duration: number, ...targets: string[]) => ({ name, duration, targets });
const tracks = (name: string, duration: number, ...trackNames: string[]) => clip(name, duration, ...clipTargets(trackNames));

describe("trackNode / clipTargets", () => {
  it("strips the property but keeps dotted node names", () => {
    expect(trackNode("Cube.001.position")).toBe("Cube.001");
    expect(trackNode("Arm.quaternion")).toBe("Arm");
    expect(trackNode("Body.morphTargetInfluences[smile.L]")).toBe("Body");
    expect(trackNode("bare")).toBe("bare");
  });
  it("dedupes nodes across tracks", () => {
    expect(clipTargets(["A.position", "A.quaternion", "B.scale", "B.scale"])).toEqual(["A.position", "A.quaternion", "B.scale"]);
    expect(clipTargets(["Body.morphTargetInfluences[smile.L]", "Body.morphTargetInfluences[blink]"])).toEqual(["Body.morphTargetInfluences"]);
  });
});

describe("clipLabel", () => {
  it("drops Blender's Action suffix", () => {
    expect(clipLabel("HP_SpoolAction", 0)).toBe("HP_Spool");
    expect(clipLabel("Pendulum_PivotAction.004", 0)).toBe("Pendulum_Pivot");
    expect(clipLabel("dig", 0)).toBe("dig");
  });
  it("never returns an empty label", () => {
    expect(clipLabel("Action", 2)).toBe("Action");
    expect(clipLabel("", 2)).toBe("Clip 3");
  });
});

describe("planClips", () => {
  it("has no plan without clips", () => {
    expect(planClips([])).toBeNull();
  });
  it("one clip: no ALL option", () => {
    const p = planClips([clip("dig", 4, "Arm")])!;
    expect(p.options.map((o) => o.id)).toEqual(["clip:0"]);
    expect(p.defaultId).toBe("clip:0");
  });
  it("clips on the same nodes are alternatives: one at a time, first by default", () => {
    const p = planClips([clip("idle", 2, "Hip", "Arm"), clip("attack", 1, "Arm")])!;
    expect(p.parallel).toBe(false);
    expect(p.options.map((o) => o.label)).toEqual(["idle", "attack"]);
    expect(p.defaultId).toBe("clip:0");
  });
  it("clips on disjoint nodes are parts of one animation: ALL by default, longest sets the length", () => {
    const p = planClips([clip("HP_SpoolAction", 4, "HP"), clip("LP_SpoolAction", 6, "LP")])!;
    expect(p.parallel).toBe(true);
    expect(p.options[0]).toMatchObject({ id: ALL_CLIP_ID, label: "ALL", duration: 6, clips: [0, 1] });
    expect(p.defaultId).toBe(ALL_CLIP_ID);
    expect(p.options).toHaveLength(3);
  });
  it("an object's transform clip and its shape-key clip on the same mesh are parts of one animation", () => {
    const p = planClips([tracks("FishAction", 2, "Fish.position", "Fish.quaternion"), tracks("Fish_KeysAction", 2, "Fish.morphTargetInfluences[blink]")])!;
    expect(p.parallel).toBe(true);
    expect(p.defaultId).toBe(ALL_CLIP_ID);
  });
  it("two clips driving the same property of the same node stay alternatives", () => {
    const p = planClips([tracks("idle", 2, "Arm.quaternion"), tracks("attack", 1, "Arm.quaternion")])!;
    expect(p.parallel).toBe(false);
  });
  it("a single overlap makes the whole set alternatives", () => {
    const p = planClips([clip("a", 1, "X"), clip("b", 1, "Y"), clip("c", 1, "X")])!;
    expect(p.parallel).toBe(false);
  });
});

describe("findByKey", () => {
  const p = planClips([clip("a", 1, "X"), clip("b", 1, "Y")])!;
  it("finds ALL and clips by name, and nothing for an unknown or empty key", () => {
    expect(findByKey(p, "all")?.id).toBe(ALL_CLIP_ID);
    expect(findByKey(p, "name:b")?.id).toBe("clip:1");
    expect(findByKey(p, "name:zzz")).toBeNull();
    expect(findByKey(p, null)).toBeNull();
  });
});

describe("resolveOption", () => {
  const p = planClips([clip("a", 1, "X"), clip("b", 1, "Y")])!;
  it("keeps a known id and falls back to the default for an unknown one", () => {
    expect(resolveOption(p, "clip:1").id).toBe("clip:1");
    expect(resolveOption(p, "clip:9").id).toBe(ALL_CLIP_ID);
    expect(resolveOption(p, null).id).toBe(ALL_CLIP_ID);
  });
});

describe("advanceTime", () => {
  it("advances inside the clip", () => {
    expect(advanceTime(1, 0.5, 4, true)).toEqual({ time: 1.5, ended: false });
  });
  it("wraps when looping", () => {
    const r = advanceTime(3.8, 0.5, 4, true);
    expect(r.time).toBeCloseTo(0.3);
    expect(r.ended).toBe(false);
  });
  it("stops on the last frame without loop", () => {
    expect(advanceTime(3.8, 0.5, 4, false)).toEqual({ time: 4, ended: true });
  });
  it("never moves a zero-length timeline", () => {
    expect(advanceTime(0, 1, 0, true)).toEqual({ time: 0, ended: false });
  });
});

describe("clampTime / clipLocalTime", () => {
  it("clamps into the timeline and rejects garbage", () => {
    expect(clampTime(-1, 4)).toBe(0);
    expect(clampTime(9, 4)).toBe(4);
    expect(clampTime(Number.NaN, 4)).toBe(0);
    expect(clampTime(2, 0)).toBe(0);
  });
  it("a short clip holds its last frame", () => {
    expect(clipLocalTime(5, 2)).toBe(2);
    expect(clipLocalTime(1, 2)).toBe(1);
  });
});

describe("formatClock", () => {
  it("shows minutes, seconds and tenths", () => {
    expect(formatClock(0)).toBe("0:00.0");
    expect(formatClock(3.25)).toBe("0:03.2");
    expect(formatClock(61.5)).toBe("1:01.5");
    expect(formatClock(-3)).toBe("0:00.0");
    expect(formatClock(Number.NaN)).toBe("0:00.0");
  });
});
