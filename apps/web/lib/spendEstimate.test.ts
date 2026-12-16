import { describe, expect, it } from "vitest";
import { pairKey, type EvalTask, type RunSummary } from "./evalWorkspace";
import {
  FALLBACK_TOKENS_IN,
  FALLBACK_TOKENS_OUT,
  buildSpendHistory,
  estimatePair,
  estimateSelection,
  formatEstUsd,
  tokenPriceFromOption,
} from "./spendEstimate";

function run(partial: Partial<RunSummary>): RunSummary {
  return {
    run_id: "r", task: null, model: null, slug: null, status: "ok", done_declared: true,
    tool_calls: null, cost_usd: null, cached_tokens: null, tokens_in: null, tokens_out: null,
    has_hero: false, published: false, ...partial,
  };
}

const task = (id: string, budget: number): EvalTask => ({
  id, title: id, category: "scene", difficulty: 3, rigidity: 2, budget_tool_calls: budget,
});

// A history mirroring the shape of the real 5-run log: one model with a
// per-task run, another with only cross-task runs, plus a null-slug run that
// only contributes to field aggregates.
const runs: RunSummary[] = [
  run({ slug: "glm-5.2", task: "cabin-pond", status: "ok", cost_usd: 0.09, tokens_in: 200_000, tokens_out: 11_000 }),
  run({ slug: "glm-5.2", task: "loader-ring", status: "ok", cost_usd: 0.15, tokens_in: 260_000, tokens_out: 9_000 }),
  run({ slug: "gpt-5.6-terra", task: "loader-ring", status: "ok", cost_usd: 0.11, tokens_in: 37_000, tokens_out: 4_000 }),
  run({ slug: null, task: "cabin-pond", status: "ok", cost_usd: 2.4, tokens_in: 1_100_000, tokens_out: 22_000 }),
  run({ slug: "glm-5.2", task: "cabin-pond", status: "model_error", cost_usd: null }), // ignored: not ok
];
const tasks: EvalTask[] = [task("cabin-pond", 50), task("loader-ring", 30)];

describe("buildSpendHistory", () => {
  it("indexes pair, model, and field costs from OK runs only", () => {
    const h = buildSpendHistory(runs, tasks);
    expect(h.pairCosts.get(pairKey("cabin-pond", "glm-5.2"))).toEqual([0.09]);
    expect(h.modelCosts.get("glm-5.2")).toEqual([0.09, 0.15]);
    // Field costs include the null-slug run's cost but exclude the failed run.
    expect(h.fieldCosts.sort((a, b) => a - b)).toEqual([0.09, 0.11, 0.15, 2.4]);
    expect(h.avgBudget).toBe(40); // (50 + 30) / 2
  });

  it("means token totals across OK runs that report them", () => {
    const h = buildSpendHistory(runs, tasks);
    expect(h.fieldTokensIn).toBe((200_000 + 260_000 + 37_000 + 1_100_000) / 4);
    expect(h.fieldTokensOut).toBe((11_000 + 9_000 + 4_000 + 22_000) / 4);
  });

  it("falls back to documented token constants when no run reports tokens", () => {
    const h = buildSpendHistory([run({ slug: "x", task: "t", cost_usd: 1 })], [task("t", 50)]);
    expect(h.fieldTokensIn).toBe(FALLBACK_TOKENS_IN);
    expect(h.fieldTokensOut).toBe(FALLBACK_TOKENS_OUT);
  });
});

