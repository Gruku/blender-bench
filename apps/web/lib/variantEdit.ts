// User intent: editing an animated variant from Task Studio without ever hand-writing its brief. These pure helpers (safe in the
// browser and on the server) normalise the hint and frame count the editor writes to the base task, say whether the composed
// variant brief really changed (so only a real change mints a new version), and edit frontmatter lines in place so a template
// edit can touch many task files without re-serialising them.
import { animateSettings, composeVariantPrompt, hasVariant, type VariantTemplate } from "./taskVariants";
import type { BenchTask } from "./promptCompose";

export const MAX_HINT_CHARS = 200;

/** The canonical next `vN` (the client-safe twin of tasksData.nextPromptVersion, which pulls in fs). */
export const nextVersionOf = (version: string): string => `v${(/^v([1-9]\d*)$/.exec(version)?.[1] ? Number(version.slice(1)) : 1) + 1}`;
export const MAX_FRAMES = 1200;

/** One line, no quote or backslash characters (the value is written as a double-quoted YAML scalar), trimmed to the cap. */
export function normalizeHint(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").replace(/"/g, "'").replace(/\\/g, "/").trim().slice(0, MAX_HINT_CHARS);
}

/** "" / null clears the override (the template's frame count applies); a whole number 1..MAX_FRAMES sets it. */
export function parseFramesInput(raw: unknown): { value: number | null } | { error: string } {
  if (raw === "" || raw === null || raw === undefined) return { value: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_FRAMES) return { error: `animate frames must be a whole number from 1 to ${MAX_FRAMES}, or empty` };
  return { value: n };
}

/** Header edits for the animate_* keys; null removes the key. Only keys the caller named are touched. */
export type HeaderUpdates = Record<string, string | null>;

export function animateHeaderUpdates(input: { hint?: unknown; frames?: unknown; enabled?: unknown }): { updates: HeaderUpdates } | { error: string } {
  const updates: HeaderUpdates = {};
  if (input.hint !== undefined) {
    const hint = normalizeHint(input.hint);
    updates.animate_hint = hint ? `"${hint}"` : null;
  }
  if (input.frames !== undefined) {
    const frames = parseFramesInput(input.frames);
    if ("error" in frames) return frames;
    updates.animate_frames = frames.value === null ? null : String(frames.value);
  }
  if (input.enabled !== undefined) updates.animate = input.enabled === false ? "false" : null;
  return { updates };
}

export function applyHeaderUpdates(headers: Record<string, string> | undefined, updates: HeaderUpdates): Record<string, string> {
  const next = { ...(headers ?? {}) };
  for (const [key, value] of Object.entries(updates)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/** The composed variant brief of `base` under `template`, or null when the base has no variant. */
export function variantBrief(base: Pick<BenchTask, "id" | "title" | "status" | "capture" | "extraHeaders" | "variant">, template: VariantTemplate): string | null {
  return hasVariant(base) ? composeVariantPrompt(base, template) : null;
}

/** The base as if it had not opted out: an opted-out task's wording still changes, and re-enabling must not revive stale wording under an old version. */
export function asEnabled<T extends Pick<BenchTask, "extraHeaders">>(base: T): T {
  const { animate: _optOut, ...rest } = base.extraHeaders ?? {};
  return { ...base, extraHeaders: rest };
}

/** The composed brief ignoring opt-out (null only when no variant could exist: already animated, nested, calibration...). */
export function variantBriefAsEnabled(base: Parameters<typeof variantBrief>[0], template: VariantTemplate): string | null {
  return variantBrief(asEnabled(base), template);
}

/** True when the variant exists on both sides and its brief differs beyond whitespace: the only case that mints a version. */
export function variantBriefChanged(prev: string | null, next: string | null): boolean {
  return prev !== null && next !== null && squash(prev) !== squash(next);
}

export { animateSettings };

/** What the editor needs to show and judge a base task's animated version (plain data, built by the page on the server). */
export type AnimateInfo = {
  /** Why this task cannot have an animated version at all (already animated, a variant...), or null. Opt-out is not a reason. */
  reason: string | null;
  template: VariantTemplate;
  base: Pick<BenchTask, "id" | "title" | "status" | "capture" | "extraHeaders">;
  /** The version the variant is at now. */
  version: string;
  /** The inputs as saved. */
  saved: AnimateDraft;
};

export type AnimateDraft = { enabled: boolean; hint: string; frames: string };

/** The composed brief for a draft edit of the title / hint / frames, or an error for a bad frame count; null brief when opted out. */
export function draftBrief(info: AnimateInfo, title: string, draft: AnimateDraft): { brief: string | null; asEnabled: string | null; error?: string } {
  const parsed = animateHeaderUpdates({ hint: draft.hint, frames: draft.frames, enabled: draft.enabled });
  if ("error" in parsed) return { brief: null, asEnabled: null, error: parsed.error };
  const base = { ...info.base, title, extraHeaders: applyHeaderUpdates(info.base.extraHeaders, parsed.updates) };
  return { brief: variantBrief(base, info.template), asEnabled: variantBriefAsEnabled(base, info.template) };
}

/** The brief as saved on disk (what the variant is now), ignoring opt-out: the wording its next version is measured against. */
export function savedBriefOf(info: AnimateInfo): string | null {
  return draftBrief(info, info.base.title, info.saved).asEnabled;
}

const EOL = /\r?\n/;

/** Frontmatter line range of a task or template file: [first header line, separator line), with or without an opening fence. */
function headerRange(lines: string[]): { start: number; sep: number } | null {
  const start = lines[0]?.trim() === "---" ? 1 : 0;
  const rel = lines.slice(start).findIndex((line) => line.trim() === "---");
  return rel === -1 ? null : { start, sep: rel + start };
}

/** Set or remove single-line `key: value` frontmatter entries in place; every other byte of the file is kept. */
export function setHeaderKeys(raw: string, updates: HeaderUpdates): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(EOL);
  const range = headerRange(lines);
  if (!range) throw new Error("no frontmatter separator");
  const out = lines.slice();
  let sep = range.sep;
  for (const [key, value] of Object.entries(updates)) {
    const at = out.slice(range.start, sep).findIndex((line) => new RegExp(`^${key}\\s*:`).test(line));
    if (at !== -1) {
      if (value === null) { out.splice(range.start + at, 1); sep -= 1; }
      else out[range.start + at] = `${key}: ${value}`;
    } else if (value !== null) {
      out.splice(sep, 0, `${key}: ${value}`);
      sep += 1;
    }
  }
  return out.join(eol);
}

/** The template file with its body replaced (frontmatter and separator kept exactly). */
export function replaceTemplateBody(raw: string, body: string): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(EOL);
  const range = headerRange(lines);
  if (!range) throw new Error("no frontmatter separator");
  return [...lines.slice(0, range.sep + 1), ...body.trim().split(EOL), ""].join(eol);
}
