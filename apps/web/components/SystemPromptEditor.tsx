"use client";

import { useState } from "react";
import Markdown from "@/components/Markdown";
import type { SystemPrompt } from "@/lib/promptCompose";

const VERSION_RE = /^v[1-9][0-9]*$/;

export default function SystemPromptEditor({
  initial,
  category,
}: {
  initial: SystemPrompt;
  category?: string;
}) {
  const [prompt, setPrompt] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const versionValid = VERSION_RE.test(prompt.version);
  const set = <K extends keyof SystemPrompt>(key: K, value: SystemPrompt[K]) =>
    setPrompt((current) => ({ ...current, [key]: value }));

  async function save() {
    if (!versionValid || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/dev/system-prompt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...prompt, category }),
      });
      const body = await response.json().catch(() => ({}));
      setMessage(response.ok ? "saved ✓" : body.error ?? "save failed");
    } catch {
      setMessage("network error");
    } finally {
      setBusy(false);
    }
  }

  return <div className="dev-editor">
    <div className="dev-fields">
      <label><span>id</span><input value={prompt.id} readOnly /></label>
      <label><span>title</span><input value={prompt.title} onChange={(event) => set("title", event.target.value)} /></label>
      <label><span>version</span><input value={prompt.version} aria-invalid={!versionValid} onChange={(event) => set("version", event.target.value)} /></label>
    </div>
    <div className="dev-split">
      <div className="dev-pane">
        <div className="ted-title">SOURCE — {category ? `_system/categories/${category}.md` : "_system/system.md"} · {prompt.version}</div>
        <textarea className="dev-src" value={prompt.body} onChange={(event) => set("body", event.target.value)} spellCheck={false} />
      </div>
      <div className="dev-pane">
        <div className="ted-title">PREVIEW — {category ? `${category} category addendum` : "shared system prompt"}</div>
        <div className="ted-body dev-preview"><div className="ted-seg"><div className="ted-content"><Markdown>{prompt.body}</Markdown></div></div></div>
      </div>
    </div>
    <div className="bl-bw">
      <button className="bl-btn hot" disabled={!versionValid || busy} onClick={() => void save()}>✓ SAVE {category ? "CATEGORY ADDENDUM" : "SYSTEM PROMPT"}</button>
      <span className="hint">Changing instructions requires a version bump; {category ? "this addendum is inserted only for matching tasks" : "category and harness instructions are appended at runtime"}.</span>
      {message && <span className="hint">{message}</span>}
    </div>
  </div>;
}
