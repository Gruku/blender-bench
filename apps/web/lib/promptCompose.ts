/**
 * Pure prompt-composition types + logic — no `server-only`, no fs — so both the
 * server task pages and the client workshop editor (live preview) can use it.
 */

export type BlockPosition = "start" | "end";
export type BlockScope = "selected" | "all";

/** A task's reference to a shared block; `position` unset → block's default. */
export type TaskBlockRef = { id: string; position?: BlockPosition };

/**
 * Task lifecycle (mirrors harness `Task.status`). `archived` = retired from new
 * runs and vote pairings but still viewable; `calibration` = hidden sanity set,
 * never voted, still runnable by explicit id. Absent means `active`.
 */
export const TASK_STATUSES = ["active", "calibration", "archived"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export function parseTaskStatus(value: unknown): TaskStatus | undefined {
  return (TASK_STATUSES as readonly string[]).includes(value as string) ? (value as TaskStatus) : undefined;
}

/** Effective status: a missing field is `active`. */
export function taskStatus(task: { status?: TaskStatus | string | null }): TaskStatus {
  return parseTaskStatus(task.status) ?? "active";
}

/** Tasks that default pickers, vote pairing and the Eval Lab matrix leave out. */
export function isRetiredStatus(status: TaskStatus | string | null | undefined): boolean {
  return taskStatus({ status }) !== "active";
}

/** Stable sort: active first, then calibration, then archived. */
export function sortByStatus<T extends { status?: TaskStatus | string | null }>(tasks: T[]): T[] {
  const rank = (t: T) => TASK_STATUSES.indexOf(taskStatus(t));
  return [...tasks].sort((a, b) => rank(a) - rank(b));
}

export type BenchTask = {
  id: string;
  title: string;
  category: string;
  /** Which eval the task belongs to (e.g. "creative"). */
  suite?: string;
  /** Lifecycle status; unset means `active`. */
  status?: TaskStatus;
  difficulty: number;
  capture: string;
  budget?: string;
  assets?: string;
  /** Creative-suite brief style: oneliner | spec | open. */
  brief?: string;
  /** `default_view` as written in the task file (absent = inferred). */
  declaredView?: "2d" | "3d";
  /** Resolved first view for the viewer: declared, else tasks/_default_views.json. */
  defaultView?: "2d" | "3d";
  /**
   * `deliverable` as written in the task file (absent = scene; read it through lib/autoView taskDeliverable): "scene" is a
   * Blender scene judged in the scene (AUTO opens a ready splat), "glb" a game-ready exported GLB (AUTO opens the GLB).
   */
  declaredDeliverable?: "scene" | "glb";
  /** Pipeline-suite skill: references | animation | nodes | hygiene. */
  skill?: string;
  /** Reference images / extra .blend inputs, paths relative to the tasks dir (`_assets/<id>/…`). */
  references?: string[];
  /** Start .blend, a path relative to the tasks dir. */
  startBlend?: string;
  /** Optional add-on capture views (ortho, wireframe, uv_layout, audit, material_closeup). */
  views?: string[];
  blocks?: TaskBlockRef[];
  /**
   * Header lines the web model doesn't interpret (rigidity, prompt_version,
   * animation, geonodes, …), preserved verbatim so an editor round-trip
   * never strips harness-owned fields.
   */
  extraHeaders?: Record<string, string>;
  prompt: string;
  /**
   * 3d-mode prompt variant, authored after a `--- 3d ---` line in the body.
   * Same brief with presentation language removed; only 3d runs receive it, and
   * only when set — otherwise 3d falls back to `prompt`. Mirrors the harness
   * `Task.prompt_3d` (harness/blenderbench/tasks.py).
   */
  prompt3d?: string;
  /**
   * Set only on a generated animate variant ("<base>~animate", lib/taskVariants): its kind, the base task it animates
   * and the template version it was composed from. Never written to a task file.
   */
  variant?: "animate";
  baseTask?: string;
  variantTemplateVersion?: string;
};

/** A reusable prompt block authored in `_blocks/` and shared across tasks. */
export type PromptBlock = {
  id: string;
  title: string;
  version: string;
  scope: BlockScope;
  defaultPosition: BlockPosition;
  body: string;
};

/** The shared competition contract prepended to every harness's instructions. */
export type SystemPrompt = {
  id: string;
  title: string;
  version: string;
  body: string;
};

/** One piece of a composed prompt, for labeled display. */
export type PromptSegment =
  | { kind: "block"; id: string; version: string; scope: BlockScope; position: BlockPosition; text: string }
  | { kind: "body"; text: string }
  | { kind: "warning"; id: string; text: string };

/**
 * Compose a task's full prompt from its enabled blocks and body.
 * Order (deterministic): all `start` blocks (alphabetical by id), a blank line,
 * the task body, a blank line, all `end` blocks (alphabetical). A block ref
 * whose id is unknown becomes a visible warning segment and never alters the
 * composition order of the known blocks. `text` is the actual composed prompt
 * (no warnings); `segments` power the labeled display.
 */
export function composePrompt(
  task: BenchTask,
  blocks: PromptBlock[],
): { text: string; segments: PromptSegment[] } {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const enabled = new Map<string, { block: PromptBlock; position: BlockPosition }>();
  const warnings: PromptSegment[] = [];

  for (const block of blocks) {
    if (block.scope === "all") {
      enabled.set(block.id, { block, position: block.defaultPosition });
    }
  }

  for (const ref of task.blocks ?? []) {
    const block = byId.get(ref.id);
    if (!block) {
      warnings.push({ kind: "warning", id: ref.id, text: `unknown block "${ref.id}" — skipped` });
      continue;
    }
    enabled.set(block.id, { block, position: ref.position ?? block.defaultPosition });
  }

  const byIdAsc = (a: PromptBlock, b: PromptBlock) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const start = [...enabled.values()].filter((item) => item.position === "start").map((item) => item.block);
  const end = [...enabled.values()].filter((item) => item.position === "end").map((item) => item.block);
  start.sort(byIdAsc);
  end.sort(byIdAsc);

  const segments: PromptSegment[] = [
    ...warnings,
    ...start.map((b): PromptSegment => ({ kind: "block", id: b.id, version: b.version, scope: b.scope, position: "start", text: b.body })),
    { kind: "body", text: task.prompt },
    ...end.map((b): PromptSegment => ({ kind: "block", id: b.id, version: b.version, scope: b.scope, position: "end", text: b.body })),
  ];

  const text = [...start.map((b) => b.body), task.prompt, ...end.map((b) => b.body)]
    .filter((s) => s.length > 0)
    .join("\n\n");

  return { text, segments };
}
