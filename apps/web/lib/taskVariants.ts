// User intent: an animated variant "<base>~animate" is a task id like any other on the web side. This is the one place that
// parses the id, decides which tasks have a variant and composes the variant from the base task plus the shared template,
// mirroring harness/blenderbench/task_variants.py (a parity test keeps the two in step). Pure and client-safe.
import YAML from "yaml";
import type { BenchTask } from "./promptCompose";

export const VARIANT_SEP = "~";
export const VARIANT_KINDS = ["animate"] as const;
export type VariantKind = (typeof VARIANT_KINDS)[number];

/** Same shape as tasksData TASK_ID_RE; `~` cannot occur in a task file id, so a variant id is unambiguous. */
const BASE_ID_SRC = "[a-z0-9][a-z0-9-]{1,40}";
const BASE_ID_RE = new RegExp(`^${BASE_ID_SRC}$`);
const VARIANT_ID_RE = new RegExp(`^(${BASE_ID_SRC})~([a-z]+)$`);
const TITLE_SUFFIX: Record<VariantKind, string> = { animate: " · animated" };
export const TEMPLATES_DIRNAME = "_variants";

/** Base id and kind of a well-formed variant id, else null (also for an unknown kind or a nested variant). */
export function parseVariantId(id: string | null | undefined): { base: string; kind: VariantKind } | null {
  const match = VARIANT_ID_RE.exec(id ?? "");
  if (!match || !(VARIANT_KINDS as readonly string[]).includes(match[2])) return null;
  return { base: match[1], kind: match[2] as VariantKind };
}

export function variantId(base: string, kind: VariantKind = "animate"): string {
  if (!(VARIANT_KINDS as readonly string[]).includes(kind)) throw new Error(`unknown variant kind "${kind}"`);
  if (!BASE_ID_RE.test(base)) throw new Error(`"${base}" is not a base task id`);
  return `${base}${VARIANT_SEP}${kind}`;
}

export const isVariantId = (id: string | null | undefined): boolean => parseVariantId(id) !== null;

/** A plain task slug or a well-formed variant id: what an id parameter may be wherever a task id is accepted. */
export const isTaskOrVariantId = (id: string | null | undefined): boolean => BASE_ID_RE.test(id ?? "") || isVariantId(id);

/** The base id of a variant id, or the id itself for an authored task. */
export const baseTaskId = (id: string): string => parseVariantId(id)?.base ?? id;

export type VariantTemplate = {
  kind: VariantKind;
  version: string;
  category: string;
  skill?: string;
  capture: string;
  modes: string[];
  frames: number;
  fps: number;
  budgetToolCalls: number;
  body: string;
};

/** Parse tasks/_variants/<kind>.md (YAML frontmatter, a line that is exactly `---`, then the brief with {slots}). */
export function parseVariantTemplate(raw: string, kind: VariantKind = "animate"): VariantTemplate {
  const at = raw.replace(/\r\n/g, "\n").indexOf("\n---\n");
  if (at === -1) throw new Error("variant template: missing '---' frontmatter separator");
  const text = raw.replace(/\r\n/g, "\n");
  const meta = (YAML.parse(text.slice(0, at)) ?? {}) as Record<string, unknown>;
  if ((meta.kind ?? kind) !== kind) throw new Error(`variant template: kind is ${String(meta.kind)}, expected ${kind}`);
  const animation = (meta.animation ?? {}) as Record<string, unknown>;
  const budget = (meta.budget ?? {}) as Record<string, unknown>;
  return {
    kind,
    version: String(meta.template_version || "v1"),
    category: String(meta.category ?? ""),
    ...(meta.skill ? { skill: String(meta.skill) } : {}),
    capture: String(meta.capture ?? "video"),
    modes: Array.isArray(meta.modes) && meta.modes.length ? meta.modes.map(String) : ["full"],
    frames: Number(animation.frames ?? 120),
    fps: Number(animation.fps ?? 24),
    budgetToolCalls: Number(budget.tool_calls ?? 200),
    body: text.slice(at + 5).trim(),
  };
}

