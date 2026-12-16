// User intent: the wireframe overlay is a viewing habit, so once switched on it should stay on
// across scenes and page loads (like the other viewer toggles' defaults, but remembered).
// Kept tiny and defensive: localStorage can be blocked (private mode) and then the choice lasts the page only.

export const WIRE_PREF_KEY = "blender-bench:viewer-wire";

export function readWirePref(): boolean {
  try {
    return window.localStorage.getItem(WIRE_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeWirePref(on: boolean): void {
  try {
    window.localStorage.setItem(WIRE_PREF_KEY, on ? "1" : "0");
  } catch {
    /* blocked: this page only */
  }
}
