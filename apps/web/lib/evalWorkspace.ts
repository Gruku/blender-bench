import { parseContestant } from "./contestantLabel";
import { runnerLabel, isLoopbackUrl } from "./runnerMark";
import { isRetiredStatus } from "./promptCompose";

export type EvalTask = {
  id: string;
  title: string;
  category: string;
  suite?: string | null;
  /** active | calibration | archived; absent means active. */
  status?: string | null;
  difficulty: number;
  rigidity: number;
  prompt_version?: string | null;
  budget_tool_calls?: number | null;
  modes?: string[] | null;
  /** Upstream task this one continues from (same contestant); absent on older runners. */
  depends_on?: string | null;
  /** What the task hands in; absent on older runners (read as unknown, not scene). */
  deliverable?: "scene" | "glb" | "video" | null;
  /** "animate" on a generated `<base>~animate` task, else null/absent (older runners). */
  variant?: string | null;
  /** The task whose finished run a variant animates. */
  base_task?: string | null;
  /** The base task's one-line "what should move" hint a variant was built with. */
  animate_hint?: string | null;
};

/** What a listed task hands in: "video" for a generated animate variant (current consoles say so; the variant flag keeps older runners right), else its declared deliverable. */
export function evalTaskDeliverable(task: Pick<EvalTask, "variant" | "deliverable"> | null | undefined): "scene" | "glb" | "video" | null {
  return task?.variant ? "video" : task?.deliverable ?? null;
}

export type SystemPromptSummary = {
  id: string;
  title: string;
  version: string;
  categories?: Array<{ category: string; id: string; title: string; version: string }>;
};

export type Contestant = {
  slug: string;
  model: string;
  harness?: string;
  vision: boolean;
  reasoning: Record<string, unknown> | null;
  /** The runner's routing answer for this model (harness provider_route); absent on older runners. */
  provider_route?: string | null;
};

export type ReasoningMeta = {
  supported_efforts: string[];
  default_effort: string | null;
  default_enabled: boolean | null;
  supports_max_tokens: boolean | null;
  mandatory: boolean;
};

export type ModelOption = {
  id: string;
  name: string | null;
  lab: string | null;
  context_length: number | null;
  max_completion_tokens: number | null;
  prompt_price: string | null;
  completion_price: string | null;
  cache_read_price: string | null;
  cache_write_price: string | null;
  input_modalities: string[] | null;
  output_modalities: string[] | null;
  supports_vision: boolean;
  supports_reasoning: boolean;
  reasoning: ReasoningMeta | null;
  knowledge_cutoff: string | null;
};

export type RunMatrixCell = {
  task: string;
  contestant: string;
  total: number;
  successful: number;
  failed: number;
  current_prompt_version?: string | null;
  current_total?: number;
  current_successful?: number;
  current_failed?: number;
  latest_run_id: string | null;
  latest_status: string | null;
  latest_prompt_version?: string | null;
  mode?: string | null;
  /**
   * Set only by the fleet view (source=all). True when the cell contains runs
   * with no local metrics.json — they count toward `total`, but their cost and
   * prompt version are genuinely unknown, so `current_*` and cost omit them.
   */
  partial?: boolean;
  /** Ids of the runners holding this cell's runs. Fleet view only. */
  runners?: string[];
};

/** A cell recomputed from merged run-level data rather than one runner's aggregate. */
export type FleetMatrixCell = RunMatrixCell & { partial: boolean; runners: string[] };

export type QueueJob = {
  id: string;
  task: string;
  contestant: string;
  mode?: string | null;
  rep?: number | null;
  status: string;
  run_id: string | null;
  error: string | null;
  enqueued_iso: string;
  started_iso?: string | null;
  progress?: QueueProgress | null;
  cancellable?: boolean;
  /** "eval" (default) or a generic job type such as "optimize-glb"; non-eval jobs have empty task/contestant. */
  type?: string;
  result?: Record<string, unknown> | null;
  /** Why a pending job is not running now (a pause, a dependency, a key over its monthly allowance); null = next in line. */
  blocked_reason?: string | null;
};

export type QueueProgress = {
  elapsed_s: number;
  activity: string;
  phase?: "starting" | "modeling" | "capture" | "finalizing" | string;
  current_tool: string | null;
  tool_calls: number;
  tool_call_budget: number | null;
  llm_calls: number;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  /** True once a call used tokens but had no price: the total is unknown, not low. */
  cost_unknown?: boolean;
  capture_stage?: string | null;
  capture_completed?: number | null;
  capture_total?: number | null;
  capture_percent?: number | null;
  last_output_iso?: string | null;
  idle_s?: number | null;
  waiting_on_model_s?: number | null;
};

export type QueueState = {
  running: QueueJob | null;
  pending: QueueJob[];
  done: QueueJob[];
  paused: {
    reason: string;
    job_id: string | null;
    paused_iso: string;
    kind?: "manual" | "error" | string;
    after_current?: boolean;
  } | null;
  counts: { pending: number; done: number; running: number; total: number };
};

