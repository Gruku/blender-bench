// User intent: one shareable page per AI model (/models/<model>) that gathers every run of that model across
// harnesses and thinking levels; this module decides which runs belong to a model and how it is named and linked.
import { labForModel, parseContestant, prettyHarness, prettyModel } from "./contestantLabel";

/** The model a contestant runs, harness and thinking level dropped: `opencode/gpt-5.6-terra/think-high` → `gpt-5.6-terra`. */
export function modelKey(contestant: string): string {
  return parseContestant(contestant).model;
}

/** Link to the page that gathers every run of this contestant's model. */
export function modelHref(contestant: string): string {
  return `/models/${encodeURIComponent(modelKey(contestant))}`;
}

/** Display name for a model key, e.g. `sonnet-5` → "Sonnet 5". */
export function modelName(model: string): string {
  return prettyModel(model);
}

/** "Anthropic Sonnet 5" when the lab is known, else the model name alone. */
export function modelFullName(model: string): string {
  const lab = labForModel(model);
  return lab ? `${lab} ${prettyModel(model)}` : prettyModel(model);
}

/** How one contestant of a model differs from its siblings: harness and thinking level. */
export function variantLabel(contestant: string): string {
  const { harness, thinking } = parseContestant(contestant);
  const parts = [harness === "raw" ? "Direct API" : prettyHarness(harness)];
  if (thinking) parts.push(`thinking: ${thinking}`);
  return parts.join(" · ");
}

/** What the /models index shows for one model: its numbers and the run whose render stands for it. */
export type ModelSummary<R> = {
  model: string;
  setups: number;
  runs: number;
  ok: number;
  tasks: number;
  doneRate: number;
  avgCost: number | null;
  avgDurationS: number | null;
  /** Best full-mode rank of any of its setups; null when none is ranked. */
  rank: number | null;
  /** Highest full-mode rating of any of its setups (provisional ones included, flagged). */
  rating: { value: number; provisional: boolean } | null;
  /** The finished run with a usable render that won the most votes (newest breaks ties); null without one. */
  cover: R | null;
};

type SummaryRun = {
  contestant: string;
  id: string;
  task: string;
  status: string;
  stamp: string;
  doneDeclared: boolean;
  costUsd: number | null;
  durationS: number | null;
  heroBlank: boolean;
  renderFiles: string[];
};

function avg(xs: (number | null)[]): number | null {
  const v = xs.filter((x): x is number => x !== null);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/** One summary per model, in leaderboard order: ranked first, then by rating, then by run count. */
export function buildModelSummaries<R extends SummaryRun>(
  runs: readonly R[],
  ladder: { rank: (contestant: string) => number | null; rating: (contestant: string) => { value: number; provisional: boolean } | null },
  wins: (runId: string) => number,
): ModelSummary<R>[] {
  const out: ModelSummary<R>[] = [];
  for (const [model, list] of groupByModel(runs)) {
    const setups = [...new Set(list.map((r) => r.contestant))];
    const ranks = setups.map(ladder.rank).filter((r): r is number => r !== null);
    const ratings = setups.map(ladder.rating).filter((r): r is { value: number; provisional: boolean } => r !== null);
    const covers = list
      .filter((r) => r.status === "ok" && !r.heroBlank && r.renderFiles.length > 0)
      .sort((a, b) => wins(b.id) - wins(a.id) || b.stamp.localeCompare(a.stamp));
    out.push({
      model,
      setups: setups.length,
      runs: list.length,
      ok: list.filter((r) => r.status === "ok").length,
      tasks: new Set(list.map((r) => r.task)).size,
      doneRate: list.filter((r) => r.doneDeclared).length / list.length,
      avgCost: avg(list.map((r) => r.costUsd)),
      avgDurationS: avg(list.map((r) => r.durationS)),
      rank: ranks.length ? Math.min(...ranks) : null,
      rating: ratings.sort((a, b) => b.value - a.value)[0] ?? null,
      cover: covers[0] ?? null,
    });
  }
  return out.sort(
    (a, b) =>
      (a.rank ?? Infinity) - (b.rank ?? Infinity) ||
      (b.rating?.value ?? -Infinity) - (a.rating?.value ?? -Infinity) ||
      b.runs - a.runs ||
      a.model.localeCompare(b.model),
  );
}

/** Group items by the model of their contestant, preserving input order inside each group. */
export function groupByModel<T extends { contestant: string }>(items: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const key = modelKey(item.contestant);
    const list = out.get(key);
    if (list) list.push(item);
    else out.set(key, [item]);
  }
  return out;
}
