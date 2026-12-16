import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./runsData", () => ({ listRuns: () => [] }));
vi.mock("./ratingVotes", () => ({ listRatingVotes: () => [] }));
vi.mock("./tasksData", () => ({ listTasks: () => [] }));

import { computeSiteFacts } from "./siteFacts";
import type { BenchTask } from "./promptCompose";
import type { RunSummary } from "./runsData";

const task = (over: Partial<BenchTask>): BenchTask => ({ id: "t", title: "T", category: "c", difficulty: 1, capture: "image", prompt: "p", ...over });
const run = (over: Record<string, unknown>) => ({ id: "r", task: "t", contestant: "a", hasSplat: false, variant: null, ...over }) as unknown as RunSummary;

describe("computeSiteFacts", () => {
  it("counts active tasks, glb deliverables, animated versions and splats from the loaded data", () => {
    const facts = computeSiteFacts(
      [
        run({ id: "1", task: "cabin", contestant: "a", hasSplat: true }),
        run({ id: "2", task: "cabin", contestant: "b" }),
        run({ id: "3", task: "cabin~animate", contestant: "a" }),
        run({ id: "4", task: "cabin~animate", contestant: "b" }),
      ],
      [
        task({ id: "cabin" }),
        task({ id: "chest", declaredDeliverable: "glb" }),
        task({ id: "old", status: "archived" }),
        task({ id: "cabin~animate", variant: "animate", baseTask: "cabin" }),
      ],
      7,
    );
    expect(facts).toMatchObject({
      runs: 4,
      contestants: 2,
      votes: 7,
      tasks: 2,
      glbTasks: 1,
      animatedVersionTasks: 1,
      animatedVersionRuns: 2,
      splatRuns: 1,
    });
  });
});
