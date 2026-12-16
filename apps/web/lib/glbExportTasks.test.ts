// User intent: the six game-asset tasks ask for an `export` collection exported as GLB, so they
// open on the GLB view (deliverable glb). Their v2 was judged COMPATIBLE (ruling 2026-11-24: v1 already said the
// scene is exported), so v1 runs stay in v2's epoch and keep pairing.
import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { getTask, listTaskPromptVersions, taskPromptBreaking, taskPromptJudged, taskPromptVersion } from "./tasksData";
import { taskDeliverable } from "./autoView";
import { epochOf, judge } from "./promptCompat";

const TASKS = fileURLToPath(new URL("../../../tasks", import.meta.url));
const GLB_TASKS = ["sculpt-to-game-asset", "mobile-hero", "mobile-hero-from-concept", "stylized-chest", "forest-level-tile", "field-camp-kit"];

describe.each(GLB_TASKS)("%s", (id) => {
  const task = getTask(id, TASKS)!;

  it("delivers a GLB from the `export` collection", () => {
    expect(task).not.toBeNull();
    expect(taskDeliverable(task)).toBe("glb");
    expect(task.prompt).toContain("collection named exactly `export`");
  });

  it("keeps v1 and v2 in one epoch (judged compatible), with v1 archived", () => {
    // mobile-hero was rewritten as v3 on 2026-12-02 and that one is breaking; v1 and v2 stay together either way.
    const rewritten = id === "mobile-hero";
    expect(taskPromptVersion(task)).toBe(rewritten ? "v3" : "v2");
    const breaking = taskPromptBreaking(task);
    expect(breaking).toEqual(rewritten ? ["v3"] : []);
    expect(taskPromptJudged(task)).toEqual(rewritten ? ["v3"] : []);
    expect(epochOf(breaking, "v1")).toBe(epochOf(breaking, "v2"));
    expect(judge(breaking, "v1", "v2")).toBe("compatible");
    const versions = listTaskPromptVersions(id, TASKS);
    const v1 = versions.find((v) => v.version === "v1");
    expect(v1?.prompt).toBeTruthy();
    expect(v1!.prompt).not.toContain("collection named exactly `export`");
  });
});
