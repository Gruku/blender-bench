// User intent: read a run id's parts (task, model, round, stamp) anywhere, client components included;
// it lived in the server-only runsData module, which the Eval Lab queue could not import.
const STAMP_RE = /^\d{8}-\d{6}$/;
const ROUND_RE = /^r(\d+)$/;

export type ParsedRunId = {
  task: string;
  modelSlug: string;
  harness: string;
  round: number;
  stamp: string;
  /** true when the id carries a separate harness segment (classic 5-segment). */
  classic: boolean;
};

/**
 * Parse a run id into its structural parts. Accepts both shapes:
 *   classic (5-seg): `<task>__<modelSlug>__<harness>__r<N>__<stamp>`
 *   flattened (4-seg): `<task>__<slug>__r<N>__<stamp>` (slug carries the harness)
 * Everything between the task and the `r<N>` segment is the slug; a classic id
 * has exactly two such segments (model + harness), a flattened id has one
 * (harness "unknown"). The contestant display id is resolved separately, with
 * metrics.json `slug` taking precedence — see buildSummary. Malformed → null.
 */
export function parseRunId(id: string): ParsedRunId | null {
  const parts = id.split("__");
  if (parts.length < 4) return null;
  const stamp = parts[parts.length - 1];
  const roundMatch = ROUND_RE.exec(parts[parts.length - 2]);
  if (!roundMatch) return null;
  if (!STAMP_RE.test(stamp)) return null;

  const task = parts[0];
  const middle = parts.slice(1, parts.length - 2);
  if (!task || middle.length === 0) return null;

  const classic = middle.length >= 2;
  return {
    task,
    modelSlug: classic ? middle[0] : middle.join("__"),
    harness: classic ? middle[1] : "unknown",
    round: Number(roundMatch[1]),
    stamp,
    classic,
  };
}
