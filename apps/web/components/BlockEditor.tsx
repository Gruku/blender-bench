"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import Markdown from "@/components/Markdown";
import type { BlockPosition, BlockScope } from "@/lib/promptCompose";

export type EditorBlock = {
  id: string;
  title: string;
  version: string;
  scope: BlockScope;
  defaultPosition: BlockPosition;
  body: string;
};

const ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;

export default function BlockEditor({ initial, isNew }: { initial: EditorBlock; isNew: boolean }) {
  const router = useRouter();
  const [b, setB] = useState<EditorBlock>(initial);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const idValid = ID_RE.test(b.id);
  const set = <K extends keyof EditorBlock>(k: K, v: EditorBlock[K]) => setB((s) => ({ ...s, [k]: v }));

  async function save() {
    if (!idValid || busy) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/dev/blocks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: b.id,
          title: b.title,
          version: b.version,
          scope: b.scope,
          default_position: b.defaultPosition,
          body: b.body,
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMsg(j.error ?? "save failed");
        return;
      }
      setMsg("saved ✓");
      router.push("/dev/blocks");
    } catch {
      setMsg("network error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dev-editor">
      <div className="dev-fields">
        <label>
          <span>id</span>
          <input
            value={b.id}
            readOnly={!isNew}
            onChange={(e) => set("id", e.target.value)}
            placeholder="lowercase-slug"
            aria-invalid={!idValid}
          />
        </label>
        <label>
          <span>title</span>
          <input value={b.title} onChange={(e) => set("title", e.target.value)} />
        </label>
        <label>
          <span>version</span>
          <input value={b.version} onChange={(e) => set("version", e.target.value)} placeholder="v1" />
        </label>
        <label>
          <span>apply to</span>
          <select value={b.scope} onChange={(e) => set("scope", e.target.value as BlockScope)}>
            <option value="selected">selected tasks</option>
            <option value="all">all tasks (global)</option>
          </select>
        </label>
        <label>
          <span>default position</span>
          <span className="dev-radio">
            <label>
              <input
                type="radio"
                name="pos"
                checked={b.defaultPosition === "start"}
                onChange={() => set("defaultPosition", "start")}
              />{" "}
              start
            </label>
            <label>
              <input
                type="radio"
                name="pos"
                checked={b.defaultPosition === "end"}
                onChange={() => set("defaultPosition", "end")}
              />{" "}
              end
            </label>
          </span>
        </label>
      </div>

      <div className="dev-split">
        <div className="dev-pane">
          <div className="ted-title">SOURCE — _blocks/{b.id || "new"}.md · {b.version || "unversioned"}</div>
          <textarea
            className="dev-src"
            value={b.body}
            onChange={(e) => set("body", e.target.value)}
            spellCheck={false}
            placeholder="Write the block body in markdown…"
          />
        </div>
        <div className="dev-pane">
          <div className="ted-title">PREVIEW</div>
          <div className="ted-body dev-preview">
            <div className="ted-content">
              <Markdown>{b.body}</Markdown>
            </div>
          </div>
        </div>
      </div>

      <div className="bl-bw">
        <button className="bl-btn hot" disabled={!idValid || busy} onClick={save}>
          &#10003; SAVE BLOCK
        </button>
        {!idValid && <span className="hint">id must be a lowercase slug (2–41 chars)</span>}
        {msg && <span className="hint">{msg}</span>}
      </div>
    </div>
  );
}
