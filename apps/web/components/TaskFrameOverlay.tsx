"use client";
// User intent: what kind of task this is (and, for reference tasks, the reference itself)
// must be impossible to miss — embedded inside each slot's Render Window like the
// 360° orbit panel in the 3D viewport, not in a strip above the arena.
import { useState } from "react";
import { useImageModal } from "./ImageModal";
import type { TaskKind } from "@/lib/taskKinds";

export type TaskFrameInfo = { kinds: TaskKind[]; references: string[] };

/** Bold tag stack, top-right of the frame. */
export function FrameKindTags({ kinds }: { kinds: TaskKind[] }) {
  if (kinds.length === 0) return null;
  return (
    <div className="frame-kinds" aria-label="task type">
      {kinds.map((k) => (
        <span key={k.id} className="frame-kind" data-kind={k.id} title={k.hint}>
          {k.label}
        </span>
      ))}
    </div>
  );
}

/** Reference picture-in-picture, top-left of the frame; click enlarges, ◀ ▶ cycles. */
export function FrameReferencePip({ urls }: { urls: string[] }) {
  const { open } = useImageModal();
  const [i, setI] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  if (urls.length === 0) return null;
  const src = urls[i % urls.length];
  const label = urls.length > 1 ? `REFERENCE ${(i % urls.length) + 1}/${urls.length}` : "REFERENCE";

  if (collapsed) {
    return (
      <button type="button" className="frame-ref-tab" onClick={() => setCollapsed(false)} title="show the reference">
        &#9656; {label}
      </button>
    );
  }
  return (
    <div className="frame-ref">
      <div className="frame-ref-bar">
        {urls.length > 1 && (
          <button type="button" className="frame-ref-btn" onClick={() => setI((p) => (p - 1 + urls.length) % urls.length)} aria-label="previous reference">
            &#9664;
          </button>
        )}
        <span className="frame-ref-lbl">{label}</span>
        {urls.length > 1 && (
          <button type="button" className="frame-ref-btn" onClick={() => setI((p) => (p + 1) % urls.length)} aria-label="next reference">
            &#9654;
          </button>
        )}
        <button type="button" className="frame-ref-btn frame-ref-hide" onClick={() => setCollapsed(true)} aria-label="hide reference">
          &#10005;
        </button>
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        className="frame-ref-img"
        src={src}
        alt={label.toLowerCase()}
        onClick={() => open(src, label.toLowerCase())}
        title="click to enlarge"
      />
    </div>
  );
}
