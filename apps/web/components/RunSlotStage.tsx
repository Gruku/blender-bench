"use client";
import { useState } from "react";
import RunSlot, { type SlotArtifacts } from "./RunSlot";
import ViewModeBar from "./ViewModeBar";
import { autoDefaultView, autoResolved, autoUsesSplat, autoUsesVideo, effectiveChoice, type DefaultView, type Deliverable, type ViewChoice } from "@/lib/autoView";
import { useAutoGroup } from "@/lib/useAutoGroup";
import { useLateSplat } from "@/lib/useLateSplat";
import { useViewChoice } from "@/lib/useViewChoice";
import { ImageModalProvider } from "./ImageModal";

/** The strip under the windows picks 2D / 3D / SPLAT, so the bar above keeps what a single tile cannot say: the task's default view, and both windows at once. */
const BAR_MODES = ["auto", "both"] as const;

/** A single RunSlot with its own view-mode bar above it (run detail). */
export default function RunSlotStage({
  title,
  artifacts: served,
  defaultView = "3d",
  deliverable = "scene",
  syncUrl = true,
  initialView,
  markWeak,
  resetKey,
}: {
  title: string;
  artifacts: SlotArtifacts;
  /** The task's default view, which AUTO resolves to when it does not resolve to the splat. */
  defaultView?: DefaultView;
  /** What the task hands in: a scene (AUTO opens a ready splat) or a game-ready GLB (AUTO opens the GLB). */
  deliverable?: Deliverable;
  /** Mirror the explicit mode into ?view= (off inside dialogs that sit on another page). */
  syncUrl?: boolean;
  /** ?view= from the URL, so an explicit mode does not flash AUTO first. */
  initialView?: ViewChoice;
  /** Identifies the run on stage: another run opened in the same place goes back to AUTO. */
  resetKey?: string;
  /** Offer MARK WEAK VIEW in the splat viewport (operator pages): the run and the runner that holds it. */
  markWeak?: { run: string; runnerId: string | null };
}) {
  const [mode, setMode, resolved] = useViewChoice({ syncUrl, initial: initialView, resetKey });
  const slotAuto = useAutoGroup(["main"]);
  const [warmWeb, setWarmWeb] = useState(false);
  // The splat job may land while this page is open: offer SPLAT then, without moving the view the user is on.
  const lateSplat = useLateSplat(served.splatSrc ? null : served.splatWatchSrc);
  // The late splat only joins the page once the user takes the offer, so a remembered SPLAT choice cannot flip the view under them.
  const [accepted, setAccepted] = useState(false);
  const artifacts: SlotArtifacts = accepted && served.splatWatchSrc ? { ...served, splatSrc: served.splatWatchSrc } : served;
  const splatAvailable = !!artifacts.splatSrc;
  const autoSplat = autoUsesSplat(deliverable, [served]);
  const autoVideo = autoUsesVideo([served]);
  // A GLB task opens on its 3D scene, never the splat, whatever its default_view says.
  const openView = autoDefaultView(deliverable, defaultView);
  const offered = lateSplat && !accepted && !served.splatSrc;
  return (
    <ImageModalProvider>
      <div className="arena-col run-stage">
        <ViewModeBar
          value={effectiveChoice(mode, splatAvailable)}
          onChange={setMode}
          onIntent={() => setWarmWeb(true)}
          splatAvailable={splatAvailable}
          autoResolved={autoResolved(autoSplat, openView, !!artifacts.glbSrc, autoVideo)}
          only={BAR_MODES}
        />
        <RunSlot mode={mode} title={title} artifacts={artifacts} defaultView={openView} autoSplat={autoSplat} autoVideo={autoVideo} auto={slotAuto("main")} pending={!resolved} warmWeb={warmWeb} markWeak={markWeak} onOfferSplat={offered ? () => { setAccepted(true); setMode("splat"); } : undefined} viewStrip={{ onPick: setMode, onIntent: () => setWarmWeb(true) }} />
      </div>
    </ImageModalProvider>
  );
}
