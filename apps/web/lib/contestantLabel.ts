/**
 * Contestant identity + display labels. Pure (no server-only) so it runs on both
 * the server data path and in client components.
 *
 * Canonical slug form: `<harness>/<model>[/think-<level>]`, with the `raw`
 * harness OMITTED. Examples:
 *   sonnet-5                         (raw harness)
 *   sonnet-5/think-high              (raw harness + reasoning budget)
 *   opencode/gpt-5.6-terra           (non-raw harness)
 *   opencode/gpt-5.6-terra/think-high
 *
 * Legacy forms this module normalizes to the canonical shape:
 *   <model>/<harness>[/think-<level>]  — e.g. sonnet-5/raw, sonnet-5/raw/think-low
 *   <harness>/<model>[/think-<level>]  — already-new, idempotent
 */

/** Harnesses the bench knows; `raw` (direct API) is dropped from the slug. */
export const KNOWN_HARNESSES = new Set(["raw", "opencode", "claude-code", "manual-e2e"]);

/** Legacy adapter markers that no longer participate in contestant identity. */
const STRIPPED_HARNESSES = new Set(["raw", "oneshot"]);

/**
 * OpenRouter provider namespaces that occasionally leak into a run's slug as a
 * leading `<provider>/…` segment. Stripped during normalization — no harness is
 * ever named after a provider. Mirrors the prefixes `slugToContestant` peels.
 */
const PROVIDER_NAMESPACES = new Set(["anthropic", "openai"]);

/**
 * Anthropic model families whose OpenRouter id carries a redundant `claude-`
 * vendor prefix (`claude-sonnet-5`) that `contestants.yaml` drops (`sonnet-5`).
 * Only these recognized families are collapsed, so a classic run-dir id and a
 * yaml/metrics slug for the SAME model resolve to one leaderboard identity.
 */
const CLAUDE_FAMILIES = ["sonnet", "opus", "haiku"];

/**
 * Canonical model slug: strip Anthropic's redundant `claude-` prefix when the
 * remainder is a recognized family, matching `contestants.yaml` naming. An
 * unrecognized family (e.g. `claude-fable-5`) keeps the prefix — both so its
 * lab still resolves via `claude-` and so its display name stays meaningful.
 */
function canonicalModel(model: string): string {
  if (model.startsWith("claude-")) {
    const rest = model.slice("claude-".length);
    if (CLAUDE_FAMILIES.some((f) => rest === f || rest.startsWith(f + "-"))) return rest;
  }
  return model;
}

/**
 * Normalize any slug (old `<model>/<harness>` or new `<harness>/<model>`) to the
 * canonical `<harness>/<model>[/think-<level>]` with `raw` omitted. Idempotent.
 *
 * Disambiguation for a two-part slug: whichever part is a known harness is the
 * harness (a legacy `sonnet-5/raw` has it second; a new `opencode/gpt` has it
 * first). When neither part is recognized we assume the NEW order (first =
 * harness) — the only choice that keeps the function idempotent.
 *
 * Two malformed shapes seen in real run artifacts are repaired first: a run-id
 * `__` separator glued between model and harness (`claude-fable-5__manual-e2e`),
 * and a leading OpenRouter provider namespace (`anthropic/claude-fable-5`). The
 * model is then canonicalized (`claude-sonnet-5` → `sonnet-5`) so classic run-dir
 * ids and yaml/metrics slugs for the same model share one identity.
 */
export function normalizeSlug(slug: string): string {
  // Repair a leaked `__` run-id separator: treat it as the model/harness join.
  let repaired = slug;
  const lastUnderscore = repaired.lastIndexOf("__");
  if (lastUnderscore !== -1) {
    repaired = repaired.slice(0, lastUnderscore) + "/" + repaired.slice(lastUnderscore + 2);
  }

  const parts = repaired.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) return slug;

  let thinking: string | null = null;
  if (parts[parts.length - 1].startsWith("think-")) thinking = parts.pop()!;
  if (parts.length === 0) return slug; // degenerate `think-x` — leave untouched

  // Drop a leading provider namespace so it isn't mistaken for the harness.
  if (parts.length >= 2 && PROVIDER_NAMESPACES.has(parts[0])) parts.shift();

  let harness: string;
  let model: string;
  if (parts.length === 1) {
    harness = "raw";
    model = parts[0];
  } else {
    const [a, b] = parts;
    if (KNOWN_HARNESSES.has(b) && !KNOWN_HARNESSES.has(a)) {
      model = a; // legacy `<model>/<harness>`
      harness = b;
    } else if (KNOWN_HARNESSES.has(a)) {
      harness = a; // canonical `<harness>/<model>`
      model = b;
    } else if (b === "oneshot") {
      model = a; // legacy `<model>/oneshot`
      harness = b;
    } else if (a === "oneshot") {
      harness = a; // legacy `oneshot/<model>`
      model = b;
    } else {
      harness = a; // new `<harness>/<model>` (also the idempotent default)
      model = b;
    }
  }

  const out: string[] = [];
  if (!STRIPPED_HARNESSES.has(harness)) out.push(harness);
  out.push(canonicalModel(model));
  if (thinking) out.push(thinking);
  return out.join("/");
}

export type ParsedContestant = {
  harness: string; // "raw" when the model runs on the direct API
  model: string;
  thinking: string | null; // reasoning level (e.g. "high"), or null
};

