#!/usr/bin/env node
// User intent: one command that reproduces every published comparison clip from a
// committed manifest, so framing decisions survive the session that made them.
// Drives the real /sandbox exporter in a headless browser rather than
// reimplementing it — a clip must be the same pixels the site would produce.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  expandManifest, clipFilename, filenameForClip, sandboxUrl, parseArgs, clipFromArgs,
  outputFiles, clipComplete, groupByTask, usesHook, FFMPEG_FORMATS,
} from "./manifest.mjs";
import { checkFfmpeg, FrameEncoders } from "./ffmpeg.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const WEB = path.join(REPO, "apps", "web");
const COMPARISONS = path.join(REPO, "comparisons");
const MANIFEST = path.join(COMPARISONS, "comparisons.yaml");
const DEFAULT_BASE = "http://127.0.0.1:3000";
// A full-resolution GIF encode is minutes of real work per clip.
const EXPORT_TIMEOUT_MS = 15 * 60_000;
const CONTACT_SHEET_ZOOMS = [1, 1.25, 1.5, 2];

const HELP = `
Export the comparison clips described by comparisons/comparisons.yaml.

  npm run clips                                  every clip in the manifest
  npm run clips -- --set opus5-vs-sol            one set
  npm run clips -- --task robotic-arm            one scene, across sets
  npm run clips -- --dry-run                     list what would render, render nothing
  npm run clips -- --formats png                 export final-render PNGs only
  npm run clips -- --contact-sheet --task X      one PNG per candidate zoom, no encode

  --a <slug> --b <slug> [--zoom N]   render a matchup that is not in the manifest yet
  --zooms 1,1.5,2                    which zooms the contact sheet tries
  --base-url http://host:3000        use a server that is already running
  --missing                          skip clips whose output files all exist already
  --concurrency N                    render N tasks in parallel (default 1)
  --software                         SwiftShader instead of the GPU (ANGLE/D3D11)

Formats: mp4 (default motion; ffmpeg from deterministic frames), png (final
renders), gif (ffmpeg, 12 fps), webm (legacy, 2-way only). Needs ffmpeg on PATH.
4- and 5-way clips list "models:" in the manifest.

Contestant slugs are the canonical form the site uses ("opus-5/think-medium"),
not run-directory names. A wrong slug fails loudly with the list of valid ones.

Runs need a runs/ directory: set BENCH_RUNS_DIR when working from a worktree,
which has no runs of its own.
`.trim();

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    fail(`${err.message}\n\n${HELP}`);
  }
  if (opts.help) return console.log(HELP);

  const baseUrl = opts.baseUrl ?? DEFAULT_BASE;
  let clips = resolveClips(opts);
  if (!clips.length) fail("nothing matched those filters — try --dry-run to see the manifest");
  if (opts.missing) {
    const before = clips.length;
    clips = clips.filter((c) => !clipComplete(c, (name) => fs.existsSync(path.join(COMPARISONS, c.outDir, name))));
    console.log(`--missing: ${before - clips.length} of ${before} clip(s) already complete, skipped.`);
    if (!clips.length) return console.log("Nothing to render.");
  }

  if (opts.dryRun) {
    console.log(`${clips.length} clip(s):\n`);
    for (const c of clips) {
      const files = c.formats.map((f) => path.join("comparisons", c.outDir, filenameForClip(c, f)));
      console.log(`  [${c.set}] ${c.task}  ${(c.models ?? [c.a, c.b]).join("  vs  ")}   zoom ${c.zoom}× ${c.framing}`);
      if (c.why) console.log(`      why: ${c.why}`);
      for (const f of files) console.log(`      → ${f}`);
      console.log(`      ${sandboxUrl(baseUrl, c)}`);
    }
    return;
  }

  if (!opts.contactSheet && clips.some((c) => c.formats.some((f) => FFMPEG_FORMATS.includes(f)))) {
    try {
      checkFfmpeg();
    } catch (err) {
      fail(err.message);
    }
  }

  const { chromium } = await loadPlaywright();
  const server = opts.baseUrl ? null : await ensureServer(baseUrl);
  const browser = await chromium.launch({
    headless: true,
    // The exporter is WebGL. Default to the real GPU through ANGLE/D3D11 (much
    // faster); --software falls back to the SwiftShader rasterizer.
    args: opts.software
      ? ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
      : ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist"],
  });

  const started = Date.now();
  const total = clips.length;
  const ctx = { browser, baseUrl, opts, failures: 0, done: 0, total, rendererLogged: false };
  try {
    // One page per task serves all of that task's clips; N tasks run in parallel.
    const queue = groupByTask(clips);
    const workers = Array.from({ length: Math.min(opts.concurrency, queue.length) }, async () => {
      for (let g = queue.shift(); g; g = queue.shift()) await renderTask(ctx, g);
    });
    await Promise.all(workers);
  } finally {
    await browser.close();
    server?.stop();
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (ctx.failures) fail(`${ctx.failures} of ${total} clip(s) failed (${secs}s total)`);
  console.log(`\nDone — ${total} clip(s) in comparisons/ (${secs}s total)`);
}

