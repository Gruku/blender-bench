// User intent: bundle each engine's benchmark page with esbuild (minified, like a production build) into the
// scratch www folder, and record each bundle's raw and gzipped size so bundle cost is measured, not guessed.
//   node build.mjs [outDir]   default D:/example\Blender-Bench\splat-spike\viewer-bench\www
import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] || "D:/example\\Blender-Bench\\splat-spike\\viewer-bench\\www";
fs.mkdirSync(out, { recursive: true });
const engines = ["spark", "playcanvas", "babylon", "gsl"];
const sizes = {};
for (const e of engines) {
  const r = await esbuild.build({
    entryPoints: [path.join(here, "src", `${e}.js`)], bundle: true, minify: true, format: "esm",
    target: "es2022", outfile: path.join(out, `${e}.js`), metafile: true, logLevel: "warning",
    loader: { ".wasm": "binary" },
    // gaussian-splat-lite needs three >= 0.187 (peer); the others stay on the site's 0.185
    ...(e === "gsl" ? { alias: { three: "three187" } } : {}),
  });
  const buf = fs.readFileSync(path.join(out, `${e}.js`));
  sizes[e] = { rawKB: +(buf.length / 1024).toFixed(1), gzipKB: +(zlib.gzipSync(buf, { level: 9 }).length / 1024).toFixed(1) };
  fs.writeFileSync(path.join(out, `${e}.html`),
    `<!doctype html><html><head><meta charset="utf-8"><title>${e} bench</title>` +
    `<style>html,body{margin:0;background:#000;overflow:hidden}canvas{display:block}</style></head>` +
    `<body><script type="module" src="./${e}.js"></script></body></html>`);
}
// playcanvas_px: the same bundle with the engine's hardcoded 1024 px splat-extent cap lifted. PlayCanvas
// ignores runtime chunk overrides for this (tested), so this is a source patch - test-only, to see whether
// the cap is the only thing between PlayCanvas and Brush on the near, huge background splats Brush trains.
{
  const src = fs.readFileSync(path.join(out, "playcanvas.js"), "utf8");
  // vmin = min(1024.0, min(viewportW, viewportH)): both the constant and the viewport bound cap the extent
  const re = /min\(1024\.0, min\([^()]*\)\)/g;
  const n = (src.match(re) || []).length;
  // playcanvas_px = no cap; playcanvas_px<K> = a fixed cap of K px (like Spark's maxPixelRadius)
  for (const [suffix, cap] of [["", "1048576.0"], ["4k", "4096.0"], ["16k", "16384.0"]]) {
    fs.writeFileSync(path.join(out, `playcanvas_px${suffix}.js`), src.replace(re, cap));
    fs.writeFileSync(path.join(out, `playcanvas_px${suffix}.html`),
      fs.readFileSync(path.join(out, "playcanvas.html"), "utf8").replace("./playcanvas.js", `./playcanvas_px${suffix}.js`));
  }
  sizes.playcanvas_px_replacements = n;
  // playcanvas_ref: reference-3DGS projection - evaluate the EWA Jacobian at the splat centre clamped to 1.3x
  // the frustum (as the original CUDA rasterizer and gsplat do) instead of capping the screen extent. Off-screen
  // and near-camera huge splats then keep a sane footprint without shrinking the on-screen ones.
  const jIn = "vec2 J2 = -J1 / vp.z * vp.xy;";
  const jOut = "vec2 limJ = 1.3 / abs(vec2(center.projMat00, center.projMat11)); vec2 J2 = -J1 * clamp(vp.xy / vp.z, -limJ, limJ);";
  const ref = src.replace(re, "1048576.0").replace(jIn, jOut);
  sizes.playcanvas_ref_jclamp = ref.includes("limJ");
  // playcanvas_ref03: also the reference 0.3 px^2 screen-space dilation instead of the engine's 1.2
  const ref03 = ref.replaceAll("const float GSPLAT_LOWPASS = 1.2;", "const float GSPLAT_LOWPASS = 0.3;");
  sizes.playcanvas_ref03_lowpass = ref03 !== ref;
  fs.writeFileSync(path.join(out, "playcanvas_ref03.js"), ref03);
  fs.writeFileSync(path.join(out, "playcanvas_ref03.html"),
    fs.readFileSync(path.join(out, "playcanvas.html"), "utf8").replace("./playcanvas.js", "./playcanvas_ref03.js"));
  fs.writeFileSync(path.join(out, "playcanvas_ref.js"), ref);
  fs.writeFileSync(path.join(out, "playcanvas_ref.html"),
    fs.readFileSync(path.join(out, "playcanvas.html"), "utf8").replace("./playcanvas.js", "./playcanvas_ref.js"));
}
// spark_ref: the same Jacobian clamp in Spark's splat vertex shader (use with a large maxPx).
{
  const src = fs.readFileSync(path.join(out, "spark.js"), "utf8");
  const jIn = "vec2 J2 = -(J1 * viewCenter.xy) * invZ;";
  const jOut = "vec2 limJ = 1.3 / abs(vec2(projectionMatrix[0][0], projectionMatrix[1][1])); vec2 J2 = -J1 * clamp(viewCenter.xy * invZ, -limJ, limJ);";
  const ref = src.replace(jIn, jOut);
  sizes.spark_ref_jclamp = ref.includes("limJ");
  fs.writeFileSync(path.join(out, "spark_ref.js"), ref);
  fs.writeFileSync(path.join(out, "spark_ref.html"),
    fs.readFileSync(path.join(out, "spark.html"), "utf8").replace("./spark.js", "./spark_ref.js"));
}
fs.writeFileSync(path.join(out, "bundle-sizes.json"), JSON.stringify(sizes, null, 1));
console.log(JSON.stringify(sizes));
