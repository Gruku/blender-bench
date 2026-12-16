// User intent: the scene picker lists scenes; animated versions are videos, so the Sandbox picker leaves them out while the
// Gallery (which can show them) lists them as animated entries next to their base.
import { describe, expect, it } from "vitest";
import { buildSceneEntries } from "./sceneEntries";
import type { RunSummary } from "./runsData";
import type { BenchTask } from "./promptCompose";

const run = (id: string, task: string, stamp: string) => ({ id, task, stamp, renderFiles: [] }) as unknown as RunSummary;
const task = (id: string, extra: Partial<BenchTask> = {}) => ({ id, title: id.toUpperCase(), category: "scene", difficulty: 1, capture: "stills", prompt: "p", brief: "open", ...extra }) as unknown as BenchTask;

const runs = [run("a1", "arm", "20261201-100000"), run("v1", "arm~animate", "20261201-120000"), run("v2", "arm~animate", "20261201-130000")];
const tasks = [task("arm"), task("arm~animate", { capture: "video", variant: "animate", baseTask: "arm" })];

describe("buildSceneEntries", () => {
  it("leaves animated versions out by default (the Sandbox shows scenes)", () => {
    expect(buildSceneEntries(runs, tasks).map((e) => e.id)).toEqual(["arm"]);
  });

  it("lists them, as animated video entries, when the page asks (the Gallery)", () => {
    const entries = buildSceneEntries(runs, tasks, { variants: true });
    expect(entries.map((e) => e.id).sort()).toEqual(["arm", "arm~animate"]);
    const v = entries.find((e) => e.id === "arm~animate")!;
    expect(v).toMatchObject({ animated: true, deliverable: "video", runs: 2, newest: "20261201-130000" });
    expect(entries.find((e) => e.id === "arm")).toMatchObject({ animated: false, runs: 1 });
  });
});