/** Parse any slug into structured parts, normalizing first. */
export function parseContestant(slug: string): ParsedContestant {
  const canon = normalizeSlug(slug);
  const parts = canon.split("/").filter((p) => p.length > 0);
  let thinking: string | null = null;
  if (parts.length && parts[parts.length - 1].startsWith("think-")) {
    thinking = parts.pop()!.slice("think-".length);
  }
  if (parts.length >= 2) {
    return { harness: parts[0], model: parts[1], thinking };
  }
  return { harness: "raw", model: parts[0] ?? canon, thinking };
}

/**
 * AI lab, derived from the model slug's family. The web only has the contestant
 * slug (e.g. `sonnet-5`), not the OpenRouter model id (`anthropic/claude-sonnet-5`),
 * so Anthropic is matched by its model names (sonnet/opus/haiku) as well as the
 * `claude-` prefix seen in legacy classic run-dir ids. Longer prefixes first so a
 * more specific family wins.
 */
const LAB_BY_FAMILY: { prefix: string; lab: string }[] = [
  { prefix: "claude", lab: "Anthropic" },
  { prefix: "sonnet", lab: "Anthropic" },
  { prefix: "opus", lab: "Anthropic" },
  { prefix: "haiku", lab: "Anthropic" },
  { prefix: "gpt", lab: "OpenAI" },
  { prefix: "o1", lab: "OpenAI" },
  { prefix: "o3", lab: "OpenAI" },
  { prefix: "glm", lab: "Z.AI" },
  { prefix: "gemini", lab: "Google" },
  { prefix: "gemma", lab: "Google" },
  { prefix: "grok", lab: "xAI" },
  { prefix: "llama", lab: "Meta" },
  { prefix: "mistral", lab: "Mistral" },
  { prefix: "deepseek", lab: "DeepSeek" },
  { prefix: "qwen", lab: "Qwen" },
  { prefix: "kimi", lab: "Moonshot AI" },
];

/** Lab display name for a model slug, or null when the family is unknown. */
export function labForModel(model: string): string | null {
  const lower = model.toLowerCase();
  for (const { prefix, lab } of LAB_BY_FAMILY) {
    if (lower === prefix || lower.startsWith(prefix)) return lab;
  }
  return null;
}

/** High-contrast provider colors shared by leaderboard data visualizations. */
const LAB_COLORS: Record<string, string> = {
  Anthropic: "#d97757",
  OpenAI: "#10a37f",
  "Z.AI": "#22b8b5",
  Google: "#4285f4",
  xAI: "#e6e6e6",
  Meta: "#7c8cff",
  Mistral: "#f7a41d",
  DeepSeek: "#4d6bfe",
  Qwen: "#a56eff",
  "Moonshot AI": "#e36ba6",
};

export const UNKNOWN_PROVIDER_COLOR = "#9a9a9a";

/** Provider/lab for a complete contestant slug, independent of its harness. */
export function providerForContestant(slug: string): string | null {
  return labForModel(parseContestant(slug).model);
}

/** Stable visualization color for a provider, with a neutral unknown fallback. */
export function providerColor(provider: string | null): string {
  return provider ? LAB_COLORS[provider] ?? UNKNOWN_PROVIDER_COLOR : UNKNOWN_PROVIDER_COLOR;
}

const HARNESS_LABELS: Record<string, string> = {
  opencode: "OpenCode",
  "claude-code": "Claude Code",
};

/** Known initialisms that display fully uppercased (in model and harness names). */
const INITIALISMS = new Set(["gpt", "glm", "llm", "e2e"]);

function titleCaseWord(w: string): string {
  return w.charAt(0).toUpperCase() + w.slice(1);
}

/** Prettify a model slug: `gpt-5.6-terra` → "GPT 5.6 Terra", `glm-5.2` → "GLM 5.2". */
export function prettyModel(model: string): string {
  return model
    .split("-")
    .map((tok) => {
      if (tok.length === 0) return tok;
      if (INITIALISMS.has(tok.toLowerCase())) return tok.toUpperCase();
      if (/^\d+(\.\d+)*$/.test(tok)) return tok; // dotted version number, keep as-is
      return titleCaseWord(tok);
    })
    .join(" ");
}

/**
 * Prettify a harness slug for display; unknown harnesses are title-cased, with
 * known initialisms fully uppercased (`manual-e2e` → "Manual E2E").
 */
export function prettyHarness(harness: string): string {
  if (harness in HARNESS_LABELS) return HARNESS_LABELS[harness];
  return harness
    .split("-")
    .map((tok) => (INITIALISMS.has(tok.toLowerCase()) ? tok.toUpperCase() : titleCaseWord(tok)))
    .join(" ");
}

/**
 * Ordered display segments for a contestant: `[Harness?, Lab?, Model, thinking:x?]`.
 * The harness segment is dropped for `raw`; the lab segment is dropped when the
 * model family is unknown.
 */
export function contestantSegments(slug: string): string[] {
  const { harness, model, thinking } = parseContestant(slug);
  const segs: string[] = [];
  if (harness !== "raw") segs.push(prettyHarness(harness));
  const lab = labForModel(model);
  if (lab) segs.push(lab);
  segs.push(prettyModel(model));
  if (thinking) segs.push(`thinking:${thinking}`);
  return segs;
}

/** Single-string contestant label, segments joined with " / ". */
export function contestantLabel(slug: string): string {
  return contestantSegments(slug).join(" / ");
}
