// Spend estimation for the eval lab launch flow.
//
// Given the local run history and OpenRouter pricing, estimate the USD cost of
// running a selected (task × model) pair BEFORE it is queued. Every estimate is
// explicitly labelled "est." in the UI — these are planning figures, not
// invoices. Each pair resolves through an ordered fallback ladder, richest
// signal first:
//
//   1. "pair"   — mean cost of this model's OK runs ON THIS task.
//   2. "model"  — mean cost of this model's OK runs across ALL tasks.
//   3. "field"  — mean cost of ALL OK runs (any model, any task), scaled by the
//                 task's tool-call budget relative to the average task budget.
//   4. "priced" — no run history to lean on: OpenRouter per-token pricing times
//                 an average token heuristic (mean tokens from historical runs
//                 when available, else the documented fallback constants).
//   5. "unknown"— none of the above are available (no history, no pricing).
//
// All functions here are pure so the ladder can be unit-tested in isolation.
import { pairKey, parsePairKey, type EvalTask, type RunSummary } from "./evalWorkspace";

// Per-token USD pricing for a model (OpenRouter prompt/completion prices).
export type TokenPrice = { prompt: number; completion: number };

// Which rung of the ladder produced an estimate — surfaced so the UI can convey
// confidence and tests can assert the ladder directly.
export type SpendTier = "pair" | "model" | "field" | "priced" | "unknown";

export type PairEstimate = { usd: number | null; tier: SpendTier };

// Fallback token counts for the "priced" tier when the run history carries no
// token totals at all. Order-of-magnitude figures from historical Blender-Bench
// runs: input tokens accumulate across ~dozens of tool calls into the 10^5
// range, output stays near 10^4.
export const FALLBACK_TOKENS_IN = 150_000;
export const FALLBACK_TOKENS_OUT = 8_000;

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

function push(map: Map<string, number[]>, key: string, value: number): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export type SpendHistory = {
  /** `pairKey(task, slug)` -> that pair's OK-run costs. */
  pairCosts: Map<string, number[]>;
  /** slug -> the model's OK-run costs across every task. */
  modelCosts: Map<string, number[]>;
  /** Every OK-run cost, any model, any task — the field mean's basis. */
  fieldCosts: number[];
  /** Mean input tokens over OK runs that report them (else fallback constant). */
  fieldTokensIn: number;
  /** Mean output tokens over OK runs that report them (else fallback constant). */
  fieldTokensOut: number;
  /** task id -> tool-call budget. */
  budgets: Map<string, number>;
  /** Mean tool-call budget across tasks — the field tier's scale denominator. */
  avgBudget: number;
};

export function buildSpendHistory(runs: RunSummary[], tasks: EvalTask[]): SpendHistory {
  const pairCosts = new Map<string, number[]>();
  const modelCosts = new Map<string, number[]>();
  const fieldCosts: number[] = [];
  const tokIn: number[] = [];
  const tokOut: number[] = [];
  for (const r of runs) {
    if (r.status !== "ok") continue;
    // Token totals collect from every OK run (even ones with a null slug that
    // can't be attributed to a contestant) — they only ever feed field-level
    // heuristics, never a per-model figure.
    if (typeof r.tokens_in === "number") tokIn.push(r.tokens_in);
    if (typeof r.tokens_out === "number") tokOut.push(r.tokens_out);
    if (typeof r.cost_usd !== "number") continue;
    fieldCosts.push(r.cost_usd);
    if (r.slug) {
      push(modelCosts, r.slug, r.cost_usd);
      if (r.task) push(pairCosts, pairKey(r.task, r.slug), r.cost_usd);
    }
  }
  const budgets = new Map<string, number>();
  const budgetVals: number[] = [];
  for (const t of tasks) {
    if (typeof t.budget_tool_calls === "number") {
      budgets.set(t.id, t.budget_tool_calls);
      budgetVals.push(t.budget_tool_calls);
    }
  }
  return {
    pairCosts,
    modelCosts,
    fieldCosts,
    fieldTokensIn: tokIn.length ? mean(tokIn) : FALLBACK_TOKENS_IN,
    fieldTokensOut: tokOut.length ? mean(tokOut) : FALLBACK_TOKENS_OUT,
    budgets,
    avgBudget: budgetVals.length ? mean(budgetVals) : 0,
  };
}

