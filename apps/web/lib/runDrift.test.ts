import { describe, expect, test } from "vitest";
import { computeDrift, type CurrentVersions, type DriftRun } from "./runDrift";

/** A run that is current on every axis; tests override one field at a time. */
function greenRun(over: Partial<DriftRun> = {}): DriftRun {
  return {
    task: "cabin-pond",
    mode: "full",
    promptVersionRecorded: "v3",
    promptBlocks: [
      { id: "build-request-open", version: "v2" },
      { id: "build-request-close", version: "v2" },
    ],
    systemPromptVersion: "v8",
    harnessPromptVersion: "raw-v3",
    categorySystemPromptId: null,
    categorySystemPromptVersion: null,
    ...over,
  };
}

function current(over: Partial<CurrentVersions> = {}): CurrentVersions {
  return {
    system: "v8",
    harness: { full: "raw-v3", "3d": "raw-3d-v1", oneshot: "oneshot-v3" },
    tasks: {
      "cabin-pond": {
        promptVersion: "v3",
        category: null,
        blocks: { "build-request-open": "v2", "build-request-close": "v2" },
      },
    },
    ...over,
  };
}

describe("computeDrift", () => {
  test("a run matching every current version is green", () => {
    const drift = computeDrift(greenRun(), current());

    expect(drift.overall).toBe("green");
    for (const axis of ["task", "system", "harness", "blocks", "category"] as const) {
      expect(drift.axes[axis].state).toBe("current");
    }
  });

  test("a stale system prompt reports ran and latest", () => {
    const drift = computeDrift(greenRun({ systemPromptVersion: "v7" }), current());

    expect(drift.axes.system).toEqual({ state: "stale", ran: "v7", latest: "v8" });
    expect(drift.overall).toBe("stale");
  });

  test("a legacy run that recorded no versions is unknown, never green", () => {
    const drift = computeDrift(
      greenRun({
        promptVersionRecorded: null,
        promptBlocks: null,
        systemPromptVersion: null,
        harnessPromptVersion: null,
      }),
      current(),
    );

    expect(drift.axes.task.state).toBe("unknown");
    expect(drift.axes.system.state).toBe("unknown");
    expect(drift.axes.harness.state).toBe("unknown");
    expect(drift.axes.blocks.state).toBe("unknown");
    expect(drift.overall).toBe("unknown");
  });

  test("no category addendum recorded and none current is current, not unknown", () => {
    // Most tasks have no addendum; null-vs-null is a complete, correct state.
    const drift = computeDrift(greenRun(), current());

    expect(drift.axes.category.state).toBe("current");
  });

  test("a task whose category addendum was added after the run is stale", () => {
    const drift = computeDrift(
      greenRun(),
      current({
        tasks: {
          "cabin-pond": {
            promptVersion: "v3",
            category: { id: "animation", version: "v1" },
            blocks: { "build-request-open": "v2", "build-request-close": "v2" },
          },
        },
      }),
    );

    expect(drift.axes.category).toEqual({ state: "stale", ran: null, latest: "animation@v1" });
  });

  test("a bumped block version is stale", () => {
    const drift = computeDrift(
      greenRun(),
      current({
        tasks: {
          "cabin-pond": {
            promptVersion: "v3",
            category: null,
            blocks: { "build-request-open": "v3", "build-request-close": "v2" },
          },
        },
      }),
    );

    expect(drift.axes.blocks.state).toBe("stale");
  });

  test("a block added to the task since the run is stale", () => {
    const drift = computeDrift(
      greenRun({ promptBlocks: [{ id: "build-request-open", version: "v2" }] }),
      current(),
    );

    expect(drift.axes.blocks.state).toBe("stale");
  });

  test("harness version is compared against the run's own mode", () => {
    // A 3d run must be judged against raw-3d-v1, not the full-mode raw-v3.
    const ok = computeDrift(
      greenRun({ mode: "3d", harnessPromptVersion: "raw-3d-v1" }),
      current(),
    );
    const stale = computeDrift(
      greenRun({ mode: "3d", harnessPromptVersion: "raw-v3" }),
      current(),
    );

    expect(ok.axes.harness.state).toBe("current");
    expect(stale.axes.harness).toEqual({ state: "stale", ran: "raw-v3", latest: "raw-3d-v1" });
  });

  test("stale takes precedence over unknown in the overall verdict", () => {
    const drift = computeDrift(
      greenRun({ systemPromptVersion: "v7", harnessPromptVersion: null }),
      current(),
    );

    expect(drift.axes.harness.state).toBe("unknown");
    expect(drift.overall).toBe("stale");
  });

  test("a legacy run whose task has since gained a category addendum is stale", () => {
    // The one combination where a run recording nothing still earns a verdict:
    // it provably predates the addendum, so category is stale on evidence and
    // stale outranks the unknowns around it.
    const drift = computeDrift(
      greenRun({
        promptVersionRecorded: null,
        promptBlocks: null,
        systemPromptVersion: null,
        harnessPromptVersion: null,
      }),
      current({
        tasks: {
          "cabin-pond": {
            promptVersion: "v3",
            category: { id: "animation", version: "v1" },
            blocks: { "build-request-open": "v2", "build-request-close": "v2" },
          },
        },
      }),
    );

    expect(drift.axes.category.state).toBe("stale");
    expect(drift.overall).toBe("stale");
  });

  test("a run whose task no longer exists is unknown on task and category", () => {
    const drift = computeDrift(greenRun({ task: "deleted-task" }), current());

    expect(drift.axes.task.state).toBe("unknown");
    expect(drift.axes.category.state).toBe("unknown");
    expect(drift.overall).toBe("unknown");
  });
});

describe("computeDrift task axis across compatibility epochs", () => {
  const withBreaking = (breaking: string[]) =>
    current({ tasks: { "cabin-pond": { promptVersion: "v3", breaking, category: null, blocks: { "build-request-open": "v2", "build-request-close": "v2" } } } });

  test("an older version in the same epoch is compatible and the run stays green", () => {
    const drift = computeDrift(greenRun({ promptVersionRecorded: "v2" }), withBreaking(["v2"]));
    expect(drift.axes.task).toEqual({ state: "compatible", ran: "v2", latest: "v3" });
    expect(drift.overall).toBe("green");
  });
  test("a task judged with an empty list (nothing breaking) treats every older version as compatible", () => {
    expect(computeDrift(greenRun({ promptVersionRecorded: "v1" }), withBreaking([])).axes.task.state).toBe("compatible");
  });
  test("an unjudged task (no prompt_breaking key) keeps the old stale behaviour", () => {
    const unjudged = current(); // fixture tasks carry no `breaking` key
    const drift = computeDrift(greenRun({ promptVersionRecorded: "v2" }), unjudged);
    expect(drift.axes.task.state).toBe("stale");
    expect(drift.overall).toBe("stale");
  });
  test("an older epoch is stale and turns the run stale", () => {
    const drift = computeDrift(greenRun({ promptVersionRecorded: "v1" }), withBreaking(["v2"]));
    expect(drift.axes.task.state).toBe("stale");
    expect(drift.overall).toBe("stale");
  });
  test("a missing recorded version stays unknown, never compatible", () => {
    expect(computeDrift(greenRun({ promptVersionRecorded: null }), withBreaking(["v2"])).axes.task.state).toBe("unknown");
  });
});
