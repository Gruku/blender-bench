// User intent: archived/calibration tasks must never occupy a brief/skill column on the Task Studio map.
import { describe, it, expect } from "vitest";
import { buildMap, parsePlan } from "./taskPlan";
import type { BenchTask } from "./promptCompose";

const plan = parsePlan(
  "suites:\n  - id: creative\n    title: Creative\n    group_field: brief\n    groups:\n      - {id: spec, title: Spec}\n",
);
const mk = (id: string, status?: BenchTask["status"]): BenchTask =>
  ({ id, title: id, category: "scene", difficulty: 1, capture: "stills", prompt: "", brief: "spec", status }) as BenchTask;

describe("buildMap", () => {
  it("keeps active tasks in their brief column and leaves retired ones out", () => {
    const [section] = buildMap(plan, [mk("a"), mk("b", "archived"), mk("c", "calibration")]);
    const ids = section.columns.flatMap((c) => c.tasks.map((t) => t.id));
    expect(ids).toEqual(["a"]);
  });
});
