/**
 * User intent: say at a glance whether a run is still current — did it use the
 * latest system prompt, task prompt, harness prompt, blocks, and category
 * addendum? "Full green" means every axis is on the latest version, so a stale
 * result can never be mistaken for a fresh one.
 *
 * Pure (no `server-only`, no fs) so both server pages and the client Eval Lab
 * can compute drift; `currentVersions.ts` does the fs reads and feeds this.
 */

import type { RunMode } from "./modes";
import { pairable } from "./promptCompat";

export const DRIFT_AXES = ["task", "system", "harness", "blocks", "category"] as const;
export type DriftAxis = (typeof DRIFT_AXES)[number];

/**
 * `unknown` is load-bearing: 9 of the 67 runs in the library predate these
 * metrics fields and recorded nothing. We cannot claim such a run used the
 * latest prompts, so it reports `unknown` — never `current`.
 */
export type AxisState = "current" | "compatible" | "stale" | "unknown";

/**
 * `compatible` is task-axis only: the run used an OLDER version of the task prompt but
 * in the same compatibility epoch (no breaking change since), so it still counts as
 * current. An older epoch is `stale`.
 */

export type AxisDrift = { state: AxisState; ran: string | null; latest: string | null };

export type RunDrift = {
  axes: Record<DriftAxis, AxisDrift>;
  /** `green` when every axis is `current` or `compatible`; `stale` beats `unknown`. */
  overall: "green" | "stale" | "unknown";
};

/** What one task currently declares. `category` is null when it has no addendum. */
export type TaskVersions = {
  promptVersion: string;
  /**
   * Versions of this task judged breaking (`prompt_breaking`). Absent = the task was never judged
   * (older versions stay stale); `[]` = judged, nothing breaking (older versions are compatible).
   */
  breaking?: string[];
  category: { id: string; version: string } | null;
  /** Blocks that currently apply to this task, id → version. */
  blocks: Record<string, string>;
};

export type CurrentVersions = {
  system: string | null;
  /** Latest harness prompt version per mode — a 3d run is judged against raw3d. */
  harness: Record<RunMode, string | null>;
  tasks: Record<string, TaskVersions>;
};

/**
 * Structural subset of a run's provenance. Deliberately not `RunSummary`: that
 * type lives in `server-only` runsData, and keeping this input pure lets the
 * client compute drift too.
 */
export type DriftRun = {
  task: string;
  mode: RunMode;
  /** Raw `prompt_version` from metrics.json — null when the run predates it. */
  promptVersionRecorded: string | null;
  promptBlocks: Array<{ id: string; version: string }> | null;
  systemPromptVersion: string | null;
  harnessPromptVersion: string | null;
  categorySystemPromptId: string | null;
  categorySystemPromptVersion: string | null;
};

/** Compare two declared version strings; either side unknown → `unknown`. */
function compare(ran: string | null, latest: string | null): AxisDrift {
  if (ran === null || latest === null) return { state: "unknown", ran, latest };
  return { state: ran === latest ? "current" : "stale", ran, latest };
}

function formatBlocks(blocks: Record<string, string>): string {
  return Object.keys(blocks)
    .sort()
    .map((id) => `${id}@${blocks[id]}`)
    .join(", ");
}

function sameBlocks(ran: Record<string, string>, latest: Record<string, string>): boolean {
  const ranIds = Object.keys(ran).sort();
  const latestIds = Object.keys(latest).sort();
  if (ranIds.length !== latestIds.length) return false;
  return ranIds.every((id, i) => id === latestIds[i] && ran[id] === latest[id]);
}

function blocksAxis(run: DriftRun, task: TaskVersions | undefined): AxisDrift {
  if (!task || run.promptBlocks === null) {
    return {
      state: "unknown",
      ran: run.promptBlocks ? formatBlocks(toBlockMap(run.promptBlocks)) : null,
      latest: task ? formatBlocks(task.blocks) : null,
    };
  }
  const ran = toBlockMap(run.promptBlocks);
  return {
    state: sameBlocks(ran, task.blocks) ? "current" : "stale",
    ran: formatBlocks(ran),
    latest: formatBlocks(task.blocks),
  };
}

function toBlockMap(blocks: Array<{ id: string; version: string }>): Record<string, string> {
  const map: Record<string, string> = {};
  for (const block of blocks) map[block.id] = block.version;
  return map;
}

/**
 * Category is identified by `id@version`. Null on both sides means the task has
 * no addendum and the run correctly had none — a complete state, not a gap.
 */
function categoryAxis(run: DriftRun, task: TaskVersions | undefined): AxisDrift {
  const ran =
    run.categorySystemPromptId && run.categorySystemPromptVersion
      ? `${run.categorySystemPromptId}@${run.categorySystemPromptVersion}`
      : null;
  if (!task) return { state: "unknown", ran, latest: null };
  const latest = task.category ? `${task.category.id}@${task.category.version}` : null;
  if (ran === null && latest === null) return { state: "current", ran, latest };
  return { state: ran === latest ? "current" : "stale", ran, latest };
}

/** Task prompt: an older version in the same compatibility epoch is `compatible`, not stale. */
function taskAxis(ran: string | null, task: TaskVersions | undefined): AxisDrift {
  const latest = task?.promptVersion ?? null;
  const axis = compare(ran, latest);
  if (axis.state === "stale" && task?.breaking !== undefined && pairable(task.breaking, ran, latest)) {
    return { ...axis, state: "compatible" };
  }
  return axis;
}

export function computeDrift(run: DriftRun, current: CurrentVersions): RunDrift {
  const task = current.tasks[run.task];

  const axes: Record<DriftAxis, AxisDrift> = {
    task: taskAxis(run.promptVersionRecorded, task),
    system: compare(run.systemPromptVersion, current.system),
    harness: compare(run.harnessPromptVersion, current.harness[run.mode] ?? null),
    blocks: blocksAxis(run, task),
    category: categoryAxis(run, task),
  };

  const states = DRIFT_AXES.map((axis) => axes[axis].state);
  const overall = states.includes("stale")
    ? "stale"
    : states.includes("unknown")
      ? "unknown"
      : "green";

  return { axes, overall };
}
