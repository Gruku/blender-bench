import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  applyPreviewLighting,
  buildNeutralRig,
  environmentIntensityFor,
  PREVIEW_ENV_INTENSITY,
  SCENE_ENV_INTENSITY,
} from "./sceneRig";

describe("Preview lighting", () => {
  it.each([false, true])("keeps the full studio rig when model lights=%s", (hasModel) => {
    const rig = buildNeutralRig(new THREE.Scene());

    applyPreviewLighting(rig, hasModel);

    // Hemi is trimmed from a pure-rig 1.15: the neutral IBL environment now carries
    // the ambient fill it used to fake (keeps PREVIEW brightness ~constant).
    expect(rig.hemi.intensity).toBe(0.75);
    expect(rig.key.intensity).toBe(2);
    expect(rig.fill.intensity).toBe(0.75);
  });
});

describe("Environment intensity", () => {
  it("keeps SCENE LIGHTS a whisper of IBL — metals aren't voids, but authored lights lead", () => {
    expect(environmentIntensityFor("scene")).toBe(SCENE_ENV_INTENSITY);
    expect(SCENE_ENV_INTENSITY).toBeGreaterThan(0);
    expect(SCENE_ENV_INTENSITY).toBeLessThan(PREVIEW_ENV_INTENSITY);
  });

  it.each(["preview", "solid", "wire"] as const)("uses the full PREVIEW environment in %s mode", (mode) => {
    expect(environmentIntensityFor(mode)).toBe(PREVIEW_ENV_INTENSITY);
  });
});
