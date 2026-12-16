"use client";
// User intent: set the user's expectation while a splat streams in: two calm stages, PREVIEW (the first renderable
// level) then FULL QUALITY (every level), each with real progress from the loader's own byte counters, and a
// finishing state that goes away. It sits over the viewport without taking layout space, so nothing jumps.
import { useEffect, useState } from "react";
import { mb, type LoadProgress } from "@/lib/splatLoad";

/** How long the finished chip lingers before it disappears (ms). */
export const DONE_LINGER_MS = 1200;

const pct = (x: number) => `${Math.round(x * 100)}%`;

function Row({ label, value, state, detail }: { label: string; value: number; state: "wait" | "active" | "done"; detail?: string }) {
  return (
    <span className="splat-load-row" data-state={state}>
      <span className="splat-load-label">
        <span>{label}</span>
        <span className="splat-load-value">{state === "done" ? "READY" : detail ?? pct(value)}</span>
      </span>
      <span className="viewer-refine-bar" aria-hidden="true">
        <i style={{ width: pct(state === "done" ? 1 : value) }} />
      </span>
    </span>
  );
}

export default function SplatLoadProgress({ progress, resetKey }: { progress: LoadProgress | null; resetKey?: string }) {
  const [gone, setGone] = useState(false);
  // A different splat (the booth deals a new pair into the same viewer) shows its own progress again.
  useEffect(() => setGone(false), [resetKey]);
  const finished = progress?.phase === "done";
  useEffect(() => {
    if (!finished) return;
    const t = setTimeout(() => setGone(true), DONE_LINGER_MS);
    return () => clearTimeout(t);
  }, [finished]);
  if (gone) return null;
  const p: LoadProgress = progress ?? { phase: "preview", preview: 0, full: 0, receivedBytes: 0, totalBytes: null, measurable: false };
  const previewState = p.phase === "preview" ? "active" : "done";
  const fullState = p.phase === "done" ? "done" : p.phase === "full" ? "active" : "wait";
  const fullDetail = p.measurable && p.totalBytes ? `${pct(p.full)} · ${mb(p.receivedBytes)} / ${mb(p.totalBytes)} MB` : undefined;
  return (
    <div className="viewer-refine splat-load" role="status" aria-live="polite" data-phase={p.phase}>
      <Row label="PREVIEW" value={p.preview} state={previewState} detail={p.measurable ? undefined : "…"} />
      <Row label="FULL QUALITY" value={p.full} state={fullState} detail={fullState === "wait" && !p.measurable ? "…" : fullDetail} />
    </div>
  );
}
