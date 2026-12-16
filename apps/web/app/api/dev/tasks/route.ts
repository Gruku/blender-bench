import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { parseTaskStatus } from "@/lib/promptCompose";
import { devWriteBlocked } from "@/lib/devGuard";
import { normalizeBreaking } from "@/lib/promptCompat";
import { planAnimateSave } from "@/lib/variantSave";
import {
  archiveTaskPromptVersion,
  promptContentChanged,
  getTask,
  loadVariantTemplate,
  nextPromptVersion,
  serializeTask,
  taskPromptBreaking,
  taskPromptVersion,
  tasksDir,
  TASK_ID_RE,
  type BenchTask,
  type TaskBlockRef,
} from "@/lib/tasksData";

export const dynamic = "force-dynamic";

// Must stay in sync with the harness capture modes (harness/blenderbench/capture.py).
const CAPTURES = ["stills", "video", "geonodes"];
const SUITES = ["creative", "pipeline"];
// Group fields — keep in step with tasks/_plan.yaml.
const BRIEFS = ["oneliner", "spec", "open"];
const SKILLS = ["references", "animation", "nodes", "hygiene"];

/** Sanitize an incoming `blocks` array into valid TaskBlockRefs (bad entries dropped). */
function parseBlocks(raw: unknown): TaskBlockRef[] {
  if (!Array.isArray(raw)) return [];
  const refs: TaskBlockRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const id = (item as Record<string, unknown>).id;
    const pos = (item as Record<string, unknown>).position;
    if (typeof id !== "string" || !TASK_ID_RE.test(id)) continue;
    refs.push(pos === "start" || pos === "end" ? { id, position: pos } : { id });
  }
  return refs;
}

function bad(msg: string) {
  return NextResponse.json({ error: msg }, { status: 400 });
}

