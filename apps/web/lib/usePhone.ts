// User intent: one answer to "is this a phone-width screen" for the places that must change behaviour, not only style.
import { useSyncExternalStore } from "react";

/** Keep in lockstep with the phone breakpoint in bench.css. */
export const PHONE_QUERY = "(max-width: 600px)";

const media = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(PHONE_QUERY) : null);

function subscribe(onChange: () => void) {
  const m = media();
  m?.addEventListener?.("change", onChange);
  return () => m?.removeEventListener?.("change", onChange);
}

/** The synchronous answer, for event handlers. */
export const isPhone = () => media()?.matches === true;

export const usePhone = () => useSyncExternalStore(subscribe, isPhone, () => false);
