"use client";

import type { ViewChoice } from "@/lib/autoView";

export type ViewMode = ViewChoice;

const OPTIONS: { key: ViewMode; label: string; short: string }[] = [
  { key: "auto", label: "AUTO", short: "AUTO" },
  { key: "both", label: "BOTH", short: "BOTH" },
  { key: "3d", label: "3D ONLY", short: "3D" },
  { key: "2d", label: "2D ONLY", short: "2D" },
];
/** The inline bar is tight: the resolved view is abbreviated to three characters (the .vm-auto width is fixed in bench.css). */
const INLINE_RESOLVED = { video: "VID", splat: "SPL", "3d": "3D", "2d": "2D" } as const;
const SPLAT_OPTION = { key: "splat" as const, label: "SPLAT", short: "SPLAT" };

/**
 * Four-state view-mode selector (AUTO opens on the task's default view and upgrades to live 3D). Default `bar` is the standalone full-width row
 * (run detail, compare). `inline` renders a tight segmented cluster that tucks
 * into the side of the vote bar, so the booth loses the extra centered row.
 */
export default function ViewModeBar({
  value,
  onChange,
  inline = false,
  onIntent,
  splatAvailable = false,
  autoResolved,
  only,
}: {
  value: ViewMode;
  onChange: (m: ViewMode) => void;
  inline?: boolean;
  /** Fired on hover/focus of the 3D or BOTH buttons or focus anywhere in the bar: the user may be about to ask for 3D. */
  onIntent?: () => void;
  /** Offer SPLAT (the Gaussian-splat view). Pages pass it only when every slot they show has a splat. */
  splatAvailable?: boolean;
  /** What AUTO resolves to on this page (lib/autoView autoResolved): shown on the AUTO button so it is never a mystery. */
  autoResolved?: "video" | "splat" | "3d" | "2d";
  /** Offer just these modes (run detail: the view strip owns 2D / 3D / SPLAT, so the bar keeps AUTO and BOTH). */
  only?: readonly ViewMode[];
}) {
  const options = (splatAvailable ? [...OPTIONS, SPLAT_OPTION] : OPTIONS).filter((o) => !only || only.includes(o.key));
  return (
    <div className={inline ? "viewmode-seg" : "viewmode-bar"} role="group" aria-label="View mode" onFocus={onIntent}>
      {options.map((o) => (
        <button
          key={o.key}
          data-mode={o.key}
          className={(value === o.key ? "bl-btn on" : "bl-btn") + (o.key === "auto" && autoResolved ? " vm-auto" : "")}
          aria-pressed={value === o.key}
          onClick={() => onChange(o.key)}
          onMouseEnter={o.key === "3d" || o.key === "both" ? onIntent : undefined}
          title={o.key === "auto" && autoResolved ? `AUTO resolves to ${autoResolved.toUpperCase()} for this task` : o.label}
        >
          {o.key === "auto" && autoResolved ? (inline ? `AUTO·${INLINE_RESOLVED[autoResolved]}` : `AUTO · ${autoResolved.toUpperCase()}`) : inline ? o.short : o.label}
        </button>
      ))}
    </div>
  );
}