export type RunSummary = {
  run_id: string;
  task: string | null;
  model: string | null;
  slug: string | null;
  status: string | null;
  done_declared: boolean;
  tool_calls: number | null;
  cost_usd: number | null;
  provider_route?: string | null;
  /** metrics `provider_backend` ("gemini-api" | "vertex" on the google route). */
  provider_backend?: string | null;
  /** metrics `provider_key`: the runner key slot that billed it; null = the route's default key. */
  provider_key?: RunKeySlot | null;
  /** metrics `started_at` (ISO); absent on older runners, then the run_id stamp dates it. */
  started_at?: string | null;
  cached_tokens: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  prompt_version?: string | null;
  mode?: string | null;
  rep?: number | null;
  has_hero: boolean;
  published: boolean;
  /** Console listing: a budget-exhausted run this console can continue (POST api/runs/<id>/resume). */
  resumable?: boolean;
  /** How many FINISH attempts completed on the run (rolled-back ones do not count). */
  resume_count?: number;
  /** How the latest FINISH attempt ended; rolled_back = it saved no scene, so the run is as it was before it. */
  last_resume_outcome?: { outcome: string | null; rolled_back: boolean; at: string | null } | null;
  /** Runner the run was made on when this console only holds a synced copy; null/absent = made here. */
  synced_from?: string | null;
  /** Why the model loop ended: done | time | tool_calls | no_tool_calls | error (null for one-shot runs). */
  stop_reason?: string | null;
  /** Seconds the model/tool loop ran (what the time limit bounds); total `duration_s` also has setup and capture. */
  model_time_s?: number | null;
  time_limit_s?: number | null;
  tool_call_limit?: number | null;
  duration_s?: number | null;
  /** ISO time the run finished (metrics `finished_at`). */
  finished_at?: string | null;
  /** Why a run that hit a limit cannot be finished (e.g. its transcript is too old to replay). */
  resume_blocker?: string | null;
  /** "animate" on a run of a generated `<base>~animate` task; absent/null on others and on older runners. */
  variant?: string | null;
  /** The task a variant run animates, and the run it started from (metrics `variant` block). */
  base_task?: string | null;
  source_run_id?: string | null;
};

export const pairKey = (task: string, contestant: string) => `${task}\u0000${contestant}`;

export function parsePairKey(key: string): { task: string; contestant: string } {
  const at = key.indexOf("\u0000");
  return { task: key.slice(0, at), contestant: key.slice(at + 1) };
}

export function matrixByPair(cells: RunMatrixCell[]): Map<string, RunMatrixCell> {
  return new Map(cells.map((cell) => [pairKey(cell.task, cell.contestant), cell]));
}

/** Supported modes for task payloads written before the modes field existed. */
export const DEFAULT_TASK_MODES = ["full", "oneshot"] as const;

export function taskSupportsMode(task: EvalTask, mode: string): boolean {
  const modes = task.modes && task.modes.length ? task.modes : DEFAULT_TASK_MODES;
  return (modes as readonly string[]).includes(mode);
}

/** Pre-migration matrix cells and runs are full-mode artifacts. */
export function cellMode(cell: RunMatrixCell): string {
  return cell.mode || "full";
}

export function cellsForMode(cells: RunMatrixCell[], mode: string): RunMatrixCell[] {
  return cells.filter((cell) => cellMode(cell) === mode);
}

/** Actual USD spent by successful (green "Done") runs for each matrix pair. */
export function doneCostByPair(
  runs: RunSummary[],
  tasks: EvalTask[] = [],
  mode?: string,
): Map<string, number> {
  const out = new Map<string, number>();
  const currentVersions = new Map(tasks.map((task) => [task.id, task.prompt_version || "v1"]));
  for (const run of runs) {
    if (run.status !== "ok" || !run.task || !run.slug || run.cost_usd == null) continue;
    if (!Number.isFinite(run.cost_usd)) continue;
    if (mode && (run.mode || "full") !== mode) continue;
    const currentVersion = currentVersions.get(run.task);
    if (currentVersion && (run.prompt_version || "v1") !== currentVersion) continue;
    const key = pairKey(run.task, run.slug);
    out.set(key, (out.get(key) || 0) + run.cost_usd);
  }
  return out;
}

export function activePairKeys(queue: QueueState | null, mode?: string): Set<string> {
  if (!queue) return new Set();
  const jobs = [...queue.pending, ...(queue.running ? [queue.running] : [])];
  return new Set(
    jobs
      .filter((job) => !mode || (job.mode || "full") === mode)
      .map((job) => pairKey(job.task, job.contestant)),
  );
}

// --- Cell state -----------------------------------------------------------
// The historical class a matrix cell renders, independent of live queue and
// selection state (those overlay it). "done" wins over "failed" when a pair
// has both a successful and a failed run.
export type CellHistory = "never" | "done" | "failed" | "outdated";

export function currentSuccessful(cell: RunMatrixCell | undefined): number {
  // A partial cell cannot classify its runs by prompt version, so current_* is
  // 0 by construction. The run still exists — it just lives on a runner we did
  // not pull from — so fall back to the plain success count. Otherwise SELECT
  // UNRUN would re-queue work that is already done.
  if (cell?.partial) return cell.successful;
  return cell?.current_successful ?? cell?.successful ?? 0;
}

export function cellHistory(cell: RunMatrixCell | undefined): CellHistory {
  if (!cell || cell.total === 0) return "never";
  // A partial cell holds runs that were never pulled, so their prompt version
  // is unknown and current_total is 0 by construction — not because the runs
  // are stale. Calling that "outdated" tells the operator to rerun a healthy
  // run. Judge it on the outcome we do know instead.
  if (cell.partial) return cell.successful > 0 ? "done" : "failed";
  const currentTotal = cell.current_total ?? cell.total;
  if (currentTotal === 0) return "outdated";
  if (currentSuccessful(cell) > 0) return "done";
  return "failed";
}

// --- Pair selection -------------------------------------------------------
// Selection is a flat set of (task, contestant) pair keys. Cell clicks toggle
// one pair; row/column headers toggle a whole model row or task column; the
// header tri-state is derived from the set so the two stay in sync by
// construction.
export type TriState = "all" | "some" | "none";

