"use client";
// User intent: the two sync switches, sat next to the existing view-mode controls
// so every viewport-wide control lives in one place. Two separate switches on
// purpose — settings mirror by default, moving in 3D space does not.
import { useSyncToggles } from "./ViewerSyncContext";

export default function ViewerSyncBar({ inline = false }: { inline?: boolean }) {
  const { settings, camera, setSettings, setCamera, available } = useSyncToggles();
  if (!available) return null;
  return (
    <div className={inline ? "viewmode-seg" : "viewmode-bar"} role="group" aria-label="Viewport sync">
      <button
        className={settings ? "bl-btn on" : "bl-btn"}
        aria-pressed={settings}
        onClick={() => setSettings(!settings)}
        title="Mirror viewport settings (shading, ground, gizmos, turntable) across all panes"
      >
        {inline ? "SYNC" : "SYNC SETTINGS"}
      </button>
      <button
        className={camera ? "bl-btn on" : "bl-btn"}
        aria-pressed={camera}
        onClick={() => setCamera(!camera)}
        title="Mirror orbit, zoom and pan across all panes"
      >
        {inline ? "SYNC CAM" : "SYNC MOVEMENT"}
      </button>
    </div>
  );
}
