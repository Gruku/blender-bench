import * as THREE from "three";

// User intent: SOLID mode must look the same in the live viewer and in an exported
// clip. Lifted out of SceneViewer once the exporter gained the ability to render
// the user's live shading mode — two copies of this gradient would drift.
// Separate from sceneShading.ts (which is deliberately DOM-free so it unit-tests
// in node) because building the matcap needs a canvas.

/**
 * Neutral screen-space matcap for SOLID mode — a soft studio highlight in the
 * upper-left fading to a dark rim, so geometry shades independent of scene lights.
 */
export function makeNeutralMatcap(): THREE.Texture {
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const g = ctx.createRadialGradient(size * 0.36, size * 0.3, size * 0.04, size * 0.5, size * 0.5, size * 0.72);
    g.addColorStop(0, "#eef0f3");
    g.addColorStop(0.55, "#a7abb2");
    g.addColorStop(1, "#4a4d53");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.Texture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
