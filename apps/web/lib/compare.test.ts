import { describe, it, expect } from "vitest";
import {
  resolveRunId,
  parseWho,
  compareHref,
  pickRandomSecond,
  bestCompareTaskByContestant,
  pickRandomComparison,
  stepTask,
  matchupAvailable,
} from "./compare";

/** Deterministic rand: replays a fixed sequence of values, clamped in [0,1). */
function seqRand(values: number[]): () => number {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
}

describe("resolveRunId", () => {
  const known = new Set(["run-a", "run-b"]);
  it("returns the id when known, null otherwise (→ picker, no crash)", () => {
    expect(resolveRunId("run-a", known)).toBe("run-a");
    expect(resolveRunId("bogus", known)).toBeNull();
    expect(resolveRunId(undefined, known)).toBeNull();
    expect(resolveRunId("", known)).toBeNull();
  });
});

describe("parseWho", () => {
  it("splits on commas, normalizes, and de-duplicates order-stably", () => {
    expect(parseWho("glm-5.2,sonnet-5")).toEqual(["glm-5.2", "sonnet-5"]);
    // legacy `<model>/raw` collapses to the canonical slug, and a repeat is dropped
    expect(parseWho("glm-5.2/raw,glm-5.2,sonnet-5")).toEqual(["glm-5.2", "sonnet-5"]);
    // slugs with a harness/thinking suffix survive intact
    expect(parseWho("opencode/gpt-5.6-terra,sonnet-5/think-low")).toEqual([
      "opencode/gpt-5.6-terra",
      "sonnet-5/think-low",
    ]);
  });

  it("tolerates blanks and undefined", () => {
    expect(parseWho(undefined)).toEqual([]);
    expect(parseWho("")).toEqual([]);
    expect(parseWho(" , glm-5.2 , ")).toEqual(["glm-5.2"]);
  });
});

describe("compareHref", () => {
  it("builds the canonical scene-centric URL", () => {
    expect(compareHref("smoke-cube", ["glm-5.2", "sonnet-5"])).toBe(
      "/sandbox?task=smoke-cube&who=glm-5.2,sonnet-5",
    );
  });

  it("percent-encodes slugs (keeping commas literal) and task ids", () => {
    // the `/` in a slug is encoded, the comma separator is not
    expect(compareHref("smoke-cube", ["sonnet-5/think-low", "glm-5.2"])).toBe(
      "/sandbox?task=smoke-cube&who=sonnet-5%2Fthink-low,glm-5.2",
    );
  });

  it("omits who when empty and returns the bare picker with no task", () => {
    expect(compareHref("smoke-cube", [])).toBe("/sandbox?task=smoke-cube");
    expect(compareHref("smoke-cube", ["a"], "2d")).toBe("/sandbox?task=smoke-cube&who=a&view=2d");
    expect(compareHref(null, ["glm-5.2"])).toBe("/sandbox");
  });
});

describe("pickRandomSecond", () => {
  it("never returns the first model, and picks from the rest", () => {
    const candidates = ["a", "b", "c"];
    // rand=0 → first of the filtered pool (b); rand≈1 → last (c)
    expect(pickRandomSecond("a", candidates, () => 0)).toBe("b");
    expect(pickRandomSecond("a", candidates, () => 0.99)).toBe("c");
  });

  it("excludes the first even when it repeats in the candidate list", () => {
    expect(pickRandomSecond("a", ["a", "a", "b"], () => 0)).toBe("b");
  });

  it("returns null when there is no distinct candidate", () => {
    expect(pickRandomSecond("a", ["a"], () => 0)).toBeNull();
    expect(pickRandomSecond("a", [], () => 0)).toBeNull();
  });
});

describe("bestCompareTaskByContestant", () => {
  it("prefers the task where a contestant has the most co-contestants", () => {
    const runs = [
      { task: "solo", contestant: "a" },
      { task: "crowd", contestant: "a" },
      { task: "crowd", contestant: "b" },
      { task: "crowd", contestant: "c" },
    ];
    const best = bestCompareTaskByContestant(runs);
    expect(best.get("a")).toBe("crowd");
    expect(best.get("b")).toBe("crowd");
  });

  it("still maps a contestant with only solo tasks, tie broken by task id", () => {
    const runs = [
      { task: "zeta", contestant: "a" },
      { task: "alpha", contestant: "a" },
    ];
    expect(bestCompareTaskByContestant(runs).get("a")).toBe("alpha");
  });
});

describe("pickRandomComparison", () => {
  const pool = [
    { task: "solo", contestants: ["a"] },
    { task: "duo", contestants: ["a", "b"] },
    { task: "trio", contestants: ["x", "y", "z"] },
  ];

  it("picks a scene with ≥2 contestants and two distinct models on it", () => {
    // rand=0 → eligible[0] (duo, solo filtered out), first=duo[0]=a, second=b
    const pick = pickRandomComparison(pool, seqRand([0, 0, 0]))!;
    expect(pick.task).toBe("duo");
    expect(pick.who).toEqual(["a", "b"]);
    expect(pick.who[0]).not.toBe(pick.who[1]);
  });

  it("never seats the single-contestant scene", () => {
    // 200 rolls over the full [0,1) range must never land on `solo`
    for (let k = 0; k < 200; k++) {
      const pick = pickRandomComparison(pool, seqRand([k / 200, (k * 7) % 200 / 200, (k * 3) % 200 / 200]));
      expect(pick).not.toBeNull();
      expect(pick!.task).not.toBe("solo");
      expect(pick!.who[0]).not.toBe(pick!.who[1]);
    }
  });

  it("returns null when no scene can seat a pair", () => {
    expect(pickRandomComparison([{ task: "solo", contestants: ["a"] }], seqRand([0]))).toBeNull();
    expect(pickRandomComparison([], seqRand([0]))).toBeNull();
  });
});

describe("stepTask", () => {
  const ids = ["a", "b", "c"];

  it("steps forward and back, wrapping at both ends", () => {
    expect(stepTask(ids, "a", 1)).toBe("b");
    expect(stepTask(ids, "c", 1)).toBe("a"); // wrap forward
    expect(stepTask(ids, "b", -1)).toBe("a");
    expect(stepTask(ids, "a", -1)).toBe("c"); // wrap back
  });

  it("steps from the edge when current is null or unknown", () => {
    expect(stepTask(ids, null, 1)).toBe("a");
    expect(stepTask(ids, null, -1)).toBe("c");
    expect(stepTask(ids, "zzz", 1)).toBe("a");
    expect(stepTask(ids, "zzz", -1)).toBe("c");
  });

  it("returns null for an empty list", () => {
    expect(stepTask([], "a", 1)).toBeNull();
    expect(stepTask([], null, -1)).toBeNull();
  });
});

describe("matchupAvailable", () => {
  it("is true only when every selected model ran the scene", () => {
    expect(matchupAvailable(["a", "b", "c"], ["a", "b"])).toBe(true);
    expect(matchupAvailable(["a", "c"], ["a", "b"])).toBe(false);
  });

  it("is false for an empty selection or an unknown scene", () => {
    expect(matchupAvailable(["a", "b"], [])).toBe(false);
    expect(matchupAvailable(undefined, ["a"])).toBe(false);
  });
});
