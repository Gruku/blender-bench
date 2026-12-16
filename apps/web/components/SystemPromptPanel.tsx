import type { SystemPromptState } from "@/lib/runsData";

/**
 * The benchmark's control, disclosed. Every model on a task is given the same
 * composed system prompt; if a voter cannot read it, the central claim — same
 * task, same instructions, different models — is unverifiable. So this renders
 * the exact text that was sent, plus which prompt versions produced it.
 *
 * The chips come from metrics.json, NOT from the transcript, and therefore
 * render in all three states: a run whose transcript was withheld or never
 * recorded can still tell you which prompt version it ran.
 *
 * Presentational and free of server-only imports so it renders in both server
 * and client trees; the disclosure is a native <details>, so it needs no JS.
 */
export type SystemPromptProvenance = {
  systemPromptId: string | null;
  systemPromptVersion: string | null;
  harnessPromptVersion: string | null;
  categorySystemPromptId: string | null;
  categorySystemPromptVersion: string | null;
};

type Chip = { label: string; value: string };

/**
 * Compose the provenance chips, omitting any whose value is unknown — a run
 * that predates a field says nothing about it rather than rendering "null".
 * An id with no version (or the reverse) still earns a chip: half the
 * provenance is better than none, and silently dropping it would be a lie.
 */
export function provenanceChips(p: SystemPromptProvenance): Chip[] {
  const chips: Chip[] = [];
  const pair = (id: string | null, version: string | null): string | null => {
    const joined = [id, version].filter(Boolean).join(" ");
    return joined || null;
  };

  const base = pair(p.systemPromptId, p.systemPromptVersion);
  if (base) chips.push({ label: "PROMPT", value: base });

  if (p.harnessPromptVersion) chips.push({ label: "HARNESS", value: p.harnessPromptVersion });

  // Most tasks have no category overlay — absent means absent, not a gap.
  const category = pair(p.categorySystemPromptId, p.categorySystemPromptVersion);
  if (category) chips.push({ label: "CATEGORY", value: category });

  return chips;
}

/** The honest one-liner for a state that has no text to show. */
function unavailableNote(state: SystemPromptState): string {
  return state === "withheld"
    ? "The prompt text is unavailable: the publish security scan withheld this run's transcript, which carried it. The prompt versions above still identify exactly which prompt this run was given."
    : "No system prompt text was recorded for this run — it predates the transcript capture.";
}

export default function SystemPromptPanel({
  state,
  text,
  provenance,
}: {
  state: SystemPromptState;
  text: string | null;
  provenance: SystemPromptProvenance;
}) {
  const chips = provenanceChips(provenance);

  return (
    <section className="ng-sys" aria-label="System prompt">
      <div className="ng-sys-hd">
        <span className="ng-sys-title">SYSTEM PROMPT</span>
        <span className="ng-sys-sub">the control — every model on this task got these instructions</span>
      </div>

      {chips.length > 0 && (
        <div className="ng-sys-chips">
          {chips.map((chip) => (
            <span className="ng-sys-chip" key={chip.label}>
              <i>{chip.label}</i>
              {chip.value}
            </span>
          ))}
        </div>
      )}

      {state === "present" && text !== null ? (
        <details className="ng-sys-disclosure">
          <summary>
            SHOW FULL PROMPT<span className="ng-sys-len"> · {text.length} chars</span>
          </summary>
          <pre>{text}</pre>
        </details>
      ) : (
        <p className={state === "withheld" ? "ng-sys-note withheld" : "ng-sys-note"}>
          {state === "withheld" && <b>WITHHELD · </b>}
          {unavailableNote(state)}
        </p>
      )}
    </section>
  );
}
