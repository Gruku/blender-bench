import "server-only";
import fs from "node:fs";
import path from "node:path";
import { listRuns, type RunSummary } from "./runsData";
import { parseDeliverable, taskCapturesVideo } from "./autoView";
import { isAnimatedTask } from "./taskKinds";
import {
  composePrompt,
  parseTaskStatus,
  type BlockPosition,
  type BlockScope,
  type TaskBlockRef,
  type BenchTask,
  type PromptBlock,
  type PromptSegment,
  type SystemPrompt,
} from "./promptCompose";
import { normalizeBreaking, type BreakingTable } from "./promptCompat";
import { nextVersionOf } from "./variantEdit";
import { hasVariant, isTaskOrVariantId, makeVariant, parseVariantId, parseVariantTemplate, TEMPLATES_DIRNAME, type VariantKind, type VariantTemplate } from "./taskVariants";

/**
 * Loader for the benchmark task library. Task files live in the harness
 * `tasks/` directory as `<id>.md`: a block of `key: value` header lines, a line
 * that is exactly `---`, then the free-text prompt body. Reads happen on demand
 * (server-side) so newly authored tasks appear on refresh.
 */

// Composition types + logic are pure (client-safe) and re-exported for callers.
export { composePrompt };
export type { BlockPosition, BlockScope, TaskBlockRef, BenchTask, PromptBlock, PromptSegment, SystemPrompt };

const ID_RE = /^[\w.-]+$/;
const HEADER_RE = /^([a-zA-Z_]+):\s*(.*)$/;
const BLOCKS_SUBDIR = "_blocks";
const VERSIONS_SUBDIR = "_versions";
const SYSTEM_SUBDIR = "_system";
const SYSTEM_FILENAME = "system.md";
const CATEGORY_SYSTEM_SUBDIR = "categories";

/** Slug rule for task ids written via the dev editor (rejects traversal). */
export const TASK_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const PROMPT_VERSION_RE = /^v([1-9]\d*)$/;

export type TaskPromptVersion = {
  version: string;
  prompt: string;
  /** 3d-mode variant live at this version; absent when the task had none. */
  prompt3d?: string;
  latest: boolean;
};

function serializeBlockRefs(blocks: TaskBlockRef[]): string {
  return blocks.map((b) => (b.position ? `${b.id}@${b.position}` : b.id)).join(", ");
}

function parseBlockRefs(value: string): TaskBlockRef[] {
  const refs: TaskBlockRef[] = [];
  for (const entry of value.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [id, pos] = trimmed.split("@").map((s) => s.trim());
    if (!id) continue;
    refs.push(pos === "start" || pos === "end" ? { id, position: pos } : { id });
  }
  return refs;
}

