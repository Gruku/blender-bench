"use client";
// User intent: hold the two blind-vote orbit videos in lockstep so a voter never
// judges mismatched frames. The controller (readiness gating + drift correction)
// lives in lib/orbitSync so it stays testable; this file only wires it into React
// and is a deliberate no-op outside the vote booth — orbit videos on run-detail,
// compare and eval surfaces have no provider and just autoplay independently.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { OrbitSync } from "@/lib/orbitSync";
import { useEmbedPolicy } from "./EmbedPolicy";

const OrbitSyncContext = createContext<OrbitSync | null>(null);

export function OrbitSyncProvider({ children }: { children: ReactNode }) {
  const { autoplay } = useEmbedPolicy();
  const [sync] = useState(() => new OrbitSync(undefined, undefined, autoplay));
  useEffect(() => () => sync.dispose(), [sync]);
  return <OrbitSyncContext.Provider value={sync}>{children}</OrbitSyncContext.Provider>;
}

/**
 * Ref callback for an orbit `<video>`: registers it with the vote-booth sync
 * controller on mount and unregisters on unmount (or when the element is swapped).
 * Stable per controller identity so React only fires it on real mount/unmount, not
 * every render. Outside a provider `sync` is null and the callback is a no-op, so
 * the same `<video>` autoplays normally on non-vote surfaces.
 */
export function useOrbitSyncVideo(): (video: HTMLVideoElement | null) => void {
  const sync = useContext(OrbitSyncContext);
  const attached = useRef<HTMLVideoElement | null>(null);
  return useCallback(
    (video: HTMLVideoElement | null) => {
      if (attached.current && attached.current !== video) sync?.remove(attached.current);
      attached.current = video;
      if (video) sync?.add(video);
    },
    [sync],
  );
}