export function togglePair(selection: Set<string>, task: string, contestant: string): Set<string> {
  const next = new Set(selection);
  const key = pairKey(task, contestant);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

function applyKeys(selection: Set<string>, keys: string[], on: boolean): Set<string> {
  const next = new Set(selection);
  for (const key of keys) {
    if (on) next.add(key);
    else next.delete(key);
  }
  return next;
}

export function setRow(selection: Set<string>, contestant: string, taskIds: string[], on: boolean): Set<string> {
  return applyKeys(selection, taskIds.map((task) => pairKey(task, contestant)), on);
}

export function setColumn(selection: Set<string>, task: string, contestantSlugs: string[], on: boolean): Set<string> {
  return applyKeys(selection, contestantSlugs.map((c) => pairKey(task, c)), on);
}

export function allPairKeys(taskIds: string[], contestantSlugs: string[]): string[] {
  const keys: string[] = [];
  for (const c of contestantSlugs) for (const task of taskIds) keys.push(pairKey(task, c));
  return keys;
}

function triState(selection: Set<string>, keys: string[]): TriState {
  if (keys.length === 0) return "none";
  let selected = 0;
  for (const key of keys) if (selection.has(key)) selected += 1;
  if (selected === 0) return "none";
  return selected === keys.length ? "all" : "some";
}

/** A pair that cannot be queued now (an animated variant with no source): it is not counted when judging "all selected". */
export type BlockedPair = (task: string, contestant: string) => boolean;
const queueable = (keys: string[], blocked?: BlockedPair) => (blocked ? keys.filter((key) => { const p = parsePairKey(key); return !blocked(p.task, p.contestant); }) : keys);

export function rowState(selection: Set<string>, contestant: string, taskIds: string[], blocked?: BlockedPair): TriState {
  return triState(selection, queueable(taskIds.map((task) => pairKey(task, contestant)), blocked));
}

export function columnState(selection: Set<string>, task: string, contestantSlugs: string[], blocked?: BlockedPair): TriState {
  return triState(selection, queueable(contestantSlugs.map((c) => pairKey(task, c)), blocked));
}

export function allState(selection: Set<string>, taskIds: string[], contestantSlugs: string[], blocked?: BlockedPair): TriState {
  return triState(selection, queueable(allPairKeys(taskIds, contestantSlugs), blocked));
}

// Every pair with no successful run and not currently queued/running — the
// natural target for "select everything still worth running".
export function unrunSelection(
  taskIds: string[],
  contestantSlugs: string[],
  cells: RunMatrixCell[],
  queue: QueueState | null,
  mode?: string,
): Set<string> {
  const matrix = matrixByPair(mode ? cellsForMode(cells, mode) : cells);
  const active = activePairKeys(queue, mode);
  const next = new Set<string>();
  for (const c of contestantSlugs) {
    for (const task of taskIds) {
      const key = pairKey(task, c);
      if (currentSuccessful(matrix.get(key)) > 0) continue;
      if (active.has(key)) continue;
      next.add(key);
    }
  }
  return next;
}

// Counts for the selection, mirroring the backend's skip logic so the launch
// button can show the exact eligible job count before enqueue. `successful`
// and `active` are always reported for display; `eligible` only subtracts them
// when skip is enabled, matching `POST /api/batch`.
export function selectionCounts(
  selection: Set<string>,
  cells: RunMatrixCell[],
  queue: QueueState | null,
  skipCompleted: boolean,
  mode?: string,
) {
  const matrix = matrixByPair(mode ? cellsForMode(cells, mode) : cells);
  const active = activePairKeys(queue, mode);
  const requested = selection.size;
  let successful = 0;
  let activeCount = 0;
  for (const key of selection) {
    if (currentSuccessful(matrix.get(key)) > 0) successful += 1;
    else if (active.has(key)) activeCount += 1;
  }
  return {
    requested,
    successful,
    active: activeCount,
    eligible: skipCompleted ? requested - successful - activeCount : requested,
  };
}

// The backend batch endpoint takes a task list × contestant list per call.
// A free-form pair selection is not necessarily rectangular, so we group by
// contestant and issue one call per model with that model's selected tasks.
export function groupByContestant(selection: Set<string>): { contestant: string; tasks: string[] }[] {
  const byContestant = new Map<string, string[]>();
  for (const key of selection) {
    const { task, contestant } = parsePairKey(key);
    const tasks = byContestant.get(contestant);
    if (tasks) tasks.push(task);
    else byContestant.set(contestant, [task]);
  }
  return [...byContestant.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([contestant, tasks]) => ({ contestant, tasks: tasks.sort() }));
}

// --- Scope ----------------------------------------------------------------
// A scope restricts which axis members the header/select-all actions touch,
// letting an operator work a subset (e.g. one model family) without the coarse
// whole-row / whole-column reach. `models` and `tasks` are independent sets; an
// EMPTY set on an axis means "no restriction on that axis" (all of it). The
// scope is active when at least one axis is restricted. When no scope is active
// every scoped helper below degenerates to the unscoped behaviour.
export type Scope = { models: Set<string>; tasks: Set<string> };

export const emptyScope = (): Scope => ({ models: new Set(), tasks: new Set() });

export function scopeActive(scope: Scope): boolean {
  return scope.models.size > 0 || scope.tasks.size > 0;
}

/** In-scope models in the given order; an unrestricted model axis returns all. */
export function scopedModels(scope: Scope, allModels: string[]): string[] {
  return scope.models.size ? allModels.filter((m) => scope.models.has(m)) : allModels;
}

/** In-scope tasks in the given order; an unrestricted task axis returns all. */
export function scopedTasks(scope: Scope, allTasks: string[]): string[] {
  return scope.tasks.size ? allTasks.filter((t) => scope.tasks.has(t)) : allTasks;
}

export function toggleScopeModel(scope: Scope, model: string): Scope {
  const models = new Set(scope.models);
  if (models.has(model)) models.delete(model);
  else models.add(model);
  return { models, tasks: new Set(scope.tasks) };
}

export function toggleScopeTask(scope: Scope, task: string): Scope {
  const tasks = new Set(scope.tasks);
  if (tasks.has(task)) tasks.delete(task);
  else tasks.add(task);
  return { models: new Set(scope.models), tasks };
}

// --- Model families -------------------------------------------------------
// A model "family" is one model's base identity — harness and reasoning-effort
// suffix stripped — so every variant of the same model (raw, /think-high, an
// opencode harness build) shares a family. This is the natural unit for a
// reasoning-effort sweep or a harness comparison, and the family chip scopes to
// exactly this set in one click.
export function modelFamily(slug: string): string {
  return parseContestant(slug).model;
}

/** All slugs sharing `slug`'s family, in the order they appear in `allModels`. */
export function familyMembers(slug: string, allModels: string[]): string[] {
  const fam = modelFamily(slug);
  return allModels.filter((m) => modelFamily(m) === fam);
}

/** Group model slugs by family, preserving first-seen order within each group. */
export function groupByFamily(allModels: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of allModels) {
    const fam = modelFamily(m);
    const list = out.get(fam);
    if (list) list.push(m);
    else out.set(fam, [m]);
  }
  return out;
}