/** Parse `[a, b]` (or bare `a, b`) single-line list headers; blanks dropped. */
export function parseFlowList(value: string): string[] {
  return value
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Serialize a task back to its `key: value` header + `---` + body form. */
export function serializeTask(t: BenchTask): string {
  const header = [
    `id: ${t.id}`,
    `title: ${t.title}`,
    `category: ${t.category}`,
  ];
  if (t.suite) header.push(`suite: ${t.suite}`);
  if (t.status && t.status !== "active") header.push(`status: ${t.status}`);
  if (t.brief) header.push(`brief: ${t.brief}`);
  if (t.skill) header.push(`skill: ${t.skill}`);
  if (t.declaredView) header.push(`default_view: ${t.declaredView}`);
  if (t.declaredDeliverable) header.push(`deliverable: ${t.declaredDeliverable}`);
  header.push(`difficulty: ${t.difficulty}`, `capture: ${t.capture}`);
  if (t.budget) header.push(`budget: ${t.budget}`);
  if (t.assets) header.push(`assets: ${t.assets}`);
  if (t.references?.length) header.push(`references: [${t.references.join(", ")}]`);
  if (t.startBlend) header.push(`start_blend: ${t.startBlend}`);
  if (t.views?.length) header.push(`views: [${t.views.join(", ")}]`);
  if (t.blocks && t.blocks.length) header.push(`blocks: ${serializeBlockRefs(t.blocks)}`);
  for (const [key, value] of Object.entries(t.extraHeaders ?? {})) {
    header.push(`${key}: ${value}`);
  }
  // Preserve the 3d-mode variant so an editor read-modify-write never drops it.
  const body = t.prompt3d ? `${t.prompt}\n\n--- 3d ---\n\n${t.prompt3d}` : t.prompt;
  return `${header.join("\n")}\n---\n${body}\n`;
}

/** True when the composed brief differs: base prompt, 3d prompt or block refs. */
export function promptContentChanged(prev: BenchTask, next: BenchTask): boolean {
  return (
    prev.prompt.trim() !== next.prompt.trim()
    || (prev.prompt3d ?? "").trim() !== (next.prompt3d ?? "").trim()
    || serializeBlockRefs(prev.blocks ?? []) !== serializeBlockRefs(next.blocks ?? [])
  );
}

/** Task ids that must not be dealt into new vote pairings (archived + calibration). */
export function unpairableTaskIds(root: string = tasksDir()): Set<string> {
  // A variant of an archived base is archived too (its history stays viewable, nothing new is dealt).
  return new Set(listTasks(root, { variants: true }).filter((t) => t.status && t.status !== "active").map((t) => t.id));
}

/** Resolve the tasks directory: env override, else repo-root `tasks/`. */
export function tasksDir(): string {
  return process.env.BENCH_TASKS_DIR || path.resolve(process.cwd(), "..", "..", "tasks");
}

/**
 * Parse one task file. Splits on the FIRST line that is exactly `---` so `---`
 * inside the prompt body is preserved. Returns null if there is no separator or
 * no `id` (malformed); missing optional keys are tolerated.
 */
export function parseTaskFile(raw: string, viewTable: DefaultViewTable = {}): BenchTask | null {
  const lines = raw.split(/\r?\n/);
  // Harness-authored tasks are fenced YAML frontmatter (`---` first, headers, `---`);
  // older/editor-written ones omit the opening fence. Accept both.
  const start = lines[0]?.trim() === "---" ? 1 : 0;
  const sepRel = lines.slice(start).findIndex((l) => l.trim() === "---");
  if (sepRel === -1) return null;
  const sep = sepRel + start;

  const headers: Record<string, string> = {};
  const headLines = lines.slice(start, sep);
  for (let i = 0; i < headLines.length; i++) {
    const m = HEADER_RE.exec(headLines[i]);
    if (!m) continue;
    headers[m[1]] = m[2].trim();
    // YAML block list (`references:` then `  - path` lines) — what the authored
    // tasks and the harness use; fold it into the `a, b` form parseFlowList reads.
    if (!headers[m[1]]) {
      const items: string[] = [];
      for (let j = i + 1; j < headLines.length; j++) {
        const item = /^\s+-\s+(.+?)\s*$/.exec(headLines[j]);
        if (!item) break;
        items.push(item[1]);
      }
      if (items.length) headers[m[1]] = items.join(", ");
    }
  }
  if (!headers.id) return null;

  // Body may carry an optional 3d-mode variant after a line that is exactly
  // `--- 3d ---`: text before is the base prompt, text after is the 3d prompt.
  // (Harness owns the strict rules — modes-gating, empty-section rejection; the
  // web parser stays lenient and only splits.)
  const body = lines.slice(sep + 1);
  const marker = body.findIndex((l) => l.trim() === "--- 3d ---");
  const baseBody = marker === -1 ? body : body.slice(0, marker);
  const variantBody = marker === -1 ? [] : body.slice(marker + 1);

  const difficulty = Number(headers.difficulty);
  const task: BenchTask = {
    id: headers.id,
    title: headers.title ?? headers.id,
    category: headers.category ?? "",
    difficulty: Number.isFinite(difficulty) ? difficulty : 0,
    capture: headers.capture ?? "",
    prompt: baseBody.join("\n").trim(),
  };
  const prompt3d = variantBody.join("\n").trim();
  if (prompt3d) task.prompt3d = prompt3d;
  if (headers.suite) task.suite = headers.suite;
  // YAML ends a plain scalar at " #": `status: archived  # note` is archived.
  const status = parseTaskStatus(headers.status?.replace(/\s+#.*$/, "").trim());
  if (status && status !== "active") task.status = status;
  if (headers.budget) task.budget = headers.budget;
  if (headers.assets) task.assets = headers.assets;
  if (headers.brief) task.brief = headers.brief;
  if (headers.skill) task.skill = headers.skill;
  const declared = headers.default_view?.replace(/\s+#.*$/, "").trim().toLowerCase();
  let badView: string | undefined;
  if (declared === "2d" || declared === "3d") task.declaredView = declared;
  else if (headers.default_view) {
    badView = headers.default_view;
    console.warn(`[tasks] ${headers.id}: default_view must be 2d or 3d, got "${badView}"; the harness will reject this task`);
  }
  task.defaultView = resolveDefaultView(viewTable, task.capture, task.category, task.declaredView);
  // `deliverable: scene | glb`: what the task hands in. A scene opens on the splat under AUTO, a game-ready GLB on its GLB.
  const declaredDeliverable = parseDeliverable(headers.deliverable);
  let badDeliverable: string | undefined;
  if (declaredDeliverable) task.declaredDeliverable = declaredDeliverable;
  else if (headers.deliverable) {
    badDeliverable = headers.deliverable;
    console.warn(`[tasks] ${headers.id}: deliverable must be scene or glb, got "${badDeliverable}"; AUTO treats it as scene`);
  }
  if (headers.start_blend) task.startBlend = headers.start_blend;
  const references = parseFlowList(headers.references ?? "");
  if (references.length) task.references = references;
  const views = parseFlowList(headers.views ?? "");
  if (views.length) task.views = views;
  if (headers.blocks) {
    const refs = parseBlockRefs(headers.blocks);
    if (refs.length) task.blocks = refs;
  }
  const KNOWN = new Set(["id", "title", "category", "suite", "difficulty", "capture", "budget", "assets", "blocks", "brief", "skill", "references", "start_blend", "views", "status", "default_view", "deliverable"]);
  const extras: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!KNOWN.has(key)) extras[key] = value;
  }
  // An unrecognised default_view stays visible (and survives a save) instead of vanishing.
  if (badView) extras.default_view = badView;
  if (badDeliverable) extras.deliverable = badDeliverable;
  if (Object.keys(extras).length) task.extraHeaders = extras;
  return task;
}

/** tasks/_default_views.json: capture / category -> "2d" | "3d", plus a fallback. */
export type DefaultViewTable = {
  capture?: Record<string, string>;
  category?: Record<string, string>;
  fallback?: string;
};

/** Explicit declaration, then capture, then category, then fallback. Mirrors the harness's resolve_default_view. */
export function resolveDefaultView(
  table: DefaultViewTable,
  capture: string,
  category: string,
  declared?: "2d" | "3d" | null,
): "2d" | "3d" {
  if (declared) return declared;
  const v = table.capture?.[capture] ?? table.category?.[category] ?? table.fallback;
  return v === "2d" ? "2d" : "3d";
}

/** Missing file = all-3d; malformed or out-of-range values are logged loudly (the harness raises). */
export function loadDefaultViewTable(root: string = tasksDir()): DefaultViewTable {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(root, "_default_views.json"), "utf8");
  } catch {
    return {};
  }
  try {
    const table = JSON.parse(raw) as DefaultViewTable;
    const values = [table.fallback ?? "3d", ...Object.values(table.capture ?? {}), ...Object.values(table.category ?? {})];
    const bad = values.filter((v) => v !== "2d" && v !== "3d");
    if (bad.length) throw new Error(`values must be 2d or 3d, got ${JSON.stringify(bad)}`);
    return table;
  } catch (error) {
    console.error(`[tasks] _default_views.json is invalid, every task falls back to 3d: ${error instanceof Error ? error.message : error}`);
    return {};
  }
}

