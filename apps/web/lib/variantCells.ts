// User intent: launching animated variants from the Run-tab matrix without ever queueing one that cannot start. A variant
// cell is allowed only when its base task is selected for the same model (the console then queues the base first and pins the
// variant to that job), or when a finished base run by that model already exists on a chosen runner; otherwise the cell is
// disabled and says why. One place decides it so SELECT ALL, a column toggle and a single click all agree.
import { normalizeSlug } from "./contestantLabel";
import { pairKey, parsePairKey, type EvalTask, type FleetRun } from "./evalWorkspace";

/** Runner keys (as the rest of the Eval Lab names them) that hold a finished base run, per base task and model. */
export type SourceHolders = Map<string, Set<string>>;

const holderKey = (task: string, contestant: string) => pairKey(task, normalizeSlug(contestant));

/** Which runners hold a status-ok run of each (base task, model): the places an animated version could start from. */
export function sourceHolders(runs: readonly FleetRun[], ranOn: (run: FleetRun) => string): SourceHolders {
  const out: SourceHolders = new Map();
  for (const run of runs) {
    if (run.status !== "ok" || !run.task || run.variant || !run.slug) continue;
    const key = holderKey(run.task, run.slug);
    const set = out.get(key) ?? new Set<string>();
    set.add(ranOn(run));
    out.set(key, set);
  }
  return out;
}

export type VariantPairContext = {
  /** Every listed task (variants carry `base_task`). */
  tasks: readonly Pick<EvalTask, "id" | "variant" | "base_task" | "status">[];
  holders: SourceHolders;
  /** Runner keys the launch goes to; empty = not known, so only existence of a source is checked. */
  targetKeys: readonly string[];
  labelFor: (key: string) => string;
};

/** Why a (variant task, model) pair cannot be queued now, or null when it can. The pair's own selection state decides the base case. */
export function variantPairBlock(task: string, contestant: string, selection: ReadonlySet<string>, ctx: VariantPairContext): string | null {
  const variant = ctx.tasks.find((entry) => entry.id === task);
  if (!variant?.variant || !variant.base_task) return null;
  if (variant.status === "archived") return "its task is archived, so it takes no new runs";
  if (selection.has(pairKey(variant.base_task, contestant))) return null; // queued after its base run, pinned to it
  const holding = ctx.holders.get(holderKey(variant.base_task, contestant));
  if (!holding?.size) return `no finished ${variant.base_task} run by ${contestant} to animate: select the ${variant.base_task} cell too, or run it first`;
  if (ctx.targetKeys.length && !ctx.targetKeys.some((key) => holding.has(key))) {
    return `${[...holding].map(ctx.labelFor).join(", ")} ${holding.size === 1 ? "holds" : "hold"} its source run: add that runner as a launch target`;
  }
  return null;
}

/** The selection without the variant pairs that cannot be queued (a base cell deselected can strand its variant). */
export function pruneBlockedVariants(selection: ReadonlySet<string>, ctx: VariantPairContext): { kept: Set<string>; dropped: number } {
  const kept = new Set<string>();
  let dropped = 0;
  for (const key of selection) {
    const { task, contestant } = parsePairKey(key);
    if (variantPairBlock(task, contestant, selection, ctx)) dropped += 1;
    else kept.add(key);
  }
  return { kept, dropped };
}

/** Runner ids that hold a finished source run for a variant pair (null for a plain task or when the id mapping is unknown). */
export function sourceRunnerIds(
  task: string,
  contestant: string,
  tasks: VariantPairContext["tasks"],
  holders: SourceHolders,
  idOfKey: (key: string) => string | null,
): ReadonlySet<string> | null {
  const variant = tasks.find((entry) => entry.id === task);
  if (!variant?.variant || !variant.base_task) return null;
  const ids = new Set<string>();
  for (const key of holders.get(holderKey(variant.base_task, contestant)) ?? []) {
    const id = idOfKey(key);
    if (id) ids.add(id);
  }
  return ids;
}
