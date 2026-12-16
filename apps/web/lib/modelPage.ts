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
