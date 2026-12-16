import { describe, it, expect } from "vitest";
import { lightGizmoKind } from "./sceneLights";

describe("lightGizmoKind", () => {
  it("classifies the three drawable light types", () => {
    expect(lightGizmoKind({ isPointLight: true, isLight: true })).toBe("point");
    expect(lightGizmoKind({ isSpotLight: true, isLight: true })).toBe("spot");
    expect(lightGizmoKind({ isDirectionalLight: true, isLight: true })).toBe("directional");
  });

  it("prefers spot over point when both flags are present", () => {
    expect(lightGizmoKind({ isSpotLight: true, isPointLight: true })).toBe("spot");
  });

  it("returns null for ambient/hemisphere/unknown lights (no gizmo)", () => {
    expect(lightGizmoKind({ isLight: true })).toBeNull();
    expect(lightGizmoKind({})).toBeNull();
  });
});