/** The shared template of a variant kind (tasks/_variants/<kind>.md), or null when it is missing or unreadable. */
export function loadVariantTemplate(root: string = tasksDir(), kind: VariantKind = "animate"): VariantTemplate | null {
  try {
    return parseVariantTemplate(fs.readFileSync(path.join(root, TEMPLATES_DIRNAME, `${kind}.md`), "utf8"), kind);
  } catch {
    return null;
  }
}

/**
 * All tasks on disk, sorted by difficulty then id. Unparseable files skipped. With `variants`, every task that has an
 * animate variant is followed by it (generated, never a file), as the console lists them; a missing template lists none.
 */
export function listTasks(root: string = tasksDir(), opts: { variants?: boolean } = {}): BenchTask[] {
  let files: string[];
  try {
    // `.md` files at the root only; the `_blocks/` subdir (and any `_`-prefixed
    // entry) is not a task and is ignored.
    files = fs.readdirSync(root).filter((f) => f.endsWith(".md") && !f.startsWith("_"));
  } catch {
    return [];
  }

  const tasks: BenchTask[] = [];
  const viewTable = loadDefaultViewTable(root);
  for (const file of files) {
    try {
      const parsed = parseTaskFile(fs.readFileSync(path.join(root, file), "utf8"), viewTable);
      if (parsed) tasks.push(parsed);
    } catch {
      // skip unreadable file
    }
  }
  if (opts.variants) {
    const template = loadVariantTemplate(root);
    if (template) {
      for (const base of [...tasks]) {
        if (hasVariant(base)) tasks.push(makeVariant(base, template, resolveDefaultView(viewTable, template.capture, template.category)));
      }
    }
  }
  tasks.sort((a, b) => a.difficulty - b.difficulty || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return tasks;
}

/** Ids of the animated tasks (see isAnimatedTask), variants included: the one flag pages use to show the animation icon. */
export function animatedTaskIds(root: string = tasksDir()): Set<string> {
  return new Set(listTasks(root, { variants: true }).filter(isAnimatedTask).map((t) => t.id));
}

/**
 * Ids of the tasks whose runs are judged on a video and never held for a splat: variants and tasks the harness captures as
 * video (autoView taskCapturesVideo). Differs from animatedTaskIds (icon: "animation:" header too) by design: this one is
 * the vote-pool rule, so the Eval Lab's OUTPUTS line says what voting will do.
 */
export function videoTaskIds(root: string = tasksDir()): Set<string> {
  return new Set(listTasks(root, { variants: true }).filter((t) => !!t.variant || taskCapturesVideo(t)).map((t) => t.id));
}

/** A single task by id (a `<base>~animate` id gives the generated variant), or null if malformed / absent / unparseable / unavailable. */
export function getTask(id: string, root: string = tasksDir()): BenchTask | null {
  const variant = parseVariantId(id);
  if (variant) {
    const base = getTask(variant.base, root);
    const template = base && loadVariantTemplate(root, variant.kind);
    if (!base || !template || !hasVariant(base)) return null;
    const views = loadDefaultViewTable(root);
    return makeVariant(base, template, resolveDefaultView(views, template.capture, template.category));
  }
  if (!ID_RE.test(id)) return null;
  try {
    return parseTaskFile(fs.readFileSync(path.join(root, `${id}.md`), "utf8"), loadDefaultViewTable(root));
  } catch {
    return null;
  }
}

/** The current prompt version declared by a task (legacy files default to v1). */
export function taskPromptVersion(task: BenchTask): string {
  const version = task.extraHeaders?.prompt_version;
  return version && PROMPT_VERSION_RE.test(version) ? version : "v1";
}

/** Versions this task declares as BREAKING (`prompt_breaking: [v2]`); empty when none (lib/promptCompat). */
export function taskPromptBreaking(task: BenchTask): string[] {
  return taskPromptJudged(task) ?? [];
}

/**
 * The explicit judgement: the normalized list when the task has a `prompt_breaking` key (even
 * `[]`, meaning "judged, nothing breaking"), null when it was never judged. Drift and the
 * Eval Lab matrix only treat older same-epoch versions as compatible for judged tasks.
 */
export function taskPromptJudged(task: BenchTask): string[] | null {
  const raw = task.extraHeaders?.prompt_breaking;
  return raw === undefined ? null : normalizeBreaking(parseFlowList(raw));
}

/** task id -> breaking versions, for every task that declares any. */
export function loadBreakingTable(root: string = tasksDir()): BreakingTable {
  const table: BreakingTable = {};
  for (const task of listTasks(root, { variants: true })) {
    const breaking = taskPromptBreaking(task);
    if (breaking.length) table[task.id] = breaking;
  }
  return table;
}

/** Increment a canonical `vN` prompt version. */
export function nextPromptVersion(version: string): string {
  return nextVersionOf(version);
}

/** Prompt-history storage. Task metadata stays in the root task file; history is body-only. */
export function taskPromptVersionsDir(id: string, root: string = tasksDir()): string {
  return path.join(root, VERSIONS_SUBDIR, id);
}

export function serializeTaskPromptVersion(version: string, prompt: string, prompt3d?: string): string {
  if (!PROMPT_VERSION_RE.test(version)) throw new Error(`invalid prompt version: ${version}`);
  // One version covers both bodies (tasks/CONVENTIONS.md) — archive the 3d
  // variant in the same `--- 3d ---` form the root task file uses.
  const body = prompt3d ? `${prompt.trim()}\n\n--- 3d ---\n\n${prompt3d.trim()}` : prompt.trim();
  return `prompt_version: ${version}\n---\n${body}\n`;
}

export function parseTaskPromptVersionFile(raw: string): Omit<TaskPromptVersion, "latest"> | null {
  const lines = raw.split(/\r?\n/);
  const sep = lines.findIndex((line) => line.trim() === "---");
  if (sep === -1) return null;
  const header = lines.slice(0, sep).find((line) => line.startsWith("prompt_version:"));
  const version = header?.slice("prompt_version:".length).trim();
  if (!version || !PROMPT_VERSION_RE.test(version)) return null;
  const body = lines.slice(sep + 1);
  const marker = body.findIndex((l) => l.trim() === "--- 3d ---");
  const prompt = (marker === -1 ? body : body.slice(0, marker)).join("\n").trim();
  const prompt3d = marker === -1 ? "" : body.slice(marker + 1).join("\n").trim();
  return prompt3d ? { version, prompt, prompt3d } : { version, prompt };
}

/** All immutable historical prompt bodies plus the current root task version. */
export function listTaskPromptVersions(id: string, root: string = tasksDir()): TaskPromptVersion[] {
  if (!isTaskOrVariantId(id)) return [];
  const versions = new Map<string, TaskPromptVersion>();
  try {
    for (const file of fs.readdirSync(taskPromptVersionsDir(id, root))) {
      if (!file.endsWith(".md")) continue;
      const parsed = parseTaskPromptVersionFile(
        fs.readFileSync(path.join(taskPromptVersionsDir(id, root), file), "utf8"),
      );
      if (parsed) versions.set(parsed.version, { ...parsed, latest: false });
    }
  } catch {
    // A task with no archived history simply exposes its current version.
  }
  const current = getTask(id, root);
  if (current) {
    const version = taskPromptVersion(current);
    versions.set(version, {
      version,
      prompt: current.prompt,
      ...(current.prompt3d ? { prompt3d: current.prompt3d } : {}),
      latest: true,
    });
  }
  return [...versions.values()].sort((a, b) => {
    const av = Number(PROMPT_VERSION_RE.exec(a.version)?.[1] ?? 0);
    const bv = Number(PROMPT_VERSION_RE.exec(b.version)?.[1] ?? 0);
    return bv - av;
  });
}

/** Snapshot the current body without ever mutating an existing historical version. */
export function archiveTaskPromptVersion(task: BenchTask, root: string = tasksDir()): void {
  const version = taskPromptVersion(task);
  const dir = taskPromptVersionsDir(task.id, root);
  const target = path.join(dir, `${version}.md`);
  const serialized = serializeTaskPromptVersion(version, task.prompt, task.prompt3d);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(target)) {
    const archived = parseTaskPromptVersionFile(fs.readFileSync(target, "utf8"));
    if (
      archived?.version !== version ||
      archived.prompt !== task.prompt.trim() ||
      (archived.prompt3d ?? "") !== (task.prompt3d?.trim() ?? "")
    ) {
      throw new Error(`archived ${task.id}@${version} does not match current prompt`);
    }
    return;
  }
  fs.writeFileSync(target, serialized, { encoding: "utf8", flag: "wx" });
}