/** Scope to a model's whole family (all tasks left unrestricted). */
export function scopeToFamily(slug: string, allModels: string[]): Scope {
  return { models: new Set(familyMembers(slug, allModels)), tasks: new Set() };
}

/** True when the scope is exactly `slug`'s family and nothing else — lets the
 *  family chip act as a toggle (click the active family again to clear). */
export function isFamilyScope(scope: Scope, slug: string, allModels: string[]): boolean {
  if (scope.tasks.size > 0) return false;
  const fam = familyMembers(slug, allModels);
  return scope.models.size === fam.length && fam.every((m) => scope.models.has(m));
}

// --- Scoped selection ops -------------------------------------------------
// Thin wrappers that apply the existing row/column/select-all/unrun operations
// to the in-scope axis members only. A task-column click reaches only in-scope
// MODELS; a model-row click reaches only in-scope TASKS; select-all / unrun act
// on the in-scope rectangle. With no scope these equal the unscoped functions.
export function scopedSetColumn(
  selection: Set<string>, task: string, scope: Scope, allModels: string[], on: boolean,
): Set<string> {
  return setColumn(selection, task, scopedModels(scope, allModels), on);
}

export function scopedSetRow(
  selection: Set<string>, contestant: string, scope: Scope, allTasks: string[], on: boolean,
): Set<string> {
  return setRow(selection, contestant, scopedTasks(scope, allTasks), on);
}

/** Keys of every in-scope pair — the target set for a scoped "select all". */
export function scopedAllKeys(scope: Scope, allTasks: string[], allModels: string[]): string[] {
  return allPairKeys(scopedTasks(scope, allTasks), scopedModels(scope, allModels));
}

export function scopedUnrunSelection(
  scope: Scope, allTasks: string[], allModels: string[],
  cells: RunMatrixCell[], queue: QueueState | null, mode?: string,
): Set<string> {
  return unrunSelection(
    scopedTasks(scope, allTasks),
    scopedModels(scope, allModels),
    cells,
    queue,
    mode,
  );
}

// --- Task column filters --------------------------------------------------
// The matrix can have many task columns; the operator filters them by
// difficulty (1-5), rigidity (1-5), and category. A filter REMOVES columns
// from view (unlike scope, which mutes). An empty set on a facet means "no
// restriction on that facet"; a task is visible when it passes every facet.
// Filters compose with scope: scoped bulk actions run over the visible tasks.
export type TaskFilter = {
  difficulties: Set<number>;
  rigidities: Set<number>;
  categories: Set<string>;
  /** Archived / calibration tasks are hidden from the matrix unless this is on. */
  showRetired: boolean;
  /** Generated animated variants (`<task>~animate`) are hidden from the matrix unless this is on. */
  showVariants: boolean;
};

export const emptyTaskFilter = (): TaskFilter => ({
  difficulties: new Set(), rigidities: new Set(), categories: new Set(), showRetired: false, showVariants: false,
});

export function taskFilterActive(f: TaskFilter): boolean {
  return f.difficulties.size > 0 || f.rigidities.size > 0 || f.categories.size > 0 || f.showRetired || f.showVariants;
}

export function taskMatchesFilter(task: EvalTask, f: TaskFilter): boolean {
  if (f.difficulties.size && !f.difficulties.has(task.difficulty)) return false;
  if (f.rigidities.size && !f.rigidities.has(task.rigidity)) return false;
  if (f.categories.size && !f.categories.has(task.category)) return false;
  if (!f.showRetired && isRetiredStatus(task.status)) return false;
  if (task.variant && !f.showVariants) return false;
  return true;
}

export function filterTasks(tasks: EvalTask[], f: TaskFilter): EvalTask[] {
  return tasks.filter((t) => taskMatchesFilter(t, f));
}

