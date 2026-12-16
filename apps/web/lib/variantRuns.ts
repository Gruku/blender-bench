// User intent: one place that says how an animated-version run relates to the run it animated (source state, the reverse index
// source -> animated versions), so the site's run page, task pages and gallery show the same chips. Pure and client-safe;
// the filesystem half is variantSourceStates in lib/runsData.ts.
import type { RunSummary, RunVariant } from "./runsData";
import { isVariantId } from "./taskVariants";

/**
 * Where the source of an animated run stands now. "deleted" also covers a source that is simply not in this run pool (not
 * published, other machine): the animation keeps its own copy of the scene either way. "changed" = the source was finished
 * again after this animation started from it (it was continued; the animation is unaffected).
 */
export type SourceState = "active" | "archived" | "deleted" | "changed";

export type SourceFacts = { archived: boolean; finishedAt: string | null };

export function sourceStateOf(variant: Pick<RunVariant, "sourceFinishedAt">, source: SourceFacts | null): SourceState {
  if (!source) return "deleted";
  if (source.archived) return "archived";
  if (variant.sourceFinishedAt && source.finishedAt && variant.sourceFinishedAt !== source.finishedAt) return "changed";
  return "active";
}

/** What the chip says, and what it means, per state; "active" has none. */
export const SOURCE_STATE_CHIP: Record<SourceState, { label: string; title: string } | null> = {
  active: null,
  archived: { label: "SOURCE ARCHIVED", title: "The scene this was animated from is archived: still viewable, out of voting." },
  deleted: { label: "SOURCE NOT AVAILABLE", title: "The scene this was animated from is not in this list (deleted or unpublished). The animation kept its own copy." },
  changed: { label: "SOURCE FINISHED AGAIN", title: "The source was continued after this animation started from it. The animation used the earlier scene." },
};

/** True for a run of an animated version: its task id is `<base>~animate` or its metrics carry the variant block. */
export const isVariantRun = (run: Pick<RunSummary, "task" | "variant">): boolean => !!run.variant || isVariantId(run.task);

/** Animated versions by the run they were made from, in the order given. */
export function variantRunsBySource<R extends Pick<RunSummary, "variant">>(runs: readonly R[]): Map<string, R[]> {
  const out = new Map<string, R[]>();
  for (const run of runs) {
    const id = run.variant?.sourceRunId;
    if (!id) continue;
    const list = out.get(id);
    if (list) list.push(run);
    else out.set(id, [run]);
  }
  return out;
}