describe("estimatePair ladder", () => {
  const h = buildSpendHistory(runs, tasks);

  it("tier 1 pair: mean of this model's OK runs on this task", () => {
    expect(estimatePair(h, pairKey("cabin-pond", "glm-5.2"), null)).toEqual({ usd: 0.09, tier: "pair" });
  });

  it("tier 2 model: mean across the model's tasks when the exact pair is new", () => {
    // gpt-5.6-terra never ran the cabin-pond task, but has a loader-ring run.
    expect(estimatePair(h, pairKey("cabin-pond", "gpt-5.6-terra"), null)).toEqual({ usd: 0.11, tier: "model" });
  });

  it("tier 3 field: field mean scaled by the task's budget vs the average", () => {
    // A model with no history at all → field mean (0.6875) scaled by
    // cabin-pond's budget 50 / avg 40 = 1.25 → 0.859375.
    const fieldMean = (0.09 + 0.11 + 0.15 + 2.4) / 4;
    const est = estimatePair(h, pairKey("cabin-pond", "brand-new"), null);
    expect(est.tier).toBe("field");
    expect(est.usd).toBeCloseTo(fieldMean * (50 / 40), 10);
  });

  it("tier 3 field: a leaner-budget task scales the field mean down", () => {
    const fieldMean = (0.09 + 0.11 + 0.15 + 2.4) / 4;
    const est = estimatePair(h, pairKey("loader-ring", "brand-new"), null);
    expect(est.usd).toBeCloseTo(fieldMean * (30 / 40), 10);
  });

  it("tier 4 priced: pricing × mean tokens when there is no cost history", () => {
    const empty = buildSpendHistory([], []); // no field costs, no token history
    const est = estimatePair(empty, pairKey("t", "m"), { prompt: 3e-6, completion: 15e-6 });
    expect(est.tier).toBe("priced");
    expect(est.usd).toBeCloseTo(FALLBACK_TOKENS_IN * 3e-6 + FALLBACK_TOKENS_OUT * 15e-6, 12);
  });

  it("tier 5 unknown: no history and no pricing yields a null estimate", () => {
    const empty = buildSpendHistory([], []);
    expect(estimatePair(empty, pairKey("t", "m"), null)).toEqual({ usd: null, tier: "unknown" });
  });
});

describe("estimateSelection", () => {
  const h = buildSpendHistory(runs, tasks);
  const priceFor = (slug: string) => (slug === "brand-new" ? { prompt: 1e-6, completion: 2e-6 } : null);

  it("sums per-pair estimates, groups per model, and counts tiers", () => {
    const selection = new Set([
      pairKey("cabin-pond", "glm-5.2"),        // pair 0.09
      pairKey("loader-ring", "glm-5.2"),       // pair 0.15
      pairKey("cabin-pond", "gpt-5.6-terra"),  // model 0.11
    ]);
    const est = estimateSelection(selection, h, priceFor);
    expect(est.knownPairs).toBe(3);
    expect(est.unknownPairs).toBe(0);
    expect(est.totalUsd).toBeCloseTo(0.35, 10);
    expect(est.perModelUsd.get("glm-5.2")).toBeCloseTo(0.24, 10);
    expect(est.perModelUsd.get("gpt-5.6-terra")).toBeCloseTo(0.11, 10);
    expect(est.tierCounts.pair).toBe(2);
    expect(est.tierCounts.model).toBe(1);
  });

  it("counts pairs that resolve to no estimate as unknown without summing", () => {
    const empty = buildSpendHistory([], []);
    const selection = new Set([pairKey("t", "no-price")]);
    const est = estimateSelection(selection, empty, () => null);
    expect(est.knownPairs).toBe(0);
    expect(est.unknownPairs).toBe(1);
    expect(est.totalUsd).toBe(0);
    expect(est.tierCounts.unknown).toBe(1);
  });
});

describe("tokenPriceFromOption", () => {
  it("parses per-token price strings", () => {
    expect(tokenPriceFromOption({ prompt_price: "0.000003", completion_price: "0.000015" }))
      .toEqual({ prompt: 0.000003, completion: 0.000015 });
  });
  it("treats a missing side as zero but a fully-missing pair as null", () => {
    expect(tokenPriceFromOption({ prompt_price: "0.000003", completion_price: null }))
      .toEqual({ prompt: 0.000003, completion: 0 });
    expect(tokenPriceFromOption({ prompt_price: null, completion_price: null })).toBeNull();
    expect(tokenPriceFromOption(null)).toBeNull();
  });
});

describe("formatEstUsd", () => {
  it("uses cent precision above a cent and finer below", () => {
    expect(formatEstUsd(0)).toBe("$0.00");
    expect(formatEstUsd(1.239)).toBe("$1.24");
    expect(formatEstUsd(0.0034)).toBe("$0.0034");
  });
});
