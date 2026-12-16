/**
 * User intent: when two runs in a comparison answered DIFFERENT versions of a
 * task's prompt (e.g. goldfish v1 vs the crowned-in-an-aquarium v2), say so and
 * show what changed, so the comparison is never silently apples-to-oranges.
 *
 * Pure (no fs, no server-only) so the blind /vote payload builder, the /sandbox
 * server page and the client notice component share one resolution + diff.
 * Prompt bodies come from tasksData.listTaskPromptVersions (tasks/_versions).
 */
import type { RunMode } from "./modes";
import { epochOf, versionNumber } from "./promptCompat";

/** Structural subset of tasksData.TaskPromptVersion (that module is server-only). */
export type PromptBody = { version: string; prompt: string; prompt3d?: string };

export type PromptSideInput = {
  label: string;
  /** Raw `prompt_version` from the run's metrics.json; null when it predates the field. */
  recorded: string | null;
  mode: RunMode;
};

/** One compared run: its label and the prompt it answered (null = could not be established). */
export type PromptSide = { label: string; version: string | null; text: string | null };

/**
 * Non-blind pages only (/sandbox): per-run attribution is safe there. `judgement` is our
 * ruling on the difference (lib/promptCompat): "breaking" when the known sides sit in
 * different compatibility epochs, else "compatible".
 */
export type PromptVersionNotice = { sides: PromptSide[]; judgement: "breaking" | "compatible" };

export type DiffSegment = { kind: "same" | "add" | "del"; text: string };

/** Beyond this many LCS cells the diff falls back to whole-block replace. */
const MAX_DIFF_CELLS = 1_000_000;

/** Word tokens, each carrying its trailing whitespace so paragraph breaks survive. */
function tokenize(text: string): string[] {
  return text.match(/\S+\s*|\s+/g) ?? [];
}

function pushSegment(out: DiffSegment[], kind: DiffSegment["kind"], text: string) {
  const last = out[out.length - 1];
  if (last && last.kind === kind) last.text += text;
  else out.push({ kind, text });
}

/** Word-level diff (LCS) from `from` to `to`; whitespace differences are ignored. */
export function wordDiff(from: string, to: string): DiffSegment[] {
  const a = tokenize(from);
  const b = tokenize(to);
  const out: DiffSegment[] = [];
  if (a.length * b.length > MAX_DIFF_CELLS) {
    if (from.trim() === to.trim()) return from ? [{ kind: "same", text: to }] : [];
    if (from) out.push({ kind: "del", text: from });
    if (to) out.push({ kind: "add", text: to });
    return out;
  }
  const keyA = a.map((t) => t.trim());
  const keyB = b.map((t) => t.trim());
  // lcs[i * w + j] = LCS length of a[i..] and b[j..]
  const w = b.length + 1;
  const lcs = new Int32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] =
        keyA[i] === keyB[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (keyA[i] === keyB[j]) {
      pushSegment(out, "same", b[j]);
      i++;
      j++;
    } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) {
      pushSegment(out, "del", a[i++]);
    } else {
      pushSegment(out, "add", b[j++]);
    }
  }
  while (i < a.length) pushSegment(out, "del", a[i++]);
  while (j < b.length) pushSegment(out, "add", b[j++]);
  return out;
}

/** The body shown for one mode: the 3d variant when the version has one, else the base prompt. */
export function promptTextFor(body: PromptBody | undefined, mode: RunMode): string | null {
  if (!body) return null;
  return mode === "3d" && body.prompt3d ? body.prompt3d : body.prompt;
}

/**
 * Bodies in a diff are of ONE mode so a mode difference never masquerades as a prompt
 * edit (and never leaks per side): the 3d variant only when every side is 3d, as
 * promptForPair does for the shown brief; otherwise the base prompt.
 */
export function sharedPromptMode(modes: RunMode[]): RunMode {
  return modes.length > 0 && modes.every((m) => m === "3d") ? "3d" : "full";
}

/**
 * Attributing notice for non-blind pages (/sandbox). Resolve each side's recorded prompt version and body. Returns null when there
 * is nothing to flag: all sides ran one version, or some side's version is
 * unknown but the task only ever had one version (so no mismatch can exist).
 * A missing recorded version is never guessed; it surfaces as `version: null`.
 */
export function buildPromptVersionNotice(
  inputs: PromptSideInput[],
  versions: PromptBody[],
  breaking: readonly string[] = [],
): PromptVersionNotice | null {
  const byVersion = new Map(versions.map((v) => [v.version, v]));
  const mode = sharedPromptMode(inputs.map((i) => i.mode));
  const sides: PromptSide[] = inputs.map((input) => ({
    label: input.label,
    version: input.recorded,
    text: input.recorded ? promptTextFor(byVersion.get(input.recorded), mode) : null,
  }));
  const known = new Set(sides.filter((s) => s.version !== null).map((s) => s.version));
  const anyUnknown = sides.some((s) => s.version === null);
  const epochs = new Set([...known].map((v) => epochOf(breaking, v)));
  const judgement = epochs.size > 1 ? "breaking" : "compatible";
  if (known.size > 1) return { sides, judgement };
  if (anyUnknown && versions.length > 1) return { sides, judgement };
  return null;
}

export type PromptChange = {
  from: { version: string; text: string | null };
  to: { version: string; text: string | null };
  /** null when either body is unavailable, so the difference cannot be shown. */
  diff: DiffSegment[] | null;
};

/** Distinct known versions, oldest first, diffed consecutively (v1→v2, v2→v3). */
export function promptChanges(notice: PromptVersionNotice): PromptChange[] {
  const seen = new Map<string, string | null>();
  for (const side of notice.sides) {
    if (side.version === null) continue;
    // Prefer a resolved body when sides of the same version differ only by mode.
    if (!seen.has(side.version) || (seen.get(side.version) === null && side.text !== null)) {
      seen.set(side.version, side.text);
    }
  }
  const ordered = [...seen.entries()].sort((x, y) => (versionNumber(x[0]) ?? 0) - (versionNumber(y[0]) ?? 0));
  const changes: PromptChange[] = [];
  for (let i = 0; i + 1 < ordered.length; i++) {
    const [fromVersion, fromText] = ordered[i];
    const [toVersion, toText] = ordered[i + 1];
    changes.push({
      from: { version: fromVersion, text: fromText },
      to: { version: toVersion, text: toText },
      diff: fromText !== null && toText !== null ? wordDiff(fromText, toText) : null,
    });
  }
  return changes;
}

