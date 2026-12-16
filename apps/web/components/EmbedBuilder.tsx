"use client";
// User intent: the /embed helper. The main job is "get a working iframe snippet for my site": options on the left,
// the live widget beside them, the snippet right under the options with a COPY button that says when it worked.
import { useEffect, useMemo, useRef, useState } from "react";
import { EMBED_HEIGHT_MESSAGE, EMBED_REQUEST_HEIGHT_MESSAGE, embedQuery, embedSnippet, type EmbedTheme } from "@/lib/embed";

const FRAME_ID = "bb1";

export default function EmbedBuilder({ tasks, siteUrl }: { tasks: string[]; siteUrl: string }) {
  const [task, setTask] = useState("all");
  const [theme, setTheme] = useState<EmbedTheme>("dark");
  const [compact, setCompact] = useState(false);
  const [autoplay, setAutoplay] = useState(false);
  const [autoResize, setAutoResize] = useState(true);
  const [height, setHeight] = useState(760);
  const [maxWidth, setMaxWidth] = useState("1200px");
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);
  const [reported, setReported] = useState<number | null>(null);
  const [nonce, setNonce] = useState(0);
  const frameRef = useRef<HTMLIFrameElement>(null);

  const params = useMemo(
    () => ({ task: task === "all" ? null : task, theme, compact, autoplay }),
    [task, theme, compact, autoplay],
  );
  const previewSrc = `/embed/vote${embedQuery({ ...params, id: autoResize ? FRAME_ID : undefined })}`;
  const snippet = embedSnippet({ origin: siteUrl, params, autoResize, height, maxWidth: maxWidth.trim() });

  // The preview obeys the very message the snippet's script listens for, so what you see is what the host gets.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; height?: number } | null;
      if (e.origin !== window.location.origin || e.source !== frameRef.current?.contentWindow) return;
      if (d?.type !== EMBED_HEIGHT_MESSAGE || typeof d.height !== "number") return;
      setReported(d.height);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  useEffect(() => setReported(null), [previewSrc, nonce]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied("ok");
    } catch {
      setCopied("fail");
    }
    window.setTimeout(() => setCopied(null), 3000);
  }

  const frameHeight = autoResize && reported ? reported : height;

  return (
    <div className="bench-wrap">
      <div className="bench-scroll">
        <div className="bl-frame">
          <div className="bl-title">
            <span className="lamp" aria-hidden="true"></span> embed the blind vote on your own site
          </div>
          <div className="bl-app emb-app">
            <div className="emb-side">
              <p className="emb-lead">
                Pick the options, check the live widget, copy the snippet. Votes cast in the embed count like normal
                votes and are tagged <code>embed</code>.
              </p>
              <div className="emb-form">
                <label>
                  <span>Scene</span>
                  <select value={task} onChange={(e) => setTask(e.target.value)}>
                    <option value="all">all tasks (random pair)</option>
                    {tasks.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="emb-row" role="group" aria-label="Theme">
                  <span>Page behind it</span>
                  {(["dark", "light"] as const).map((t) => (
                    <button key={t} className={`bl-btn${theme === t ? " on" : ""}`} aria-pressed={theme === t} onClick={() => setTheme(t)}>
                      {t}
                    </button>
                  ))}
                </div>
                <label className="emb-check">
                  <input type="checkbox" checked={compact} onChange={(e) => setCompact(e.target.checked)} />
                  Compact (no optional rating chips, no key hints)
                </label>
                <label className="emb-check">
                  <input type="checkbox" checked={autoplay} onChange={(e) => setAutoplay(e.target.checked)} />
                  Autoplay orbit/animation videos (off by default)
                </label>
                <label className="emb-check">
                  <input type="checkbox" checked={autoResize} onChange={(e) => setAutoResize(e.target.checked)} />
                  Auto-resize the frame to its content (adds a small script)
                </label>
                <label>
                  <span>{autoResize ? "Starting height (px)" : "Frame height (px)"}</span>
                  <input type="number" min={320} max={3000} step={20} value={height} onChange={(e) => setHeight(Number(e.target.value) || 760)} />
                </label>
                <label>
                  <span>Max width (e.g. 1200px, empty = full)</span>
                  <input value={maxWidth} onChange={(e) => setMaxWidth(e.target.value)} />
                </label>
              </div>
              <div className="emb-snip-hd">
                <b>Copy this into your page</b>
                <button className="bl-btn hot" onClick={copy}>
                  {copied === "ok" ? "COPIED ✓" : copied === "fail" ? "SELECT + CTRL-C" : "COPY SNIPPET"}
                </button>
              </div>
              <textarea className="emb-snip" readOnly value={snippet} rows={autoResize ? 18 : 11} aria-label="Embed snippet" onFocus={(e) => e.currentTarget.select()} />
              <p className="emb-note">
                The frame works from 320 px wide up. Without the script, give it a generous fixed height. The widget posts{" "}
                <code>{"{ type: '" + EMBED_HEIGHT_MESSAGE + "', height, id }"}</code> to the parent whenever its height changes;
                send <code>{"{ type: '" + EMBED_REQUEST_HEIGHT_MESSAGE + "' }"}</code> into the frame to ask for it again. The
                server env <code>BENCH_EMBED_ANCESTORS</code> restricts which sites may frame it (default: any).
              </p>
            </div>
            <div className="emb-preview">
              <div className="emb-prev-hd">
                <b>Live preview</b>
                <span>{autoResize ? (reported ? `frame height reported by the widget: ${reported}px` : "waiting for the widget...") : `fixed height ${height}px`}</span>
                <button className="bl-btn" onClick={() => setNonce((n) => n + 1)}>
                  RELOAD
                </button>
              </div>
              <iframe
                key={previewSrc + nonce}
                ref={frameRef}
                src={previewSrc}
                title="Blender-Bench vote widget preview"
                style={{ border: 0, display: "block", width: "100%", maxWidth: maxWidth.trim() || undefined, height: frameHeight }}
                allow="fullscreen"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