function toggleInSet<T>(set: Set<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

export function toggleShowRetired(f: TaskFilter): TaskFilter {
  return { ...f, showRetired: !f.showRetired };
}
export function toggleShowVariants(f: TaskFilter): TaskFilter {
  return { ...f, showVariants: !f.showVariants };
}
export function toggleFilterDifficulty(f: TaskFilter, d: number): TaskFilter {
  return { ...f, difficulties: toggleInSet(f.difficulties, d) };
}
export function toggleFilterRigidity(f: TaskFilter, r: number): TaskFilter {
  return { ...f, rigidities: toggleInSet(f.rigidities, r) };
}
export function toggleFilterCategory(f: TaskFilter, c: string): TaskFilter {
  return { ...f, categories: toggleInSet(f.categories, c) };
}

// Canonical category display order; unknown categories sort after, alphabetical.
export const TASK_CATEGORY_ORDER = [
  "modeling", "scene", "animation", "procedural", "materials",
  "geonodes", "character", "sculpt", "npr",
] as const;

/** Distinct categories present in the task set, in canonical then alpha order. */
export function taskCategories(tasks: EvalTask[]): string[] {
  const present = [...new Set(tasks.map((t) => t.category).filter(Boolean))];
  const rank = (c: string) => {
    const i = (TASK_CATEGORY_ORDER as readonly string[]).indexOf(c);
    return i === -1 ? TASK_CATEGORY_ORDER.length : i;
  };
  return present.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

// Full gateway effort ladder (richest -> leanest); kept in sync with the
// harness REASONING_EFFORTS and the console selector.
export const GATEWAY_EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal"] as const;

const THINK_SUFFIX_RE = new RegExp(`/think-(?:${GATEWAY_EFFORTS.join("|")})$`);

/** Drop a trailing `/think-<level>` suffix so the base slug can be re-suffixed. */
export function stripThinkSuffix(slug: string): string {
  return slug.replace(THINK_SUFFIX_RE, "");
}

/** Map an effort choice onto a slug: `none` clears the suffix, else `/think-<effort>`. */
export function applyEffortToSlug(slug: string, effort: string): string {
  const base = stripThinkSuffix(slug);
  return effort === "none" ? base : `${base}/think-${effort}`;
}

/** Effort options for the add-model selector, derived from a model's capability. */
export function effortSelectOptions(reasoning: ReasoningMeta | null): {
  options: string[];
  mandatory: boolean;
  defaultLevel: string;
} {
  if (!reasoning) return { options: [], mandatory: false, defaultLevel: "none" };
  // Dedupe: some catalogs list "none" among supported_efforts (or repeat values),
  // and we prepend our own "none" for non-mandatory models — unique keys required.
  const efforts = Array.from(
    new Set(reasoning.supported_efforts.length ? reasoning.supported_efforts : [...GATEWAY_EFFORTS]),
  ).filter((e) => e !== "none");
  const mandatory = reasoning.mandatory;
  const fallback = efforts.includes("high") ? "high" : efforts[0];
  const defaultLevel = mandatory ? (reasoning.default_effort || fallback) : "none";
  return {
    options: mandatory ? efforts : ["none", ...efforts],
    mandatory,
    defaultLevel,
  };
}

/** OpenRouter prices are USD-per-token strings; render as `$X/Mtok` or null. */
export function pricePerMtok(price: string | null | undefined): string | null {
  if (price == null) return null;
  const n = Number(price);
  if (Number.isNaN(n)) return null;
  const per = n * 1e6;
  if (per === 0) return "free";
  return `$${per.toFixed(per < 1 ? 3 : 2)}/M`;
}

/** Total historical runs per contestant slug, summed across the run matrix. */
export function runsByContestant(cells: RunMatrixCell[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const cell of cells) {
    out.set(cell.contestant, (out.get(cell.contestant) || 0) + cell.total);
  }
  return out;
}

/** Proxy path to the active runner, or to registered runner `runnerId` (lib/runnerProxy RUNNER_SELECTOR_PARAM). */
/**
 * Path of a queue read. A poll asks for the newest `recent` finished jobs plus every job enqueued since
 * `doneSince` (a live batch's start), not all 50 the console keeps: those were ~97% of a 100 KB answer
 * relayed through the hub every 3 s. `full` (SHOW ALL) asks for everything. A console that predates
 * the trim ignores the parameters and answers in full.
 */
export function queueReadPath(options: { full?: boolean; recent?: number; doneSince?: string | null } = {}): string {
  if (options.full) return "api/queue";
  const params = new URLSearchParams({ done: String(Math.max(0, Math.floor(options.recent ?? 0))) });
  if (options.doneSince) params.set("done_since", options.doneSince);
  return `api/queue?${params}`;
}

export function runnerPath(path: string, runnerId?: string | null): string {
  const base = `/api/dev/runner/${path.replace(/^\/+/, "")}`;
  if (!runnerId) return base;
  return `${base}${base.includes("?") ? "&" : "?"}bench_runner=${encodeURIComponent(runnerId)}`;
}

export function proxyArtifact(path: string | null, runnerId?: string | null): string | null {
  return path ? runnerPath(path, runnerId) : null;
}

/** A RESULTS card in the ALL RUNNERS view: the run plus where its actions go. */
export type FleetRun = RunSummary & {
  /** Runner that preview/publish/delete act on. */
  runner_id: string;
  /** Names of every runner holding a copy, acting runner first. */
  held_by: string[];
  /** Every runner holding a copy (ALL RUNNERS only); loopback = the dev PC's own console. */
  holders?: { id: string; name: string; loopback: boolean; resume_aware?: boolean }[];
  /** The runner whose own listing says it can resume this run (only the runner that made it can). */
  resume_on?: { id: string; name: string };
};

/** The run hit its time or tool-call limit (the OUT OF TIME marker and view). */
export function hitLimit(run: Pick<RunSummary, "stop_reason">): boolean {
  return run.stop_reason === "time" || run.stop_reason === "tool_calls";
}

const minutes = (seconds: number) => Math.max(0, Math.round(seconds / 60));

/**
 * What the run's limit marker and time line say. `marker` is set only for a run stopped by a limit; the
 * working time ("31 / 30 min" = model/tool loop against its limit) shows for every run that recorded it, and
 * `total` adds setup and capture. Everything is null when the console did not report the fields.
 */
export function limitInfo(run: Partial<Pick<RunSummary, "stop_reason" | "model_time_s" | "time_limit_s" | "tool_call_limit" | "tool_calls" | "duration_s">>): {
  marker: "OUT OF TIME" | "OUT OF TOOL CALLS" | null;
  working: string | null;
  calls: string | null;
  total: string | null;
} {
  const marker = run.stop_reason === "time" ? "OUT OF TIME" : run.stop_reason === "tool_calls" ? "OUT OF TOOL CALLS" : null;
  const num = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  const used = num(run.model_time_s) ? minutes(run.model_time_s) : null;
  const working = used === null ? null : num(run.time_limit_s) ? `${used} / ${minutes(run.time_limit_s)} min` : `${used} min`;
  const calls = num(run.tool_calls) && num(run.tool_call_limit) ? `${run.tool_calls} / ${run.tool_call_limit} calls` : null;
  const total = num(run.duration_s) ? `${minutes(run.duration_s)} min total with capture` : null;
  return { marker, working, calls, total };
}

/** One line on a failed FINISH attempt (cancelled, hung, crashed, provider error), or null when there was none. */
export function lastAttemptNote(run: Pick<RunSummary, "last_resume_outcome">): string | null {
  const last = run.last_resume_outcome;
  if (!last || !last.outcome || last.outcome === "ok") return null;
  return last.rolled_back
    ? `Last FINISH attempt ended ${last.outcome} and was rolled back: the run is as it was`
    : `Last FINISH attempt ended ${last.outcome}; the run carries on from where that left it`;
}

/** Can this run be finished, and if not why: the OUT OF TIME view's status column. */
export function finishState(run: FleetRun): { can: true; runner: string } | { can: false; reason: string } {
  const target = run.resume_on;
  if (target) return { can: true, runner: target.name };
  if (run.resume_blocker) return { can: false, reason: run.resume_blocker };
  const older = olderHolder(run);
  if (older && !run.synced_from) {
    return { can: false, reason: `${older.name} runs an older version that cannot finish runs yet; it can finish this after it updates` };
  }
  if (run.synced_from) {
    return { can: false, reason: `Made on ${run.synced_from}; only that runner can finish it, and it is not listing the run as finishable (offline, or an older version)` };
  }
  return { can: false, reason: "No runner offers to finish it" };
}

/**
 * A runner holding this run whose listing predates FINISH: its rows carry no `resumable` field at all
 * (a current console always sends true or false). Explicit, not inferred from a missing button.
 */
export function olderHolder(run: Pick<FleetRun, "holders">): { id: string; name: string } | null {
  const holders = (run.holders ?? []).filter((holder) => holder.resume_aware === false);
  return holders.find((holder) => !holder.loopback) ?? holders[0] ?? null;
}

/** Why an OUT OF TIME run has no FINISH (the card and the detail view say it), or null when it has one or did not stop at a limit. */
export function unfinishableReason(run: FleetRun): string | null {
  if (!hitLimit(run)) return null;
  const state = finishState(run);
  return state.can ? null : state.reason;
}

/** Where FINISH goes for a run, or null when no runner offers it. */
export function resumeTarget(run: FleetRun): { id: string; name: string } | null {
  return run.resume_on ?? null;
}

/**
 * Where a heavy job (optimize-glb...) for this run should go: the runner is the workhorse, so prefer a
 * non-loopback holder over the dev PC's console, whose copy of a synced run must not be mutated
 * (run sync would then flag a conflict). `local` = only the dev PC holds it.
 */
export function jobRunnerFor(run: FleetRun): { id: string; name: string; local: boolean } {
  const holders = run.holders ?? [];
  const remote = holders.find((holder) => !holder.loopback);
  if (remote) return { id: remote.id, name: remote.name, local: false };
  const first = holders[0];
  return { id: first?.id ?? run.runner_id, name: first?.name ?? "active runner", local: first ? first.loopback : false };
}

/**
 * Where a job that must run on the run's own scene goes (MAKE SPLAT): the run's home runner, the one that
 * made it, while it still holds the run; otherwise the same choice as jobRunnerFor.
 */
export function homeJobRunner(run: FleetRun, home: { id: string; name: string; loopback: boolean } | null): { id: string; name: string; local: boolean } {
  const holders = run.holders ?? [];
  if (home && (holders.length === 0 || holders.some((holder) => holder.id === home.id))) return { id: home.id, name: home.name, local: home.loopback };
  return jobRunnerFor(run);
}

export type FleetListing = { id: string; name: string; url: string; runs: RunSummary[] };

/** One runner's listing as /api/dev/runs-unified?listings=1 relays it (lib/runsUnified RunnerListing). */
export type UnifiedListing = { id: string; name: string; url: string; reachable: boolean; runs: unknown[] };

/**
 * RESULTS cards from the listings the fleet view already fetched, named the way the page's own registry
 * names each runner; the same result listing every runner directly would give (loadFleetRuns).
 */
export function fleetFromListings(
  listings: UnifiedListing[],
  runners: { id: string; name: string; url: string }[],
): { runs: FleetRun[]; down: string[] } {
  const known = new Map(runners.map((runner) => [runner.id, runner]));
  const named = (listing: UnifiedListing) => known.get(listing.id) ?? { id: listing.id, name: listing.name, url: listing.url };
  const runs = mergeFleetRuns(listings.filter((listing) => listing.reachable).map((listing) => ({
    ...named(listing),
    runs: listing.runs.filter((run): run is RunSummary => typeof (run as RunSummary | null)?.run_id === "string"),
  })));
  const down = listings.filter((listing) => !listing.reachable).map((listing) => runnerLabel(named(listing)));
  return { runs, down };
}

/** The dev PC's own console (one definition, shared with the runner marks). */
export const isLoopback = isLoopbackUrl;

/**
 * Where a contestant add/delete goes. The dev PC's contestants.yaml is the
 * source of truth, so writes target the local (loopback) console; when the
 * active runner is a different one it is synced afterwards so its Models list
 * shows the change. With no runner registered the default target is the local
 * console already. With runners registered but none local, the write falls
 * back to the active runner (`fallback`) and the UI says so.
 */
export function contestantWriteTarget(
  runners: { id: string; url: string }[],
  activeId: string | null,
): { writeTo: string | null; syncActive: boolean; fallback: boolean } {
  const local = runners.find((runner) => isLoopback(runner.url));
  if (local) {
    const active = runners.find((runner) => runner.id === activeId);
    return { writeTo: local.id, syncActive: Boolean(active && active.id !== local.id), fallback: false };
  }
  return { writeTo: null, syncActive: false, fallback: runners.length > 0 };
}

/**
 * Merge per-runner run lists into one, one card per run_id. A run pulled down
 * from a remote runner exists on both; the local console's copy wins, because
 * the local runs/ tree is what deploys publish from.
 */
export function mergeFleetRuns(listings: FleetListing[]): FleetRun[] {
  const ordered = [...listings].sort((a, b) => Number(isLoopback(b.url)) - Number(isLoopback(a.url)));
  const byId = new Map<string, FleetRun>();
  for (const listing of ordered) {
    for (const run of listing.runs) {
      const existing = byId.get(run.run_id);
      if (existing) {
        if (!existing.held_by.includes(listing.name)) existing.held_by.push(listing.name);
        existing.holders?.push({ id: listing.id, name: listing.name, loopback: isLoopback(listing.url), resume_aware: typeof run.resumable === "boolean" });
        // The runner that made the run knows why it cannot be finished; a synced copy does not.
        if (!run.synced_from && existing.synced_from) {
          existing.synced_from = null;
          existing.resume_blocker = run.resume_blocker;
        }
        // The dev PC's synced copy is never resumable; the runner that made the run is.
        if (run.resumable && !existing.resume_on) {
          existing.resume_on = { id: listing.id, name: listing.name };
          existing.resumable = true;
          existing.resume_count = run.resume_count;
        }
      } else {
        byId.set(run.run_id, {
          ...run, runner_id: listing.id, held_by: [listing.name],
          holders: [{ id: listing.id, name: listing.name, loopback: isLoopback(listing.url), resume_aware: typeof run.resumable === "boolean" }],
          ...(run.resumable ? { resume_on: { id: listing.id, name: listing.name } } : {}),
        });
      }
    }
  }
  // Newest first, as each console lists them. Ids are task__slug__rN__YYYYMMDD-HHMMSS,
  // so order by the trailing stamp, not the whole id (that would group by task).
  const stamp = (id: string) => id.slice(id.lastIndexOf("__") + 2);
  return [...byId.values()].sort((a, b) => stamp(b.run_id).localeCompare(stamp(a.run_id)));
}

export function apiError(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
    const b = body as { error: string; unknown_tasks?: unknown; unknown_contestants?: unknown };
    // The console's 404 lists exactly which ids it doesn't know; name them.
    const names = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    const parts = [b.error];
    const tasks = names(b.unknown_tasks);
    const contestants = names(b.unknown_contestants);
    if (tasks.length) parts.push(`tasks: ${tasks.join(", ")}`);
    if (contestants.length) parts.push(`contestants: ${contestants.join(", ")}`);
    return parts.join(" — ");
  }
  return fallback;
}

/**
 * Monthly API allowances per provider route (USD, calendar month UTC). Routes
 * without an entry are tracked but have no budget bar.
 */
export const MONTHLY_BUDGETS_USD: Record<string, number> = { anthropic: 100, openai: 100 };

/** When a run started: metrics `started_at`, else the run_id's trailing YYYYMMDD-HHMMSS stamp (UTC). */
export function runStartedAt(run: Pick<RunSummary, "run_id" | "started_at">): Date | null {
  if (run.started_at) {
    const parsed = new Date(run.started_at);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const m = /__(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(run.run_id);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : null;
}

/** A runner key slot as a run records it (metrics provider_key): never the key. */
export type RunKeySlot = { id: string; name: string };

/** One runner's named key for a route (console GET api/settings/keys). */
export type KeySlotInfo = { id: string; name: string; allowance_usd: number | null; persisted?: boolean; active?: boolean };
/** Route -> slots, merged over every registered runner. */
export type KeySlotsByRoute = Record<string, KeySlotInfo[]>;

/** The id every runner gives a route's original single key. */
export const DEFAULT_KEY_SLOT = "default";

/** Spend on one named key of a route. Keys are matched across runners by name. */
export type KeySpend = {
  name: string;
  isDefault: boolean;
  runs: number;
  totalUsd: number;
  monthRuns: number;
  monthUsd: number;
  unpriced: number;
  /** The bar's allowance: the slot's own, else (default key only) the route's guide budget. */
  budgetUsd: number | null;
  /** The allowance is set on the key's slot: only then does reaching it stop new runs. A guide budget never does. */
  allowanceSet: boolean;
};

export type ProviderSpend = {
  route: string;
  /** Per named key, default key first; one entry when the route has a single key. */
  keys: KeySpend[];
  runs: number;
  totalUsd: number;
  monthRuns: number;
  monthUsd: number;
  /** Runs with no recorded cost: the totals undercount by these. */
  unpriced: number;
  budgetUsd: number | null;
};

export type SpendSummary = { month: string; totalUsd: number; monthUsd: number; providers: ProviderSpend[] };

/**
 * Spend per provider route, all-time and for the current UTC calendar month,
 * over every listed run whatever its status (failed runs still bill), split
 * per named runner key. Runs recorded before routing existed went through
 * OpenRouter; runs with no recorded key slot billed the route's default key.
 * A key's allowance comes from the runners' key slots; the default key falls
 * back to the route's MONTHLY_BUDGETS_USD entry. A route's own budget is its
 * keys' allowances summed (null when none has one).
 */
export function spendByProvider(
  runs: (Pick<RunSummary, "run_id" | "started_at" | "cost_usd" | "provider_route">
    & Partial<Pick<RunSummary, "tokens_in" | "tokens_out" | "provider_key">>)[],
  now: Date = new Date(),
  budgets: Record<string, number> = MONTHLY_BUDGETS_USD,
  slots: KeySlotsByRoute = {},
): SpendSummary {
  const month = now.toISOString().slice(0, 7);
  type Bucket = KeySpend & { id: string };
  const byRoute = new Map<string, Map<string, Bucket>>();
  const defaultSlot = (route: string) => (slots[route] ?? []).find((s) => s.id === DEFAULT_KEY_SLOT);
  const bucket = (route: string, slot: RunKeySlot | null | undefined) => {
    let keys = byRoute.get(route);
    if (!keys) { keys = new Map(); byRoute.set(route, keys); }
    const isDefault = !slot || slot.id === DEFAULT_KEY_SLOT;
    const id = isDefault ? DEFAULT_KEY_SLOT : `name:${slot.name.trim().toLowerCase()}`;
    let entry = keys.get(id);
    if (!entry) {
      const named = isDefault ? null : (slots[route] ?? []).find((s) => s.id !== DEFAULT_KEY_SLOT && s.name.trim().toLowerCase() === slot.name.trim().toLowerCase());
      const def = defaultSlot(route);
      entry = {
        id, isDefault,
        name: isDefault ? def?.name ?? "default key" : slot.name,
        runs: 0, totalUsd: 0, monthRuns: 0, monthUsd: 0, unpriced: 0,
        budgetUsd: isDefault ? def?.allowance_usd ?? budgets[route] ?? null : named?.allowance_usd ?? null,
        allowanceSet: (isDefault ? def?.allowance_usd : named?.allowance_usd) != null,
      };
      keys.set(id, entry);
    }
    return entry;
  };
  for (const route of Object.keys(budgets)) bucket(route, null);
  for (const [route, list] of Object.entries(slots)) for (const slot of list) bucket(route, slot);
  for (const run of runs) {
    const entry = bucket(run.provider_route || "openrouter", run.provider_key);
    const cost = typeof run.cost_usd === "number" && Number.isFinite(run.cost_usd) ? run.cost_usd : null;
    const inMonth = runStartedAt(run)?.toISOString().slice(0, 7) === month;
    entry.runs += 1;
    if (inMonth) entry.monthRuns += 1;
    // No cost and no tokens: the run failed before any billed response (a
    // rejected key, Blender never came up), so it cost nothing.
    const billed = (run.tokens_in ?? 0) > 0 || (run.tokens_out ?? 0) > 0;
    if (cost == null) { if (billed) entry.unpriced += 1; continue; }
    entry.totalUsd += cost;
    if (inMonth) entry.monthUsd += cost;
  }
  const providers: ProviderSpend[] = [...byRoute.entries()].map(([route, map]) => {
    // An untouched default key (no runs, no allowance) on a route that has named keys is noise.
    const keys = [...map.values()]
      .filter((k) => !(k.isDefault && map.size > 1 && k.runs === 0 && k.budgetUsd == null))
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name))
      .map(({ id: _id, ...rest }) => rest);
    const allowances = keys.map((k) => k.budgetUsd).filter((v): v is number => v != null);
    const sum = (pick: (k: KeySpend) => number) => keys.reduce((total, k) => total + pick(k), 0);
    return {
      route, keys,
      runs: sum((k) => k.runs), totalUsd: sum((k) => k.totalUsd),
      monthRuns: sum((k) => k.monthRuns), monthUsd: sum((k) => k.monthUsd),
      unpriced: sum((k) => k.unpriced),
      budgetUsd: allowances.length ? allowances.reduce((a, b) => a + b, 0) : null,
    };
  }).sort((a, b) => b.totalUsd - a.totalUsd || a.route.localeCompare(b.route));
  return {
    month,
    totalUsd: providers.reduce((sum, p) => sum + p.totalUsd, 0),
    monthUsd: providers.reduce((sum, p) => sum + p.monthUsd, 0),
    providers,
  };
}

/** Merge each runner's key slots (GET api/settings/keys) into route -> slots, one per id+name. */
export function mergeKeySlots(perRunner: ({ routes?: Record<string, { slots?: KeySlotInfo[] }> } | null)[]): KeySlotsByRoute {
  const out: KeySlotsByRoute = {};
  for (const entry of perRunner) {
    for (const [route, info] of Object.entries(entry?.routes ?? {})) {
      const list = (out[route] ??= []);
      for (const slot of info?.slots ?? []) {
        const same = list.find((s) => s.id === slot.id && s.name.trim().toLowerCase() === slot.name.trim().toLowerCase());
        if (!same) list.push({ id: slot.id, name: slot.name, allowance_usd: slot.allowance_usd ?? null });
        else if (same.allowance_usd == null && slot.allowance_usd != null) same.allowance_usd = slot.allowance_usd;
      }
    }
  }
  return out;
}
