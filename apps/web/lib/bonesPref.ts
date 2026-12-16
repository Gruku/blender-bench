// User intent: the bone overlay is a viewing habit like the wireframe overlay, so once switched on it stays on
// across scenes and page loads. Defensive: localStorage can be blocked and then the choice lasts the page only.

export const BONES_PREF_KEY = "blender-bench:viewer-bones";

export function readBonesPref(): boolean {
  try {
    return window.localStorage.getItem(BONES_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeBonesPref(on: boolean): void {
  try {
    window.localStorage.setItem(BONES_PREF_KEY, on ? "1" : "0");
  } catch {
    /* blocked: this page only */
  }
}
