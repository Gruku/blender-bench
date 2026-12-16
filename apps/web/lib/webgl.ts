// User intent: a browser that cannot start WebGL must still be able to see runs and vote (on the renders), never a dead page.
import { useSyncExternalStore } from "react";

let known: boolean | null = null;
const listeners = new Set<() => void>();

function probe(): boolean {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return !!gl;
  } catch {
    return false;
  }
}

/** Probed once per page. jsdom has no WebGL2RenderingContext at all and counts as "not probed", i.e. available. */
export function webglOk(): boolean {
  if (known === null) known = typeof WebGL2RenderingContext === "undefined" || probe();
  return known;
}

/** A renderer failed to start although the probe passed (driver reset, too many contexts): every viewer falls back to 2D. */
export function reportWebglFailure(): void {
  if (known === false) return;
  known = false;
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export function useWebglOk(): boolean {
  return useSyncExternalStore(subscribe, webglOk, () => true);
}