/** Render every clip of one task, reusing one hook page for all of them. */
async function renderTask(ctx, { task, clips }) {
  const { browser, baseUrl, opts } = ctx;
  let taskPage = null; // { page, available }, opened lazily
  try {
    for (const clip of clips) {
      const label = `[${++ctx.done}/${ctx.total}] ${clip.set}/${clip.task}`;
      const t0 = Date.now();
      try {
        if (opts.contactSheet) await renderContactSheet(browser, baseUrl, clip, opts.zooms ?? CONTACT_SHEET_ZOOMS, label);
        else if (usesHook(clip)) {
          taskPage ??= await openTaskPage(ctx, task, clips.every((c) => c.formats.every((f) => f === "png")));
          await renderViaHook(taskPage, clip, label);
          // Legacy webm (2-way only) still comes from the site's EXPORT CLIP dialog.
          if (clip.formats.includes("webm")) await renderClip(browser, baseUrl, { ...clip, formats: ["webm"] }, label);
        } else await renderClip(browser, baseUrl, clip, label);
        console.log(`    ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      } catch (err) {
        ctx.failures++;
        console.error(`${label} FAILED after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${err.message.split("\n")[0]}`);
      }
    }
  } finally {
    await taskPage?.page.close();
  }
}

/**
 * Open the task's /sandbox page once, wait for the automation hook and collect the
 * contestant slugs the page offers (each clip is validated against them).
 */
async function openTaskPage(ctx, task, allPng) {
  const { browser, baseUrl } = ctx;
  const page = await browser.newPage({ viewport: { width: 1600, height: 1200 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e.message ?? e).split("\n")[0]));
  await page.goto(`${baseUrl}/sandbox?task=${encodeURIComponent(task)}${allPng ? "&view=2d" : "&view=both"}`, {
    waitUntil: "networkidle",
    timeout: 120_000,
  });
  const available = await page.evaluate(() =>
    [...new Set([...document.querySelectorAll("select option")].map((o) => o.value).filter(Boolean))],
  );
  try {
    await page.waitForFunction(() => window.__benchClip?.ready === true, null, { timeout: 60_000 });
  } catch {
    await page.close();
    throw new Error(hookMissingMessage(baseUrl, pageErrors));
  }
  if (!ctx.rendererLogged) {
    ctx.rendererLogged = true;
    const gl = await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl");
      const ext = gl?.getExtension("WEBGL_debug_renderer_info");
      return gl && ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "(no WebGL)";
    });
    console.log(`WebGL renderer: ${gl}${/swiftshader/i.test(gl) && !ctx.opts.software ? "  <- software! GPU flags did not take effect" : ""}\n`);
  }
  return { page, available };
}

function hookMissingMessage(baseUrl, pageErrors) {
  return (
    `${baseUrl} never exposed the clip-automation hook.` +
    (pageErrors.length
      ? ` The page itself is erroring: ${pageErrors[0]}. If that is a missing .next-dev file, ` +
        `stop the server, move apps/web/.next-dev aside, and rerun.`
      : ` It is probably serving a checkout without components/ClipAutomation.tsx, ` +
        `or a production build. Stop that server and rerun.`)
  );
}

const writeDataUrl = (file, dataUrl) => fs.writeFileSync(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));

/**
 * Render a clip through the page hook: PNG stills via exportClip, mp4/gif by
 * pulling deterministic frames (frame i at t = i/N) and piping them into ffmpeg.
 * Output goes to a `.part` name first so a failed run never leaves a file that
 * `--missing` would mistake for a finished clip.
 */
async function renderViaHook({ page, available }, clip, label) {
  const models = clip.models ?? [clip.a, clip.b];
  console.log(`${label} — ${models.join(" | ")}, zoom ${clip.zoom}× ${clip.framing} [${clip.formats.join(", ")}]`);
  const missing = models.filter((m) => !available.includes(m));
  if (missing.length) throw new Error(`no contestant ${missing.map((m) => `"${m}"`).join(", ")} ran ${clip.task}. Available: ${available.join(", ") || "(none)"}`);
  const outDir = path.join(COMPARISONS, clip.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const spec = { task: clip.task, models, framing: clip.framing, zoom: clip.zoom };
  const report = (file) => console.log(`    → ${path.relative(REPO, file)} (${(fs.statSync(file).size / 1e6).toFixed(1)} MB)`);

  for (const [format, name] of outputFiles(clip)) {
    if (format !== "png") continue;
    const dest = path.join(outDir, name);
    writeDataUrl(dest, await page.evaluate(([s]) => window.__benchClip.exportClip(s, "png"), [spec]));
    report(dest);
  }

  const motion = outputFiles(clip).filter(([f]) => FFMPEG_FORMATS.includes(f));
  if (!motion.length) return;
  const begin = await page.evaluate(([s]) => window.__benchClip.beginClip(s), [spec]);
  console.log(`    ${begin.frames} frames, ${begin.durationSec.toFixed(1)}s @ ${begin.fps} fps, ${begin.width}x${begin.height}`);
  const targets = motion.map(([format, name]) => {
    const dest = path.join(outDir, name);
    return { format, dest, part: dest.replace(/(\.[^.]+)$/, ".part$1") };
  });
  const enc = new FrameEncoders(targets.map((t) => ({ format: t.format, path: t.part })), { fps: begin.fps, frameFormat: "jpeg" });
  try {
    for (let i = 0; i < begin.frames; i++) {
      const dataUrl = await page.evaluate(([n]) => window.__benchClip.clipFrame(n, "jpeg", 0.92), [i]);
      await enc.write(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
      if ((i + 1) % 90 === 0) console.log(`    frame ${i + 1}/${begin.frames}`);
    }
    await enc.finish();
  } catch (err) {
    enc.abort();
    for (const t of targets) fs.rmSync(t.part, { force: true });
    throw err;
  } finally {
    await page.evaluate(() => window.__benchClip.endClip());
  }
  for (const t of targets) {
    fs.renameSync(t.part, t.dest);
    report(t.dest);
  }
}

/** Manifest clips, or a single ad-hoc clip when --task/--a/--b fully specify one. */
function resolveClips(opts) {
  const adhoc = clipFromArgs(opts);
  if (adhoc) return [adhoc];
  if (!fs.existsSync(MANIFEST)) fail(`no manifest at ${path.relative(REPO, MANIFEST)} (and no --task/--a/--b given)`);
  let manifest;
  try {
    manifest = parseYaml(fs.readFileSync(MANIFEST, "utf8"));
  } catch (err) {
    fail(`comparisons.yaml is not valid YAML: ${err.message}`);
  }
  try {
    const clips = expandManifest(manifest, { set: opts.set, task: opts.task, formats: opts.formats });
    return opts.zoom ? clips.map((c) => ({ ...c, zoom: opts.zoom })) : clips;
  } catch (err) {
    fail(`comparisons.yaml: ${err.message}`);
  }
}

/* --------------------------------- browser ---------------------------------- */

/**
 * Open /sandbox on a matchup, with both contestant slugs validated against the
 * scene's own picker first. A slug that does not exist otherwise surfaces much
 * later as a disabled EXPORT button, which reads like a broken page.
 */
async function openMatchup(browser, baseUrl, clip) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1200 }, acceptDownloads: true });
  // Kept so a missing hook can name the real cause. A dev server with a
  // half-written .next-dev serves a 500 and looks identical to a stale checkout
  // from the outside; the page error is the only thing that tells them apart.
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e.message ?? e).split("\n")[0]));
  await page.goto(`${baseUrl}/sandbox?task=${encodeURIComponent(clip.task)}${clip.formats.every(f => f === "png") ? "&view=2d" : "&view=both"}`, {
    waitUntil: "networkidle",
    timeout: 120_000,
  });
  const available = await page.evaluate(() =>
    [...new Set([...document.querySelectorAll("select option")].map((o) => o.value).filter(Boolean))],
  );
  for (const slug of clip.models ?? [clip.a, clip.b]) {
    if (!available.includes(slug)) {
      await page.close();
      throw new Error(`no contestant "${slug}" ran ${clip.task}. Available: ${available.join(", ") || "(none)"}`);
    }
  }
  // A 4-way clip has no pair to preselect; the hook is already on the task page.
  if (!clip.models) await page.goto(sandboxUrl(baseUrl, clip), { waitUntil: "networkidle", timeout: 120_000 });
  try {
    await page.waitForFunction(() => window.__benchClip?.ready === true, null, { timeout: 60_000 });
  } catch {
    await page.close();
    // Two causes, and a bare timeout points at neither: a dev server from a
    // DIFFERENT checkout (loads fine, just predates the hook), or a corrupt
    // .next-dev serving 500s. The page errors separate them.
    throw new Error(
      `${baseUrl} never exposed the clip-automation hook.` +
        (pageErrors.length
          ? ` The page itself is erroring: ${pageErrors[0]}. If that is a missing .next-dev file, ` +
            `stop the server, move apps/web/.next-dev aside, and rerun.`
          : ` It is probably serving a checkout without components/ClipAutomation.tsx, ` +
            `or a production build. Stop that server and rerun.`),
    );
  }
  // Live panes load progressively (proxy first); never read their view until full, and
  // say which pane failed instead of waiting out the timeout.
  try {
    await page.waitForFunction(
      () => window.__benchClip?.scenesFull?.() !== false || window.__benchClip?.sceneFailure?.() != null,
      null,
      { timeout: 180_000 },
    );
  } catch {
    await page.close();
    throw new Error(`${baseUrl}: the 3D panes did not reach the full scene within 180 s (still loading).`);
  }
  const failure = await page.evaluate(() => window.__benchClip?.sceneFailure?.() ?? null);
  if (failure) {
    await page.close();
    throw new Error(
      `${baseUrl}: a 3D pane failed to load its full scene (${failure}); the clip would not show the real scene.`,
    );
  }
  return page;
}

/** Render one clip through the real EXPORT CLIP dialog and save what it downloads. */
async function renderClip(browser, baseUrl, clip, label) {
  console.log(`${label} — ${clip.a} vs ${clip.b}, zoom ${clip.zoom}× ${clip.framing}`);
  const page = await openMatchup(browser, baseUrl, clip);
  try {
    await page.getByRole("button", { name: /EXPORT (CLIP|COMPARISON)/i }).first().click();
    await page.waitForSelector(".clip-win", { timeout: 15_000 });

    for (const [format, selector] of [["webm", "WebM video"], ["gif", "Animated GIF"], ["png", "Final renders PNG"]]) {
      const input = page.locator(".clip-check", { hasText: selector }).locator("input");
      const want = clip.formats.includes(format);
      if ((await input.isChecked()) !== want) await input.setChecked(want);
    }

    if (clip.framing === "subject" && clip.formats.some(f => f !== "png")) {
      const zoomBtn = page.locator(".clip-zoom button", { hasText: new RegExp(`^${clip.zoom}×$`) });
      if (await zoomBtn.count()) await zoomBtn.first().click();
      else if (clip.zoom !== 1) throw new Error(`no ${clip.zoom}× button in the dialog — add it or use a listed zoom`);
    }

    // Exactly this scene, so a manifest entry never drags the whole batch along.
    const rows = page.locator(".clip-list .clip-check");
    for (let i = 0; i < (await rows.count()); i++) {
      const row = rows.nth(i);
      const isCurrent = (await row.textContent())?.includes("current");
      await row.locator("input").setChecked(Boolean(isCurrent));
    }

    const outDir = path.join(COMPARISONS, clip.outDir);
    fs.mkdirSync(outDir, { recursive: true });
    const downloads = [];
    page.on("download", (d) => downloads.push(d));
    await page.locator(".clip-actions .clip-go").click();
    await page.waitForFunction(
      () => document.querySelector(".clip-note.ok, .clip-note.err") !== null,
      null,
      { timeout: EXPORT_TIMEOUT_MS },
    );
    const err = await page.locator(".clip-note.err").textContent().catch(() => null);
    if (err) throw new Error(err);

    // The dialog reports success as soon as it has triggered the downloads, which
    // is not quite when the browser has handed them over. Give the last one a
    // moment rather than declaring "no file" on a few hundred ms of lag.
    const deadline = Date.now() + 30_000;
    while (downloads.length < clip.formats.length && Date.now() < deadline) {
      await page.waitForTimeout(250);
    }

    for (const download of downloads) {
      const dest = path.join(outDir, download.suggestedFilename());
      await download.saveAs(dest);
      console.log(`    → ${path.relative(REPO, dest)} (${(fs.statSync(dest).size / 1e6).toFixed(1)} MB)`);
    }
    if (!downloads.length) throw new Error("the dialog reported success but produced no file");
  } finally {
    await page.close();
  }
}

/**
 * One PNG showing the same frame at each candidate zoom, side by side. Composed
 * in the page (where the exporter and a canvas already live) so this stays a
 * dependency-free script. No encoding — seconds, not minutes.
 */
async function renderContactSheet(browser, baseUrl, clip, zooms, label) {
  if (clip.models) throw new Error("contact sheets are 2-way only; a 4-way clip has no contact sheet");
  console.log(`${label} — contact sheet at ${zooms.map((z) => `${z}×`).join(", ")}`);
  const page = await openMatchup(browser, baseUrl, clip);
  try {
    const dataUrl = await page.evaluate(
      ([spec, zoomList]) => window.__benchClip.contactSheet(spec, zoomList),
      [{ task: clip.task, a: clip.a, b: clip.b, framing: clip.framing }, zooms],
    );
    const outDir = path.join(COMPARISONS, clip.outDir);
    fs.mkdirSync(outDir, { recursive: true });
    // Named by matchup as well as scene: two pairs compared on the same task
    // would otherwise overwrite each other's sheet.
    const pair = clipFilename(clip.task, clip.a, clip.b, "png").replace(/^blenderbench__|\.png$/g, "");
    const dest = path.join(outDir, `contact-sheet__${pair}__${zooms.join("-")}x.png`);
    fs.writeFileSync(dest, Buffer.from(dataUrl.split(",")[1], "base64"));
    console.log(`    → ${path.relative(REPO, dest)}`);
    console.log(`    pick a zoom, then record it in comparisons/comparisons.yaml`);
  } finally {
    await page.close();
  }
}

/* ---------------------------------- plumbing -------------------------------- */

async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    fail(
      "playwright is not installed for this tool.\n" +
        "  npm install --prefix tools/clip-pipeline\n" +
        "  npx playwright install chromium",
    );
  }
}

/**
 * Reuse a dev server if one is already up, otherwise start one and stop it after.
 * Starting it here is the difference between "run one command" and "remember to
 * start the site first" — which is exactly the friction this pipeline exists to
 * remove.
 */
async function ensureServer(baseUrl) {
  if (await probe(baseUrl)) {
    console.log(`Using the dev server already on ${baseUrl}`);
    return null;
  }
  console.log(`Starting the web dev server (${baseUrl})…`);
  const child = spawn("npm", ["run", "dev"], {
    cwd: WEB,
    windowsHide: true,
    shell: true,
    stdio: "ignore",
    // Own process group on POSIX so killTree can signal the whole tree; on Windows
    // that flag would spawn a visible console, and taskkill /T handles it instead.
    detached: process.platform !== "win32",
  });
  const stop = () => killTree(child);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("the dev server exited before it came up — run `npm run dev` in apps/web to see why");
    if (await probe(baseUrl)) {
      console.log("Dev server ready.\n");
      return { stop };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  stop();
  throw new Error(`the dev server did not answer on ${baseUrl} within 120s`);
}

/**
 * Kill the dev server AND its children.
 *
 * `npm run dev` is a wrapper: killing it on Windows orphans the `next dev` process
 * that actually holds the port, and the next run then silently reuses a server
 * from whatever checkout started it — which looks like the exporter is broken
 * rather than like a stale process. Kill the whole tree.
 */
function killTree(child) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    // Synchronously: an async taskkill loses the race with our own exit and the
    // server survives, holding the port for the next run.
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  }
}

async function probe(baseUrl) {
  try {
    const res = await fetch(baseUrl, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

function fail(message) {
  console.error(`\n${message}\n`);
  process.exit(1);
}

await main();