/**
 * Samples of one measure (cost, duration…) at three tiers: this exact pair, this
 * model on any task, and every run (scaled by the task's tool-call budget).
 * Spend and the distributed-launch duration estimate share it.
 */
export type TieredSamples = {
  pair: Map<string, number[]>;
  model: Map<string, number[]>;
  field: number[];
  budgets: Map<string, number>;
  avgBudget: number;
};

/** Pair mean, else model mean, else the budget-scaled field mean; null with no samples at all. */
export function tieredEstimate(h: TieredSamples, key: string): { value: number; tier: "pair" | "model" | "field" } | null {
  const { task, contestant } = parsePairKey(key);
  const pair = h.pair.get(key);
  if (pair && pair.length) return { value: mean(pair), tier: "pair" };
  const model = h.model.get(contestant);
  if (model && model.length) return { value: mean(model), tier: "model" };
  if (h.field.length) {
    const budget = h.budgets.get(task) ?? h.avgBudget;
    const scale = h.avgBudget > 0 ? budget / h.avgBudget : 1;
    return { value: mean(h.field) * scale, tier: "field" };
  }
  return null;
}

/** Estimate one pair. `key` is a `pairKey(task, contestant)`; `price` is the
 *  contestant model's per-token pricing (or null when it isn't known). */
export function estimatePair(history: SpendHistory, key: string, price: TokenPrice | null): PairEstimate {
  const tiered = tieredEstimate({
    pair: history.pairCosts, model: history.modelCosts, field: history.fieldCosts,
    budgets: history.budgets, avgBudget: history.avgBudget,
  }, key);
  if (tiered) return { usd: tiered.value, tier: tiered.tier };
  if (price) {
    const usd = history.fieldTokensIn * price.prompt + history.fieldTokensOut * price.completion;
    return { usd, tier: "priced" };
  }
  return { usd: null, tier: "unknown" };
}

export type SelectionEstimate = {
  totalUsd: number;
  knownPairs: number;
  unknownPairs: number;
  perModelUsd: Map<string, number>;
  tierCounts: Record<SpendTier, number>;
};

/** Aggregate an estimate over a whole selection. `priceForSlug` resolves a
 *  contestant slug to its model's per-token pricing (or null). */
export function estimateSelection(
  selection: Set<string>,
  history: SpendHistory,
  priceForSlug: (contestant: string) => TokenPrice | null,
): SelectionEstimate {
  let totalUsd = 0;
  let knownPairs = 0;
  let unknownPairs = 0;
  const perModelUsd = new Map<string, number>();
  const tierCounts: Record<SpendTier, number> = { pair: 0, model: 0, field: 0, priced: 0, unknown: 0 };
  for (const key of selection) {
    const { contestant } = parsePairKey(key);
    const est = estimatePair(history, key, priceForSlug(contestant));
    tierCounts[est.tier] += 1;
    if (est.usd == null) {
      unknownPairs += 1;
      continue;
    }
    knownPairs += 1;
    totalUsd += est.usd;
    perModelUsd.set(contestant, (perModelUsd.get(contestant) ?? 0) + est.usd);
  }
  return { totalUsd, knownPairs, unknownPairs, perModelUsd, tierCounts };
}

/** Derive per-token pricing from a catalog model's price strings (USD/token). */
export function tokenPriceFromOption(
  opt: { prompt_price: string | null; completion_price: string | null } | undefined | null,
): TokenPrice | null {
  if (!opt) return null;
  const p = Number(opt.prompt_price);
  const c = Number(opt.completion_price);
  const prompt = opt.prompt_price != null && Number.isFinite(p) ? p : NaN;
  const completion = opt.completion_price != null && Number.isFinite(c) ? c : NaN;
  if (Number.isNaN(prompt) && Number.isNaN(completion)) return null;
  return { prompt: Number.isNaN(prompt) ? 0 : prompt, completion: Number.isNaN(completion) ? 0 : completion };
}

/** Render a USD figure for display: cents-precision above a cent, finer below,
 *  so sub-cent per-run estimates don't collapse to "$0.00". */
export function formatEstUsd(usd: number): string {
  if (usd === 0) return "$0.00";
  return `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;
}
