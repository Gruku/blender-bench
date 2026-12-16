// User intent: saving an animated variant's inputs (hint, frames, opt-out, shared template) the same way a task prompt is saved: a
// real change to a variant's composed brief mints its next version, the previous composed brief is archived under
// tasks/_versions/<base>~animate/, and the operator judges BREAKING or COMPATIBLE. Nothing is written for a save that changes no variant.
import fs from "node:fs";
import path from "node:path";
import { normalizeBreaking } from "./promptCompat";
import type { BenchTask } from "./promptCompose";
import {
  archiveTaskPromptVersion, listTasks, nextPromptVersion, parseFlowList, tasksDir,
} from "./tasksData";
import { TEMPLATES_DIRNAME, animateSettings, hasVariant, makeVariant, parseVariantTemplate, variantId, type VariantTemplate } from "./taskVariants";
import {
  animateHeaderUpdates, applyHeaderUpdates, asEnabled, replaceTemplateBody, setHeaderKeys, variantBriefAsEnabled, variantBriefChanged, type HeaderUpdates,
} from "./variantEdit";

export type VariantChange = "breaking" | "compatible";
export const parseChange = (value: unknown): VariantChange | null => (value === "breaking" || value === "compatible" ? value : null);

export const NEEDS_VARIANT_CHANGE = "this edit changes the animated version's brief: choose BREAKING or COMPATIBLE for it";

/** The header keys that mint the variant's next version: its number and the explicit breaking judgement. */
function bumpHeaders(base: Pick<BenchTask, "extraHeaders">, change: VariantChange): { version: string; updates: HeaderUpdates } {
  const s = animateSettings(base);
  const version = nextPromptVersion(s.version);
  const current = s.breaking === null ? [] : normalizeBreaking(parseFlowList(s.breaking));
  const list = normalizeBreaking(change === "breaking" ? [...current, version] : current);
  return { version, updates: { animate_prompt_version: version, animate_prompt_breaking: `[${list.join(", ")}]` } };
}

export type AnimateSave =
  | { error: string; needsVariantChange?: true }
  | { headers: Record<string, string>; archive?: BenchTask; bumped?: string };

/**
 * A base-task save: fold the editor's hint / frames / opt-out into the headers and, when that (or a title change) alters the
 * composed variant brief, mint the variant's next version. `prev` is the task as saved before; null for a new task.
 */
export function planAnimateSave(prev: BenchTask | undefined, next: BenchTask, body: Record<string, unknown>, template: VariantTemplate | null): AnimateSave {
  const parsed = animateHeaderUpdates({ hint: body.animate_hint, frames: body.animate_frames, enabled: body.animate_enabled });
  if ("error" in parsed) return parsed;
  const headers = applyHeaderUpdates(next.extraHeaders, parsed.updates);
  if (!prev || !template) return { headers };
  const nextBase: BenchTask = { ...next, extraHeaders: headers };
  // Measured as if enabled: an opted-out task's wording still moves, and re-enabling must not revive old wording under an old version.
  if (!variantBriefChanged(variantBriefAsEnabled(prev, template), variantBriefAsEnabled(nextBase, template))) return { headers };
  const change = parseChange(body.variant_change);
  if (!change) return { error: NEEDS_VARIANT_CHANGE, needsVariantChange: true };
  const { version, updates } = bumpHeaders(prev, change);
  return { headers: applyHeaderUpdates(headers, updates), archive: makeVariant(asEnabled(prev), template), bumped: version };
}

export type TemplateSave =
  | { error: string; needsVariantChange?: true }
  | { changed: { id: string; from: string; to: string }[]; write: () => void };

/**
 * Replace several existing files as one set: every new content is written to a temp file first (a failure there touches
 * nothing), then the temp files are renamed over the originals; if a rename fails the ones already replaced are put back.
 */
export function commitFiles(files: { file: string; content: string }[]): void {
  const staged: { file: string; tmp: string; original: string }[] = [];
  const cleanup = () => { for (const item of files) fs.rmSync(`${item.file}.${process.pid}.tmp`, { force: true }); };
  try {
    for (const item of files) {
      const original = fs.readFileSync(item.file, "utf8");
      const tmp = `${item.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, item.content, "utf8");
      staged.push({ file: item.file, tmp, original });
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  const done: typeof staged = [];
  try {
    for (const item of staged) {
      fs.renameSync(item.tmp, item.file);
      done.push(item);
    }
  } catch (error) {
    for (const item of done.reverse()) {
      try { fs.writeFileSync(item.file, item.original, "utf8"); } catch { /* best effort: the original text is in the error report below */ }
    }
    cleanup();
    throw new Error(`could not write every file, the earlier ones were put back: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Save the shared animate template body. Each variant whose composed brief really changes gets its next version (its
 * previous brief archived, its base task's animate_prompt_* keys rewritten in place); a save that changes no variant writes
 * nothing, so a whitespace-only edit never makes every old run look outdated.
 */
export function planTemplateSave(bodyInput: unknown, changeInput: unknown, root: string = tasksDir()): TemplateSave {
  const body = typeof bodyInput === "string" ? bodyInput.trim() : "";
  if (!body) return { error: "the template body cannot be empty" };
  const file = path.join(root, TEMPLATES_DIRNAME, "animate.md");
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); } catch { return { error: "tasks/_variants/animate.md is missing" }; }
  const prevTemplate = parseVariantTemplate(raw);
  const draftRaw = replaceTemplateBody(raw, body);
  const draft = parseVariantTemplate(draftRaw);
  // Opted-out bases are included: their wording is versioned too, so re-enabling one never revives old wording under an old version.
  const bases = listTasks(root).filter((task) => hasVariant(asEnabled(task)));
  const changed = bases.filter((base) => variantBriefChanged(variantBriefAsEnabled(base, prevTemplate), variantBriefAsEnabled(base, draft)));
  if (!changed.length) return { changed: [], write: () => { if (draftRaw !== raw) fs.writeFileSync(file, draftRaw, "utf8"); } };
  const change = parseChange(changeInput);
  if (!change) return { error: NEEDS_VARIANT_CHANGE, needsVariantChange: true };
  const templateVersion = nextPromptVersion(prevTemplate.version);
  const plans = changed.map((base) => ({ base, bump: bumpHeaders(base, change), archive: makeVariant(asEnabled(base), prevTemplate) }));
  return {
    changed: plans.map((p) => ({ id: variantId(p.base.id), from: animateSettings(p.base).version, to: p.bump.version })),
    write: () => {
      // Archives first (immutable and idempotent, so a retry or a rollback leaves nothing wrong behind); then every task file and
      // the template go in as one all-or-nothing set.
      for (const plan of plans) archiveTaskPromptVersion(plan.archive, root);
      commitFiles([
        ...plans.map((plan) => {
          const taskFile = path.join(root, `${plan.base.id}.md`);
          return { file: taskFile, content: setHeaderKeys(fs.readFileSync(taskFile, "utf8"), plan.bump.updates) };
        }),
        { file, content: setHeaderKeys(draftRaw, { template_version: templateVersion }) },
      ]);
    },
  };
}

