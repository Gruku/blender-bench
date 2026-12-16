// User intent: prove a shareable splat HTML (bench splat-share) really draws something: open it in headless Chromium
// from file://, wait for the splat to stream in, screenshot, and fail when the picture is blank. CPU rasterizer by
// default (SwiftShader), so it never touches the GPU other jobs use. Run from tools/clip-pipeline (its Playwright).
// It also fails when the page asks the network for anything (it must work offline), and when the Blender-Bench bar
// (orbit/fly/reset buttons) does not drive the viewer, or the viewer's help panel starts open.
// usage: node check-splat-html.mjs <file.html> <out.png> [--wait-s 60] [--size 1280x720] [--gpu] [--logs]
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const flag = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const [html, out] = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--") && a !== "--gpu"));
if (!html || !out) {
  console.error("usage: node check-splat-html.mjs <file.html> <out.png> [--wait-s 60] [--size 1280x720] [--gpu]");
  process.exit(2);
}
const waitS = Number(flag("--wait-s", "60"));
const [w, h] = flag("--size", "1280x720").split("x").map(Number);

const browser = await chromium.launch({
  headless: true,
  args: args.includes("--gpu")
    ? ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist"]
    : ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({ viewport: { width: w, height: h } });
const logs = [];
page.on("console", (m) => logs.push(m.text()));
page.on("pageerror", (e) => logs.push("PAGEERROR " + e.message));
const external = [];
page.on("request", (r) => {
  if (!/^(data|blob|file|about):/.test(r.url())) external.push(r.url().slice(0, 120));
});
await page.goto(pathToFileURL(resolve(html)).href + "?webgl", { waitUntil: "load" });

// Wait until two screenshots in a row are alike and not blank, or the budget runs out.
const stats = async (buf) =>
  page.evaluate(async (b64) => {
    const img = new Image();
    img.src = "data:image/png;base64," + b64;
    await img.decode();
    const c = new OffscreenCanvas(img.width, img.height);
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, img.width, img.height).data;
    let n = 0, s = 0, s2 = 0;
    const seen = new Set();
    for (let i = 0; i < d.length; i += 16) {
      const l = (d[i] + d[i + 1] + d[i + 2]) / 3;
      n++; s += l; s2 += l * l;
      seen.add((d[i] >> 3) << 10 | (d[i + 1] >> 3) << 5 | (d[i + 2] >> 3));
    }
    const mean = s / n;
    return { mean, std: Math.sqrt(Math.max(0, s2 / n - mean * mean)), colors: seen.size };
  }, buf.toString("base64"));

let last = null, st = null, buf = null;
const t0 = Date.now();
while ((Date.now() - t0) / 1000 < waitS) {
  await page.waitForTimeout(4000);
  buf = await page.screenshot();
  st = await stats(buf);
  if (last && st.colors > 200 && st.std > 8 && Math.abs(st.mean - last.mean) < 0.5) break;
  last = st;
}
writeFileSync(out, buf);
// The viewer's keyboard-help panel must start closed (it covers the scene, most on a phone).
const helpOpen = await page.evaluate(() => { const h = document.querySelector(".sse-controlsHint"); return !!h && !h.classList.contains("sse-hidden") && h.getBoundingClientRect().width > 0; });
// The bar: FLY presses itself (the viewer switched mode; it starts in neither while the viewer's idle animation is
// paused), ORBIT puts it back, RESET VIEW does not throw.
const pressed = (id) => page.evaluate((i) => document.getElementById(i)?.getAttribute("aria-pressed"), id);
let bar = null;
if (await page.$("#bb-fly")) {
  const before = { orbit: await pressed("bb-orbit"), fly: await pressed("bb-fly") };
  await page.click("#bb-fly");
  await page.waitForTimeout(500);
  const afterFly = { orbit: await pressed("bb-orbit"), fly: await pressed("bb-fly") };
  await page.click("#bb-orbit");
  await page.waitForTimeout(500);
  const afterOrbit = { orbit: await pressed("bb-orbit"), fly: await pressed("bb-fly") };
  await page.click("#bb-reset");
  bar = { before, afterFly, afterOrbit, works: afterFly.fly === "true" && afterFly.orbit === "false" && afterOrbit.orbit === "true" && afterOrbit.fly === "false" };
}
await browser.close();
const ok = st.colors > 200 && st.std > 8 && external.length === 0 && (bar === null || bar.works) && !helpOpen;
console.log(JSON.stringify({ ok, ...st, external, bar, helpOpen, seconds: Math.round((Date.now() - t0) / 1000), screenshot: out, errors: logs.filter((l) => /error/i.test(l)).slice(0, 5), ...(args.includes("--logs") ? { logs: logs.slice(0, 40) } : {}) }));
process.exit(ok ? 0 : 1);
