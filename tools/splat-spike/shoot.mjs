// User intent: capture like-for-like screenshots and fps for the splat spike without any window on the
// user's screen - headless Chromium (GPU) shoots the splat viewer at the hero camera, and the live site's
// GLB viewer at its default (model-camera) view, so Cycles / splat / GLB can be compared side by side.
//
//   node shoot.mjs splat <viewerUrl> <out.png> [--fps]      viewerUrl = .../viewer/index.html?splat=..&views=..
//   node shoot.mjs glb   <runPageUrl> <out.png>
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// Playwright comes from tools/clip-pipeline's install; a worktree without one can point PLAYWRIGHT_FROM
// at the primary checkout's tools/clip-pipeline.
const pwDir = process.env.PLAYWRIGHT_FROM || path.join(here, "..", "clip-pipeline");
const require = createRequire(path.join(pwDir, "package.json"));
const { chromium } = require("playwright");

const [mode, url, out, ...rest] = process.argv.slice(2);
const wantFps = rest.includes("--fps");
// --uncapped: no vsync / frame-rate limit, so fps reflects GPU cost instead of the 60 Hz cap
const uncapped = rest.includes("--uncapped");
const browser = await chromium.launch({
  headless: true,
  args: ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist",
         ...(uncapped ? ["--disable-gpu-vsync", "--disable-frame-rate-limit"] : [])],
});
const result = { mode, url };
try {
  if (mode === "splat") {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1280 } });
    page.on("console", (m) => { if (m.type() === "error") console.error("[page]", m.text()); });
    await page.goto(url);
    await page.waitForFunction(() => window.__spike?.ready === true, null, { timeout: 300_000, polling: 250 });
    await page.waitForTimeout(2500);  // let sorting settle
    if (!uncapped) {  // element screenshots wait on rAF stability, which never settles uncapped
      const canvas = await page.$("canvas");
      await canvas.screenshot({ path: out });
    }
    result.loadMs = await page.evaluate(() => window.__spike.loadMs);
    result.numSplats = await page.evaluate(() => window.__spike.numSplats);
    if (wantFps) {
      // fps while orbiting at 1280x720, a typical desktop viewer size
      // --big: 2560x1440 stress size (a 1440p monitor / a retina laptop's backing store)
      const vp = rest.includes("--big") ? { width: 2560, height: 1440 } : { width: 1280, height: 720 };
      result.fpsViewport = vp;
      const p2 = await browser.newPage({ viewport: vp });
      const u = new URL(url); u.searchParams.delete("size"); u.searchParams.set("spin", "1");
      await p2.goto(u.toString());
      await p2.waitForFunction(() => window.__spike?.ready === true, null, { timeout: 300_000, polling: 250 });
      await p2.waitForTimeout(3000);
      const samples = [];
      for (let i = 0; i < 6; i++) { await p2.waitForTimeout(1000); samples.push(await p2.evaluate(() => window.__spike.fps)); }
      result.fps = samples;
      result.fpsMedian = samples.slice().sort((a, b) => a - b)[3];
    }
  } else if (mode === "glb") {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1400 } });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /3D/ }).first().click();
    await page.waitForSelector("canvas", { timeout: 60_000 });
    // the viewer auto-rotates by default: switch ROTATE off so the shot stays on the model's camera
    const rot = page.getByRole("button", { name: /ROTATE/ }).first();
    await rot.waitFor({ timeout: 60_000 });
    await rot.click();
    await page.waitForLoadState("networkidle", { timeout: 300_000 }).catch(() => {});
    await page.waitForTimeout(8000);
    const canvas = await page.$("canvas");
    await canvas.screenshot({ path: out });
  }
  result.out = out;
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