/** YAML-ish scalar as the harness reads it: surrounding quotes and a trailing " # comment" dropped. */
function scalar(value: string | undefined): string {
  const v = (value ?? "").trim();
  const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(v);
  return quoted ? quoted[2] : v.replace(/\s+#.*$/, "").trim();
}

/** The base task's own animate_* settings (flat frontmatter keys the web parser passes through as extraHeaders). */
export function animateSettings(base: Pick<BenchTask, "extraHeaders">): {
  hint: string | null;
  frames: number | null;
  version: string;
  breaking: string | null;
  enabled: boolean;
} {
  const h = base.extraHeaders ?? {};
  const frames = Number(scalar(h.animate_frames));
  return {
    hint: scalar(h.animate_hint) || null,
    frames: Number.isFinite(frames) && frames > 0 ? Math.trunc(frames) : null,
    version: scalar(h.animate_prompt_version) || "v1",
    breaking: h.animate_prompt_breaking ?? null,
    // YAML reads `animate: false` (also no / off) as a boolean; anything else leaves the variant on.
    enabled: !/^(false|no|off)$/i.test(scalar(h.animate)),
  };
}

type VariantBase = Pick<BenchTask, "id" | "status" | "capture" | "extraHeaders" | "variant">;

/** Why `base` has no variant, or null when it has one. Same rules and wording as the harness's variant_unavailable_reason. */
export function variantUnavailableReason(base: VariantBase): string | null {
  if (base.id.includes(VARIANT_SEP) || base.variant) return `'${base.id}' is itself a variant; a variant of a variant is not offered`;
  const status = base.status ?? "active";
  if (status !== "active" && status !== "archived") return `task '${base.id}' is ${status}; it has no animate variant`;
  if (base.capture === "video" || "animation" in (base.extraHeaders ?? {})) return `task '${base.id}' is already animated`;
  if (!animateSettings(base).enabled) return `task '${base.id}' opts out of an animate variant (animate: false)`;
  return null;
}

export const hasVariant = (base: VariantBase): boolean => variantUnavailableReason(base) === null;

/** Fill {slot} placeholders; an empty slot on its own line leaves no extra blank lines behind. */
function fill(body: string, slots: Record<string, string>): string {
  return body.replace(/\{(base_title|hint_line|frames|fps)\}/g, (_m, name: string) => slots[name]).replace(/\n{3,}/g, "\n\n").trim();
}

/** The composed brief of `base`'s variant: the template body with the base's title, hint and frame count filled in. */
export function composeVariantPrompt(base: Pick<BenchTask, "title" | "extraHeaders">, template: VariantTemplate): string {
  const s = animateSettings(base);
  return fill(template.body, {
    base_title: base.title,
    hint_line: s.hint ? `${HINT_LINE_PREFIX}${s.hint}` : "",
    frames: String(s.frames ?? template.frames),
    fps: String(template.fps),
  });
}

/**
 * The generated variant of `base`: one chained, agentic, video task built from the template. `defaultView` is what
 * tasksData resolves for the template's capture and category (the harness does the same through its default-view table).
 */
export function makeVariant(base: BenchTask, template: VariantTemplate, defaultView?: "2d" | "3d"): BenchTask {
  const reason = variantUnavailableReason(base);
  if (reason) throw new Error(reason);
  const s = animateSettings(base);
  const frames = s.frames ?? template.frames;
  const extra: Record<string, string> = {
    depends_on: base.id,
    animation: `{frames: ${frames}, fps: ${template.fps}}`,
    prompt_version: s.version,
    modes: `[${template.modes.join(", ")}]`,
  };
  if (s.breaking !== null) extra.prompt_breaking = s.breaking;
  if (s.hint) extra.animate_hint = s.hint;
  return {
    id: variantId(base.id, template.kind),
    title: base.title + TITLE_SUFFIX[template.kind],
    category: template.category,
    ...(base.suite ? { suite: base.suite } : {}),
    ...(base.status && base.status !== "active" ? { status: base.status } : {}),
    difficulty: base.difficulty,
    capture: template.capture,
    budget: `{tool_calls: ${template.budgetToolCalls}}`,
    ...(template.skill ? { skill: template.skill } : {}),
    ...(defaultView ? { defaultView } : {}),
    extraHeaders: extra,
    prompt: composeVariantPrompt(base, template),
    variant: template.kind,
    baseTask: base.id,
    variantTemplateVersion: template.version,
  };
}

/** Ids sorted with each `<base>~animate` straight after its base (or, if the base is absent, at the base's place). */
export function nestVariants(ids: readonly string[]): string[] {
  const key = (id: string) => parseVariantId(id)?.base ?? id;
  const rank = (id: string) => (parseVariantId(id) ? 1 : 0);
  return [...ids].sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : rank(x) - rank(y) || (x < y ? -1 : x > y ? 1 : 0)));
}

/** What a task id reads as to a person: `arm~animate` -> "arm · animated"; any other id as is. */
export function taskIdLabel(id: string): string {
  const v = parseVariantId(id);
  return v ? `${v.base}${TITLE_SUFFIX[v.kind]}` : id;
}

/**
 * The title a person reads for a task id, from the task list's id -> title map: the listed title when the id is there,
 * else `<base title> · animated` for a variant id whose base is listed, else null (unknown id).
 */
export function taskTitleFor(id: string | null | undefined, titles: ReadonlyMap<string, string>): string | null {
  if (!id) return null;
  const own = titles.get(id);
  if (own) return own;
  const v = parseVariantId(id);
  const base = v ? titles.get(v.base) : undefined;
  return v && base ? base + TITLE_SUFFIX[v.kind] : null;
}

/** The composed brief's hint line, as composeVariantPrompt writes it (the task page highlights it). */
export const HINT_LINE_PREFIX = "What should move: ";

/** The brief split around its hint line, or null when it has none (a variant without a hint). */
export function splitHintLine(prompt: string, hint: string | null | undefined): { before: string; line: string; after: string } | null {
  if (!hint) return null;
  const line = HINT_LINE_PREFIX + hint;
  const at = prompt.indexOf(line);
  return at === -1 ? null : { before: prompt.slice(0, at).trimEnd(), line, after: prompt.slice(at + line.length).trimStart() };
}

/**
 * Tasks in the order given, each `<base>~animate` moved to sit straight after its base. A variant whose base is not in
 * the list keeps its own place. Rows that follow their base get `nested: true` so a list can indent them.
 */
export function nestVariantTasks<T extends { id: string }>(tasks: readonly T[]): { task: T; nested: boolean }[] {
  const ids = new Set(tasks.map((t) => t.id));
  const variantsOf = new Map<string, T[]>();
  for (const t of tasks) {
    const base = parseVariantId(t.id)?.base;
    if (base && ids.has(base)) variantsOf.set(base, [...(variantsOf.get(base) ?? []), t]);
  }
  const out: { task: T; nested: boolean }[] = [];
  for (const t of tasks) {
    const base = parseVariantId(t.id)?.base;
    if (base && ids.has(base)) continue; // placed after its base
    out.push({ task: t, nested: false });
    for (const v of variantsOf.get(t.id) ?? []) out.push({ task: v, nested: true });
  }
  return out;
}
