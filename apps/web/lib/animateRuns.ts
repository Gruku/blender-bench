// User intent: "ask for the animated version" of a finished run from the Eval Lab (Results card, run detail, multi-select).
// One place decides when ANIMATE is offered, when it is disabled and why (the reason is printed, never silent), where the
// launch goes (the runner that made the run, because only it holds the scene) and what the confirm says. The component
// only renders what this returns.
import { normalizeSlug } from "./contestantLabel";
import { formatEstUsd } from "./spendEstimate";
import { isVariantId, variantId } from "./taskVariants";
import { hitLimit, type Contestant, type EvalTask, type FleetRun } from "./evalWorkspace";

export type AnimateTarget = { id: string; name: string; local: boolean };

export type AnimateState =
  /** No ANIMATE for this run: not finished ok, already a variant, or its task has no variant (already animated, opted out). */
  | { kind: "none" }
  | { kind: "blocked"; reason: string }
  | { kind: "eligible"; task: string; contestant: string; sourceRun: string; target: AnimateTarget };

export type AnimateContext = {
  tasks: readonly Pick<EvalTask, "id" | "status" | "variant" | "base_task">[];
  /** Configured contestants; null while the list has not loaded (the console then checks at launch). */
  contestants: readonly Pick<Contestant, "slug">[] | null;
  /** The runner that made the run; null when it is not in the registry. */
  home: AnimateTarget | null;
  /** Labels of runners whose run list did not load. */
  down: readonly string[];
  /** What the splat feed knows of the run's files (absent = not known yet; the console checks at launch). */
  facts?: { blank?: boolean; hasBlend?: boolean | null } | null;
};

/** Whether ANIMATE is offered for a run, and if so where it would go. Every disabled state carries its reason. */
export function animateState(run: FleetRun, ctx: AnimateContext): AnimateState {
  if (run.status !== "ok" || !run.task || run.variant || isVariantId(run.task)) return { kind: "none" };
  const variant = ctx.tasks.find((task) => task.id === variantId(run.task!));
  if (!variant) return { kind: "none" };
  if (variant.status === "archived") return { kind: "blocked", reason: `task ${run.task} is archived, so its animated version takes no new runs` };
  const configured = ctx.contestants?.find((c) => normalizeSlug(c.slug) === normalizeSlug(run.slug ?? ""));
  if (ctx.contestants && !configured) return { kind: "blocked", reason: `contestant ${run.slug} is no longer configured` };
  if (ctx.facts?.blank) return { kind: "blocked", reason: "its hero render is blank, so there is no scene to animate" };
  if (ctx.facts?.hasBlend === false) return { kind: "blocked", reason: "it has no saved scene to open" };
  if (!ctx.home) return { kind: "blocked", reason: "the runner that made it is not connected here, and a synced copy cannot be animated" };
  if (run.holders && !run.holders.some((holder) => holder.id === ctx.home!.id)) {
    return { kind: "blocked", reason: ctx.down.includes(ctx.home.name)
      ? `${ctx.home.name} is unreachable, and only it holds the scene`
      : `${ctx.home.name} no longer holds this run, and a synced copy here cannot be animated` };
  }
  return { kind: "eligible", task: variant.id, contestant: configured?.slug ?? run.slug ?? "", sourceRun: run.run_id, target: ctx.home };
}

/** The POST api/runs body for one eligible run: the variant, the same contestant, pinned to this very run. */
export function animateRequestBody(state: Extract<AnimateState, { kind: "eligible" }>): { task: string; contestant: string; mode: "full"; source_run: string } {
  return { task: state.task, contestant: state.contestant, mode: "full", source_run: state.sourceRun };
}

export type AnimateItem = { run: FleetRun; state: Extract<AnimateState, { kind: "eligible" }> };

/** Eligible items per target runner, in the order given. */
export function animateByTarget(items: readonly AnimateItem[]): Map<string, { target: AnimateTarget; items: AnimateItem[] }> {
  const out = new Map<string, { target: AnimateTarget; items: AnimateItem[] }>();
  for (const item of items) {
    const entry = out.get(item.state.target.id) ?? { target: item.state.target, items: [] };
    entry.items.push(item);
    out.set(item.state.target.id, entry);
  }
  return out;
}

/** The confirm's text: how many animations, where, the spend estimate, and what is skipped (each with its reason). */
export function animateConfirmText(
  items: readonly AnimateItem[],
  skipped: readonly { run: FleetRun; reason: string }[],
  estimate: { totalUsd: number; knownPairs: number; unknownPairs: number },
): string {
  const n = items.length;
  const lines = [...animateByTarget(items).values()].map(({ target, items: part }) => `  ${target.name}: ${part.length} run${part.length === 1 ? "" : "s"}`);
  const cost = estimate.knownPairs
    ? `Estimated spend about ${formatEstUsd(estimate.totalUsd)}${estimate.unknownPairs ? ` (${estimate.unknownPairs} with no estimate)` : ""}.`
    : "No spend estimate is available for these.";
  const skip = skipped.length ? `\n\nSkipped ${skipped.length}: ${skipped.slice(0, 5).map((s) => `${s.run.run_id} (${s.reason})`).join("; ")}${skipped.length > 5 ? "; …" : ""}` : "";
  return `Animate ${n} finished scene${n === 1 ? "" : "s"}?\n\n${lines.join("\n")}\n\nEach opens a copy of its own run's scene with the same model and asks it to animate it: a full agentic run per scene, paid like any other. ${cost}${skip}`;
}

/** Runs of animated versions, by the source run they were made from (newest first as the listing is). */
export function animatedVersionsBySource(runs: readonly FleetRun[]): Map<string, FleetRun[]> {
  const out = new Map<string, FleetRun[]>();
  for (const run of runs) {
    if (!run.source_run_id) continue;
    const list = out.get(run.source_run_id);
    if (list) list.push(run);
    else out.set(run.source_run_id, [run]);
  }
  return out;
}

export type SourceChip = { label: string; title: string; tone: "info" | "warn" };

/** The chips on a variant run's Source card: the source's state as far as this listing can tell. */
export function sourceChips(source: FleetRun | null, variantBlock: { source_finished_at?: unknown } | null): SourceChip[] {
  if (!source) return [{ label: "SOURCE NOT LISTED", tone: "warn", title: "The source run is not in this list: deleted, archived, or on a runner that did not answer. This animation keeps its own copy of the scene it started from." }];
  const chips: SourceChip[] = [];
  if (hitLimit(source)) chips.push({ label: source.stop_reason === "time" ? "SOURCE OUT OF TIME" : "SOURCE OUT OF TOOL CALLS", tone: "info", title: "The source stopped at its limit, then was animated as it was." });
  const then = typeof variantBlock?.source_finished_at === "string" ? variantBlock.source_finished_at : null;
  if (then && source.finished_at && source.finished_at !== then) chips.push({ label: "SOURCE FINISHED AGAIN", tone: "warn", title: "The source was continued after this animation started from it. The animation is unaffected; it used the earlier scene." });
  return chips;
}

/** "r2" for a run's repeat number, or null. */
export const repLabel = (run: Pick<FleetRun, "rep">): string | null => (typeof run.rep === "number" ? `r${run.rep}` : null);
