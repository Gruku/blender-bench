// User intent: fail loudly (install, Docker build, vitest) if node_modules/playcanvas lacks the Jacobian-clamp
// patch from patches/playcanvas+2.24.2.patch. Stock PlayCanvas renders Brush splat backgrounds black (hero 11 dB);
// see docs/design/2026-11-19-splat-viewer-selection.md. Run: npm run check:playcanvas-patch
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const BUILD = path.join(here, "..", "node_modules", "playcanvas", "build");
// Every GLSL gsplatCorner copy a bundler could resolve (production / development / profiler export conditions).
export const PATCHED_FILES = [
  "playcanvas/src/scene/shader-lib/glsl/chunks/gsplat/vert/gsplatCorner.js",
  "playcanvas.dbg/src/scene/shader-lib/glsl/chunks/gsplat/vert/gsplatCorner.js",
  "playcanvas.prf/src/scene/shader-lib/glsl/chunks/gsplat/vert/gsplatCorner.js",
  "playcanvas.mjs",
];

/** @returns {string[]} problems; empty when the engine is patched. */
export function checkPlayCanvasPatch(buildDir = BUILD) {
  const problems = [];
  for (const rel of PATCHED_FILES) {
    let src;
    try {
      src = fs.readFileSync(path.join(buildDir, rel), "utf8");
    } catch {
      problems.push(`${rel}: missing`);
      continue;
    }
    if (!src.includes("limJ")) problems.push(`${rel}: Jacobian clamp (limJ) not applied`);
    if (/min\(1024\.0, min\(viewport_size/.test(src)) problems.push(`${rel}: 1024 px extent cap still present`);
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkPlayCanvasPatch();
  if (problems.length) {
    console.error("PlayCanvas patch check FAILED (run: npx patch-package):\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("PlayCanvas patch OK");
}
