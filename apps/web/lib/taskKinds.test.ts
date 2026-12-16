import { describe, it, expect } from "vitest";
import { isAnimatedTask, taskKinds } from "./taskKinds";

const ids = (t: Parameters<typeof taskKinds>[0]) => taskKinds(t).map((k) => k.id);
const base = { capture: "image" };

describe("taskKinds", () => {
  it("returns nothing for plain or missing tasks", () => {
    expect(ids(base)).toEqual([]);
    expect(ids(null)).toEqual([]);
  });
  it("derives each tag", () => {
    expect(ids({ ...base, references: ["_assets/x/a.png"] })).toEqual(["reference"]);
    expect(ids({ capture: "video" })).toEqual(["animation"]);
    expect(ids({ ...base, extraHeaders: { animation: "spin" } })).toEqual(["animation"]);
    expect(ids({ ...base, brief: "open" })).toEqual(["open"]);
    expect(ids({ ...base, brief: "oneliner" })).toEqual(["oneliner"]);
    expect(ids({ ...base, brief: "spec" })).toEqual(["spec"]);
    expect(ids({ ...base, extraHeaders: { depends_on: "a" } })).toEqual(["continues"]);
  });
  it("keeps a stable order and gives every tag a hint", () => {
    const kinds = taskKinds({ capture: "video", references: ["a.png"], brief: "open", extraHeaders: { depends_on: "a" } });
    expect(kinds.map((k) => k.id)).toEqual(["reference", "animation", "open", "continues"]);
    for (const k of kinds) expect(k.hint.length).toBeGreaterThan(10);
  });
  it("tags a variant as animated-from-its-own-scene instead of 'continues'", () => {
    const variant = { capture: "video", variant: "animate" as const, extraHeaders: { depends_on: "chest", animation: "{frames: 120, fps: 24}" } };
    expect(ids(variant)).toEqual(["animation", "variant"]);
    expect(taskKinds(variant).find((k) => k.id === "variant")!.hint).toMatch(/own earlier scene/);
    expect(isAnimatedTask({ capture: "image", variant: "animate" })).toBe(true);
  });
  it("ignores unknown brief styles", () => {
    expect(ids({ ...base, brief: "weird" })).toEqual([]);
  });
});

describe("isAnimatedTask", () => {
  it("is true for capture: video or an animation header, false otherwise", () => {
    expect(isAnimatedTask({ capture: "video" })).toBe(true);
    expect(isAnimatedTask({ capture: "image", extraHeaders: { animation: "{frames: 72, fps: 24}" } })).toBe(true);
    expect(isAnimatedTask({ capture: "stills" })).toBe(false);
    expect(isAnimatedTask({ capture: "stills", extraHeaders: { rigidity: "2" } })).toBe(false);
    expect(isAnimatedTask(null)).toBe(false);
    expect(isAnimatedTask(undefined)).toBe(false);
  });
  it("agrees with the Animation kind chip", () => {
    for (const task of [{ capture: "video" }, { capture: "stills", extraHeaders: { animation: "x" } }, { capture: "stills" }]) {
      expect(taskKinds(task).some((k) => k.id === "animation")).toBe(isAnimatedTask(task));
    }
  });
});
