import type { ShadingMode } from "./sceneShading";

/**
 * Blender Z-menu as an eight-way radial pie. The four cardinal slots remain the
 * shading modes, while the diagonals hold the viewport's persistent view controls.
 * Selection is based on pointer direction from the menu centre, like Blender's pie
 * menus. Kept DOM-free so the angle→wedge maths unit-tests in node.
 */
export type PieDir =
  | "up"
  | "up-right"
  | "right"
  | "down-right"
  | "down"
  | "down-left"
  | "left"
  | "up-left";

export type PieAction = ShadingMode | "source" | "ground" | "gizmos" | "auto";

export type PieItem = { action: PieAction; label: string; dir: PieDir };

/** Cardinal shading + diagonal view settings, matching Blender's eight-slot limit. */
export const PIE_ITEMS: PieItem[] = [
  { action: "preview", label: "PREVIEW", dir: "up" },
  { action: "source", label: "BAKED (legacy) / RAW", dir: "up-right" },
  { action: "scene", label: "SCENE LIGHTS", dir: "right" },
  { action: "ground", label: "GROUND", dir: "down-right" },
  { action: "solid", label: "SOLID", dir: "down" },
  { action: "auto", label: "ROTATION", dir: "down-left" },
  { action: "wire", label: "WIRE", dir: "left" },
  { action: "gizmos", label: "GIZMOS", dir: "up-left" },
];

/** Pointer must travel at least this far from centre before a wedge is armed. */
export const PIE_DEADZONE = 18;

/**
 * Which wedge the pointer is pointing at, given its offset (dx right+, dy down+)
 * from the menu centre. Inside the deadzone → null (nothing armed; a release there
 * closes the menu without changing the view). Otherwise the nearest octant wins.
 */
export function pieSelection(dx: number, dy: number, deadzone = PIE_DEADZONE): PieAction | null {
  if (Math.hypot(dx, dy) < deadzone) return null;
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI; // -180..180, 0 = right, +90 = down
  if (deg >= -22.5 && deg < 22.5) return "scene"; // right
  if (deg >= 22.5 && deg < 67.5) return "ground"; // down-right
  if (deg >= 67.5 && deg < 112.5) return "solid"; // down
  if (deg >= 112.5 && deg < 157.5) return "auto"; // down-left
  if (deg >= 157.5 || deg < -157.5) return "wire"; // left
  if (deg >= -157.5 && deg < -112.5) return "gizmos"; // up-left
  if (deg >= -112.5 && deg < -67.5) return "preview"; // up
  return "source"; // up-right
}
