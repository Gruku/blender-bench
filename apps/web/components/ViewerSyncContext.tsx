"use client";
// User intent: wire the viewer-sync bus into React. The rules live in
// lib/viewerSync so they stay testable; this file only supplies the bus to the
// panes and is a deliberate no-op where there is no provider — a lone viewer
// (run detail, the fullscreen modal) has nothing to sync with and behaves exactly
// as it did before.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ViewerSync } from "@/lib/viewerSync";

const ViewerSyncContext = createContext<ViewerSync | null>(null);

export function ViewerSyncProvider({ children }: { children: ReactNode }) {
  const [bus] = useState(() => new ViewerSync());
  return <ViewerSyncContext.Provider value={bus}>{children}</ViewerSyncContext.Provider>;
}

/** The group's bus, or null when this viewer is standalone. */
export function useViewerSync(): ViewerSync | null {
  return useContext(ViewerSyncContext);
}

/**
 * Read the two toggles as React state. The bus itself is not reactive (it is a
 * plain object the viewers hold), so the control bar mirrors its flags into state
 * and writes through on change.
 */
export function useSyncToggles(): {
  settings: boolean;
  camera: boolean;
  setSettings: (on: boolean) => void;
  setCamera: (on: boolean) => void;
  available: boolean;
} {
  const bus = useContext(ViewerSyncContext);
  const [settings, setSettingsState] = useState(bus?.settingsEnabled ?? true);
  const [camera, setCameraState] = useState(bus?.cameraEnabled ?? false);

  useEffect(() => {
    if (!bus) return;
    setSettingsState(bus.settingsEnabled);
    setCameraState(bus.cameraEnabled);
  }, [bus]);

  return {
    settings,
    camera,
    available: bus !== null,
    setSettings: (on) => {
      bus?.setSettingsEnabled(on);
      setSettingsState(on);
    },
    setCamera: (on) => {
      bus?.setCameraEnabled(on);
      setCameraState(on);
    },
  };
}
