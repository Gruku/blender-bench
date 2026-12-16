"use client";
// User intent: in Task Studio, the one place to say what should move in a task's animated version: a hint, an optional frame count
// and an opt-out, with the composed brief shown live and the BREAKING / COMPATIBLE judgement asked right there when the edit
// changes it. Nobody writes the variant's brief by hand; the shared template does.
import Link from "next/link";
import Markdown from "@/components/Markdown";
import { MAX_FRAMES, MAX_HINT_CHARS, draftBrief, nextVersionOf, savedBriefOf, variantBriefChanged, type AnimateDraft, type AnimateInfo } from "@/lib/variantEdit";

export type VariantChange = "" | "breaking" | "compatible";

/** True when saving these inputs would mint the variant's next version (the editor then needs the judgement). */
export function animateNeedsJudgement(info: AnimateInfo | null, title: string, draft: AnimateDraft): boolean {
  if (!info || info.reason) return false;
  return variantBriefChanged(savedBriefOf(info), draftBrief(info, title, draft).asEnabled);
}

export default function AnimateVariantEditor({ info, title, draft, onDraft, change, onChange }: {
  info: AnimateInfo;
  title: string;
  draft: AnimateDraft;
  onDraft: (next: AnimateDraft) => void;
  change: VariantChange;
  onChange: (next: VariantChange) => void;
}) {
  const variantId = `${info.base.id}~animate`;
  if (info.reason) {
    return <div className="dev-guide" data-testid="animate-section"><b>ANIMATED VERSION</b><div>None for this task: {info.reason}.</div></div>;
  }
  const { brief, error } = draftBrief(info, title, draft);
  const dirty = animateNeedsJudgement(info, title, draft);
  const next = nextVersionOf(info.version);
  return (
    <div className="dev-guide" id="animate" data-testid="animate-section">
      <b>ANIMATED VERSION — {variantId} · now {info.version}</b>
      <div>
        Generated from this task's finished scene by the shared template (<Link href="/dev/variant-templates/animate">edit the template</Link>); it is its own
        vote pool. You only say what should move.
      </div>
      <label className="dev-block-name">
        <input type="checkbox" checked={draft.enabled} onChange={(e) => onDraft({ ...draft, enabled: e.target.checked })} />{" "}
        Offer an animated version of this task
      </label>
      {draft.enabled && (
        <div className="dev-fields">
          <label>
            <span>what should move</span>
            <input value={draft.hint} maxLength={MAX_HINT_CHARS} placeholder="one line, optional: e.g. the arm picks up the cube" onChange={(e) => onDraft({ ...draft, hint: e.target.value })} />
          </label>
          <label>
            <span>frames</span>
            <input
              value={draft.frames}
              inputMode="numeric"
              placeholder={`${info.template.frames} (template default)`}
              aria-invalid={!!error}
              onChange={(e) => onDraft({ ...draft, frames: e.target.value.replace(/[^0-9]/g, "").slice(0, String(MAX_FRAMES).length) })}
            />
          </label>
        </div>
      )}
      {error && <div className="ted-warn">{error}</div>}
      {brief !== null ? (
        <div className="dev-pane">
          <div className="ted-title">PREVIEW — composed brief of {variantId}@{dirty ? next : info.version}{dirty ? " (unsaved)" : ""}</div>
          <div className="ted-body dev-preview"><div className="ted-content"><Markdown>{brief}</Markdown></div></div>
        </div>
      ) : (
        <div className="hint">No animated version is offered for this task.</div>
      )}
      {dirty && (
        <div className="bl-bw" data-testid="animate-judgement">
          <span className="hint">This edit changes the animated version's brief and creates {next} of it. Judge it (required before saving):</span>
          <button type="button" className={`bl-btn${change === "breaking" ? " hot" : ""}`} aria-pressed={change === "breaking"} onClick={() => onChange("breaking")}>BREAKING</button>
          <button type="button" className={`bl-btn${change === "compatible" ? " hot" : ""}`} aria-pressed={change === "compatible"} onClick={() => onChange("compatible")}>COMPATIBLE</button>
          <span className="hint">BREAKING = animated runs before and after must not be compared or paired.</span>
        </div>
      )}
    </div>
  );
}
