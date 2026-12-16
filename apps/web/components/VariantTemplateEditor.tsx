"use client";
// User intent: change the wording shared by every animated version in one place, seeing exactly which versions the edit changes
// (and so which get a new version) before judging it BREAKING or COMPATIBLE; a save that changes none writes no version.
import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import Markdown from "@/components/Markdown";
import { DEV_WRITE_HEADERS } from "@/lib/devWriteHeader";
import { composeVariantPrompt, type VariantTemplate } from "@/lib/taskVariants";
import { nextVersionOf, variantBriefChanged } from "@/lib/variantEdit";

export type TemplateSample = { id: string; title: string; extraHeaders: Record<string, string>; hint: string | null; version: string };

const SLOTS = ["{base_title}", "{hint_line}", "{frames}", "{fps}"];

export default function VariantTemplateEditor({ template, samples }: { template: VariantTemplate; samples: TemplateSample[] }) {
  const router = useRouter();
  const [body, setBody] = useState(template.body);
  const [sampleId, setSampleId] = useState(samples.find((s) => s.hint)?.id ?? samples[0]?.id ?? "");
  const [change, setChange] = useState<"" | "breaking" | "compatible">("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const draft: VariantTemplate = { ...template, body };
  const changed = samples.filter((s) => variantBriefChanged(composeVariantPrompt(s, template), composeVariantPrompt(s, draft)));
  const sample = samples.find((s) => s.id === sampleId);
  const unknownSlots = [...new Set(body.match(/\{[a-z_]+\}/g) ?? [])].filter((slot) => !SLOTS.includes(slot));
  const edited = body.trim() !== template.body.trim();
  const next = nextVersionOf(template.version);
  const needsJudgement = changed.length > 0 && !change;

  async function save(judged?: "breaking" | "compatible") {
    if (busy || !body.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/dev/tasks/variant-template", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...DEV_WRITE_HEADERS },
        body: JSON.stringify({ kind: "animate", body, ...(judged ? { variant_change: judged } : {}) }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setMsg(j.error ?? "save failed"); return; }
      setMsg(j.changed?.length ? `saved: ${j.changed.length} animated version${j.changed.length === 1 ? "" : "s"} moved to a new version ✓` : "saved: no animated version changed ✓");
      setChange("");
      router.refresh();
    } catch {
      setMsg("network error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dev-editor" data-testid="template-editor">
      <div className="dev-guide">
        <b>SHARED TEMPLATE — tasks/_variants/animate.md · {template.version}</b>
        <div>
          The brief every animated version starts from. Slots filled per task: {SLOTS.join(" ")}. A task's hint goes in {"{hint_line}"}.
          <br />Task-specific words go in the task's own hint (<Link href="/dev/tasks">Task Studio</Link>), not here.
        </div>
      </div>
      <div className="dev-split">
        <div className="dev-pane">
          <div className="ted-title">TEMPLATE BODY</div>
          <textarea className="dev-src" value={body} onChange={(e) => { setBody(e.target.value); setChange(""); }} spellCheck={false} aria-label="Template body" />
        </div>
        <div className="dev-pane">
          <div className="ted-title">
            PREVIEW — for{" "}
            <select value={sampleId} onChange={(e) => setSampleId(e.target.value)} aria-label="Preview for task">
              {samples.map((s) => <option key={s.id} value={s.id}>{s.id}{s.hint ? " (has a hint)" : ""}</option>)}
            </select>
          </div>
          <div className="ted-body dev-preview"><div className="ted-content"><Markdown>{sample ? composeVariantPrompt(sample, draft) : body}</Markdown></div></div>
        </div>
      </div>
      {unknownSlots.length > 0 && <div className="ted-warn">Unknown slot{unknownSlots.length === 1 ? "" : "s"} {unknownSlots.join(" ")}: it will appear in the brief as written.</div>}
      <div className="dev-guide" data-testid="template-impact">
        {edited
          ? changed.length
            ? <>This edit changes <b>{changed.length} of {samples.length}</b> animated versions; each moves to its next version: {changed.slice(0, 6).map((s) => `${s.id}~animate ${s.version}→${nextVersionOf(s.version)}`).join(", ")}{changed.length > 6 ? `, and ${changed.length - 6} more` : ""}. The template becomes {next}.</>
            : <>This edit changes no animated version's brief (whitespace only), so nothing gets a new version.</>
          : <>No edits yet. {samples.length} tasks have an animated version.</>}
      </div>
      <div className="bl-bw">
        {changed.length > 0 ? (
          <>
            <button type="button" className={`bl-btn${change === "breaking" ? " hot" : ""}`} aria-pressed={change === "breaking"} onClick={() => setChange("breaking")}>BREAKING</button>
            <button type="button" className={`bl-btn${change === "compatible" ? " hot" : ""}`} aria-pressed={change === "compatible"} onClick={() => setChange("compatible")}>COMPATIBLE</button>
            <button type="button" className="bl-btn hot" disabled={busy || needsJudgement} onClick={() => change && save(change)}>
              &#10003; CREATE NEW VERSION OF {changed.length} · {change ? change.toUpperCase() : "JUDGE FIRST"}
            </button>
            <span className="hint">BREAKING = animated runs before and after must not be compared or paired. COMPATIBLE = they still can be.</span>
          </>
        ) : (
          <button type="button" className="bl-btn hot" disabled={busy || !edited} onClick={() => save()}>&#10003; SAVE (no version change)</button>
        )}
        {msg && <span className="hint">{msg}</span>}
      </div>
    </div>
  );
}
