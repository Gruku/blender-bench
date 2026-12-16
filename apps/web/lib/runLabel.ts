/** Human-readable run labels (client-safe: no fs / no server-only). */
import { contestantLabel } from "./contestantLabel";

/** Format a run stamp (`20260713-204152`) as `2026-07-13`; unrecognized → as-is. */
export function formatStampDate(stamp: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(stamp);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : stamp;
}

/** The moment a run stamp names (read as UTC), or null when it is not a stamp. */
export function stampDate(stamp: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(stamp);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : null;
}

export type RunLabelInput = {
  task: string;
  contestant: string;
  round: number;
  stamp: string;
};

/**
 * Full segmented run label — `<title> · <model> · r<N> · <date>` — shown wherever
 * a run would otherwise render as a raw id slug and no adjacent column already
 * names the task/contestant. Pass `title` for the task's display title; falls
 * back to the task id.
 */
export function runLabel(run: RunLabelInput, title?: string): string {
  return [title ?? run.task, contestantLabel(run.contestant), `r${run.round}`, formatStampDate(run.stamp)].join(" · ");
}

/**
 * Compact run label — `r<N> · <date>` — for table cells that already carry
 * separate task/contestant columns, where the full label would just triplicate.
 */
export function runShortLabel(run: { round: number; stamp: string }): string {
  return `r${run.round} · ${formatStampDate(run.stamp)}`;
}

/** Where the address of a run that is not published (any more) goes: its task's page, when it reads as a run id
 *  and the task exists. Search engines and shared links outlive a run that was curated out. */
export function retiredRunPath(id: string, hasTask: (task: string) => boolean): string | null {
  const task = /^(.+?)__.+__r\d+__\d{8}-\d{6}$/.exec(id)?.[1];
  return task && hasTask(task) ? `/tasks/${encodeURIComponent(task)}` : null;
}
