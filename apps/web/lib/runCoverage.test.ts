import { describe, expect, test } from "vitest";
import {
  computeCoverage,
  coverageCellKey,
  DEFAULT_COVERAGE_TARGET,
  type CoverageRun,
} from "./runCoverage";

function run(over: Partial<CoverageRun> = {}): CoverageRun {
  return {
    task: "cabin-pond",
    contestant: "raw/claude-sonnet-5",
    mode: "full",
    status: "ok",
    ...over,
  };
}

const cell = (over: Partial<CoverageRun> = {}) => {
  const r = run(over);
  return coverageCellKey(r.task, r.contestant, r.mode);
};

describe("computeCoverage", () => {
  test("the default target is 3", () => {
    expect(DEFAULT_COVERAGE_TARGET).toBe(3);
  });

  test("runs of the same task, contestant and mode collapse into one cell", () => {
    const coverage = computeCoverage([run(), run(), run()]);

    expect(coverage.size).toBe(1);
    expect(coverage.get(cell())).toMatchObject({ ok: 3, total: 3, target: 3, under: false });
  });

  test("each mode is counted separately", () => {
    // A full-mode run says nothing about oneshot performance, so modes never merge.
    const coverage = computeCoverage([run({ mode: "full" }), run({ mode: "oneshot" })]);

    expect(coverage.size).toBe(2);
    expect(coverage.get(cell({ mode: "full" }))).toMatchObject({ ok: 1, under: true });
    expect(coverage.get(cell({ mode: "oneshot" }))).toMatchObject({ ok: 1, under: true });
  });

  test("each contestant is counted separately", () => {
    const coverage = computeCoverage([
      run({ contestant: "raw/claude-sonnet-5" }),
      run({ contestant: "raw/gpt-5.6-luna" }),
    ]);

    expect(coverage.size).toBe(2);
  });

  test("a failed run is not a rep but still counts toward total", () => {
    const coverage = computeCoverage([run(), run({ status: "model_error" })]);

    expect(coverage.get(cell())).toMatchObject({ ok: 1, total: 2, under: true });
  });

  test.each(["model_error", "refused", "hang", "crash", "env_error", "cancelled", "unknown"])(
    "status %s does not count as a rep",
    (status) => {
      const coverage = computeCoverage([run({ status }), run({ status }), run({ status })]);

      expect(coverage.get(cell())).toMatchObject({ ok: 0, total: 3, under: true });
    },
  );

  test("exactly the target is covered, one below is not", () => {
    const at = computeCoverage([run(), run(), run()]);
    const below = computeCoverage([run(), run()]);

    expect(at.get(cell())?.under).toBe(false);
    expect(below.get(cell())?.under).toBe(true);
  });

  test("more than the target is still covered", () => {
    const coverage = computeCoverage([run(), run(), run(), run()]);

    expect(coverage.get(cell())).toMatchObject({ ok: 4, under: false });
  });

  test("the target is configurable", () => {
    const coverage = computeCoverage([run(), run()], 2);

    expect(coverage.get(cell())).toMatchObject({ ok: 2, target: 2, under: false });
  });

  test("a cell carries its own identity", () => {
    const coverage = computeCoverage([run({ mode: "3d" })]);

    expect(coverage.get(cell({ mode: "3d" }))).toMatchObject({
      task: "cabin-pond",
      contestant: "raw/claude-sonnet-5",
      mode: "3d",
    });
  });

  test("no runs yields no cells", () => {
    expect(computeCoverage([]).size).toBe(0);
  });
});

describe("coverageCellKey", () => {
  test("distinguishes cells whose fields would otherwise concatenate alike", () => {
    // Naive joining ("a" + "bc" === "ab" + "c") would collide; the key must not.
    const a = coverageCellKey("a", "bc", "full");
    const b = coverageCellKey("ab", "c", "full");

    expect(a).not.toBe(b);
  });
});

describe("computeCoverage across breaking prompt changes", () => {
  test("a run from an older prompt epoch is not a rep for the current prompt", () => {
    const coverage = computeCoverage([run(), run({ staleEpoch: true }), run({ staleEpoch: false })]);
    const c = coverage.get(cell())!;
    expect(c.ok).toBe(2);
    expect(c.total).toBe(3);
  });
});