/** Dev-only: write a task `.md`. Gated by BENCH_DEV; never deletes files. */
export async function POST(req: Request) {
  if (process.env.BENCH_DEV !== "1") {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const csrf = devWriteBlocked(req);
  if (csrf) return csrf;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return bad("invalid json");
  }

  const id = body.id;
  if (typeof id !== "string" || !TASK_ID_RE.test(id)) return bad("invalid id");

  const difficulty = Number(body.difficulty);
  if (!Number.isInteger(difficulty) || difficulty < 1 || difficulty > 5) return bad("difficulty must be 1–5");

  const capture = typeof body.capture === "string" ? body.capture : "stills";
  if (!CAPTURES.includes(capture)) return bad("bad capture");

  // Editing an existing task must not strip headers the editor doesn't model
  // (rigidity, prompt_version, animation, geonodes, …) — carry them over.
  const existing = getTask(id);
  if (
    existing
    && typeof body.base_prompt_version === "string"
    && body.base_prompt_version !== taskPromptVersion(existing)
  ) {
    return NextResponse.json(
      { error: `task changed since it was opened; latest is ${taskPromptVersion(existing)}` },
      { status: 409 },
    );
  }
  const task: BenchTask = {
    id,
    title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : id,
    category: typeof body.category === "string" ? body.category : "",
    difficulty,
    capture,
    prompt: typeof body.prompt === "string" ? body.prompt.trim() : "",
  };
  const suite = typeof body.suite === "string" && body.suite.trim() ? body.suite.trim() : existing?.suite;
  if (suite && !SUITES.includes(suite)) return bad("suite must be creative or pipeline");
  if (suite) task.suite = suite;
  const status = parseTaskStatus(body.status) ?? existing?.status;
  if (status && status !== "active") task.status = status;
  // Creative tasks group by brief, production tasks by skill; the other field is dropped.
  const brief = typeof body.brief === "string" ? body.brief.trim() : "";
  const skill = typeof body.skill === "string" ? body.skill.trim() : "";
  if (brief && !BRIEFS.includes(brief)) return bad("bad brief");
  if (skill && !SKILLS.includes(skill)) return bad("bad skill");
  if (suite === "pipeline") {
    if (skill) task.skill = skill;
  } else if (brief) {
    task.brief = brief;
  }
  // default_view: "2d"/"3d" sets it, "" clears it (auto), omitted keeps what the file has. An
  // unrecognised value already in the file is kept only when the editor echoes it back unchanged.
  const keptBadView = existing?.extraHeaders?.default_view;
  let keepBadView = false;
  if (body.default_view === "2d" || body.default_view === "3d") task.declaredView = body.default_view;
  else if (body.default_view === undefined) {
    if (existing?.declaredView) task.declaredView = existing.declaredView;
    else keepBadView = !!keptBadView;
  } else if (body.default_view !== "") {
    if (typeof body.default_view === "string" && body.default_view === keptBadView) keepBadView = true;
    else return bad("default_view must be 2d, 3d or empty");
  }
  // deliverable: "scene"/"glb" sets it, "" clears it (scene), omitted keeps what the file has; same bad-value rule.
  const keptBadDeliverable = existing?.extraHeaders?.deliverable;
  let keepBadDeliverable = false;
  if (body.deliverable === "scene" || body.deliverable === "glb") task.declaredDeliverable = body.deliverable;
  else if (body.deliverable === undefined) {
    if (existing?.declaredDeliverable) task.declaredDeliverable = existing.declaredDeliverable;
    else keepBadDeliverable = !!keptBadDeliverable;
  } else if (body.deliverable !== "") {
    if (typeof body.deliverable === "string" && body.deliverable === keptBadDeliverable) keepBadDeliverable = true;
    else return bad("deliverable must be scene, glb or empty");
  }
  if (existing?.budget) task.budget = existing.budget;
  if (existing?.assets) task.assets = existing.assets;
  // Uploaded inputs are managed by /api/dev/tasks/assets; a metadata save must keep them.
  if (existing?.references) task.references = existing.references;
  if (existing?.startBlend) task.startBlend = existing.startBlend;
  // The editor doesn't model the 3d-mode prompt; carry it over verbatim so an
  // edit to the base prompt never strips a task's authored 3d variant.
  if (existing?.prompt3d) task.prompt3d = existing.prompt3d;
  const blocks = parseBlocks(body.blocks);
  if (blocks.length) task.blocks = blocks;

  // A new prompt version is minted only when the composed brief changes (body, 3d
  // body or blocks). A metadata-only save (status, brief, title…) keeps the version,
  // otherwise every past run would read as stale against an identical prompt.
  const bump = !existing || promptContentChanged(existing, task);
  const promptVersion = existing ? (bump ? nextPromptVersion(taskPromptVersion(existing)) : taskPromptVersion(existing)) : "v1";
  // A bump must be judged by the operator: BREAKING (runs before/after are not comparable)
  // or COMPATIBLE. No default — a missing or invalid choice is rejected before anything is written.
  const change = body.prompt_change;
  if (existing && bump && change !== "breaking" && change !== "compatible") {
    return NextResponse.json(
      { error: "this edit creates a new prompt version: choose BREAKING or COMPATIBLE", needs_prompt_change: true },
      { status: 400 },
    );
  }
  task.extraHeaders = { ...(existing?.extraHeaders ?? {}), prompt_version: promptVersion };
  if (existing && bump) {
    // Either choice makes the task explicitly judged: COMPATIBLE writes `[]` when the key was missing,
    // BREAKING appends the new version.
    const list = normalizeBreaking(
      change === "breaking" ? [...taskPromptBreaking(existing), promptVersion] : taskPromptBreaking(existing),
    );
    task.extraHeaders.prompt_breaking = `[${list.join(", ")}]`;
  }
  if (!keepBadView) delete task.extraHeaders.default_view;
  if (!keepBadDeliverable) delete task.extraHeaders.deliverable;
  // The animated version's inputs (hint, frames, opt-out) live on this task; a change to its composed brief mints its next version.
  const animate = planAnimateSave(existing ?? undefined, task, body, loadVariantTemplate());
  if ("error" in animate) {
    return NextResponse.json({ error: animate.error, ...(animate.needsVariantChange ? { needs_variant_change: true } : {}) }, { status: 400 });
  }
  task.extraHeaders = animate.headers;

  try {
    if (existing && bump) archiveTaskPromptVersion(existing);
    if (animate.archive) archiveTaskPromptVersion(animate.archive);
    fs.writeFileSync(path.join(tasksDir(), `${id}.md`), serializeTask(task), "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : "could not write task";
    return NextResponse.json({ error: message }, { status: 500 });
  }

  return NextResponse.json({ ok: true, id, prompt_version: promptVersion, ...(animate.bumped ? { animate_prompt_version: animate.bumped } : {}) });
}