/** Real runs recorded for a task, newest-first (cross-ref into runsData). */
export function runsForTask(taskId: string, runsRoot?: string): RunSummary[] {
  const runs = runsRoot ? listRuns(runsRoot) : listRuns();
  return runs.filter((r) => r.task === taskId);
}

/** A contestant and its runs for one task, newest-first within the group. */
export type ContestantRuns = { contestant: string; runs: RunSummary[] };

/**
 * Runs for a task grouped by canonical contestant slug. Runs are newest-first
 * within each group, and groups are ordered by their newest run (newest
 * contestant first). Because `RunSummary.contestant` is already normalized, old
 * and new slug variants of the same model collapse into a single group — so the
 * scene-centric compare offers one entry per contestant, not one per run.
 */
export function latestRunsByContestant(taskId: string, runsRoot?: string): ContestantRuns[] {
  const groups = new Map<string, RunSummary[]>();
  for (const run of runsForTask(taskId, runsRoot)) {
    const list = groups.get(run.contestant);
    if (list) list.push(run);
    else groups.set(run.contestant, [run]);
  }
  return Array.from(groups, ([contestant, runs]) => ({ contestant, runs }));
}

/* ---------- prompt blocks ---------- */

/** Resolve the `_blocks/` directory under the tasks root. */
export function blocksDir(root: string = tasksDir()): string {
  return path.join(root, BLOCKS_SUBDIR);
}

