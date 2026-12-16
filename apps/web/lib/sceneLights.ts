/**
 * Pure classifier (no three import) mapping a loaded glTF light to the kind of
 * Blender-viewport gizmo to draw for it. Ambient/hemisphere and anything
 * unrecognized get no gizmo (null). Tested on mock light objects.
 */

export type LightKind = "point" | "spot" | "directional";

export type LightLike = {
  isPointLight?: boolean;
  isSpotLight?: boolean;
  isDirectionalLight?: boolean;
  isLight?: boolean;
};

export function lightGizmoKind(light: LightLike): LightKind | null {
  if (light.isSpotLight) return "spot";
  if (light.isPointLight) return "point";
  if (light.isDirectionalLight) return "directional";
  return null;
}