/** Serialize a block to its header + `---` + body form. */
export function serializeBlock(b: PromptBlock): string {
  return `id: ${b.id}\ntitle: ${b.title}\nversion: ${b.version}\nscope: ${b.scope}\ndefault_position: ${b.defaultPosition}\n---\n${b.body}\n`;
}

/** Parse a block file; null if no `---` separator or no `id`. */
export function parseBlockFile(raw: string): PromptBlock | null {
  const lines = raw.split(/\r?\n/);
  const sep = lines.findIndex((l) => l.trim() === "---");
  if (sep === -1) return null;

  const headers: Record<string, string> = {};
  for (const line of lines.slice(0, sep)) {
    const m = HEADER_RE.exec(line);
    if (m) headers[m[1]] = m[2].trim();
  }
  if (!headers.id) return null;

  return {
    id: headers.id,
    title: headers.title ?? headers.id,
    version: headers.version ?? "v1",
    scope: headers.scope === "all" ? "all" : "selected",
    defaultPosition: headers.default_position === "end" ? "end" : "start",
    body: lines.slice(sep + 1).join("\n").trim(),
  };
}

/** All blocks in `_blocks/`, sorted by id. Unparseable files skipped. */
export function listBlocks(root: string = tasksDir()): PromptBlock[] {
  let files: string[];
  try {
    files = fs.readdirSync(blocksDir(root)).filter((f) => f.endsWith(".md"));
  } catch {
    return [];
  }
  const blocks: PromptBlock[] = [];
  for (const file of files) {
    try {
      const parsed = parseBlockFile(fs.readFileSync(path.join(blocksDir(root), file), "utf8"));
      if (parsed) blocks.push(parsed);
    } catch {
      // skip unreadable file
    }
  }
  blocks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return blocks;
}

/** A single block by id, or null if malformed / absent / unparseable. */
export function getBlock(id: string, root: string = tasksDir()): PromptBlock | null {
  if (!ID_RE.test(id)) return null;
  try {
    return parseBlockFile(fs.readFileSync(path.join(blocksDir(root), `${id}.md`), "utf8"));
  } catch {
    return null;
  }
}

/* ---------- shared system prompt ---------- */

export function systemPromptPath(root: string = tasksDir()): string {
  return path.join(root, SYSTEM_SUBDIR, SYSTEM_FILENAME);
}

export function categorySystemPromptsDir(root: string = tasksDir()): string {
  return path.join(root, SYSTEM_SUBDIR, CATEGORY_SYSTEM_SUBDIR);
}

export function categorySystemPromptPath(category: string, root: string = tasksDir()): string {
  return path.join(categorySystemPromptsDir(root), `${category}.md`);
}

export function serializeSystemPrompt(prompt: SystemPrompt): string {
  return `id: ${prompt.id}\ntitle: ${prompt.title}\nversion: ${prompt.version}\n---\n${prompt.body}\n`;
}

export function parseSystemPromptFile(raw: string): SystemPrompt | null {
  const lines = raw.split(/\r?\n/);
  const sep = lines.findIndex((line) => line.trim() === "---");
  if (sep === -1) return null;
  const headers: Record<string, string> = {};
  for (const line of lines.slice(0, sep)) {
    const match = HEADER_RE.exec(line);
    if (match) headers[match[1]] = match[2].trim();
  }
  if (!headers.id || !headers.version) return null;
  return {
    id: headers.id,
    title: headers.title ?? headers.id,
    version: headers.version,
    body: lines.slice(sep + 1).join("\n").trim(),
  };
}

export function getSystemPrompt(root: string = tasksDir()): SystemPrompt | null {
  try {
    return parseSystemPromptFile(fs.readFileSync(systemPromptPath(root), "utf8"));
  } catch {
    return null;
  }
}

export function getCategorySystemPrompt(
  category: string,
  root: string = tasksDir(),
): SystemPrompt | null {
  if (!TASK_ID_RE.test(category)) return null;
  try {
    return parseSystemPromptFile(fs.readFileSync(categorySystemPromptPath(category, root), "utf8"));
  } catch {
    return null;
  }
}

export function getCategorySystemPrompts(
  root: string = tasksDir(),
): Array<{ category: string; prompt: SystemPrompt }> {
  let files: string[];
  try {
    files = fs.readdirSync(categorySystemPromptsDir(root)).filter((file) => file.endsWith(".md"));
  } catch {
    return [];
  }
  const prompts: Array<{ category: string; prompt: SystemPrompt }> = [];
  for (const file of files.sort()) {
    const category = file.slice(0, -3);
    const prompt = getCategorySystemPrompt(category, root);
    if (prompt) prompts.push({ category, prompt });
  }
  return prompts;
}
