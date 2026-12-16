// User intent: the manifest is the record of every framing decision, so its
// resolution rules (and its refusal to render something ambiguous) are pinned.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { outputFiles, clipComplete, groupByTask, usesHook } from "./manifest.mjs";
import { expandManifest, clipFilenameMulti, filenameForClip, clipFilename, sandboxUrl, parseArgs, clipFromArgs } from "./manifest.mjs";

const BASE = {
  defaults: { zoom: 1, formats: ["gif"] },
  sets: {
    "opus5-vs-sol": {
      a: "opus-5/think-medium",
      b: "gpt-5.6-sol/think-medium",
      clips: [
        { task: "robotic-arm" },
        { task: "abandoned-village", b: "gpt-5.6-sol/think-max", zoom: 1.5, why: "foliage sprawls 64u" },
      ],
    },
  },
};

test("PNG override exports only final-render stills and opens without 3D viewers", () => {
  const opts = parseArgs(["--formats", "png"]);
  const clips = expandManifest(BASE, opts);
  assert.ok(clips.every(c => c.formats.length === 1 && c.formats[0] === "png"));
  assert.match(sandboxUrl("http://localhost", clips[0]), /view=2d/);
  assert.deepEqual(clipFromArgs(parseArgs(["--task", "t", "--a", "a", "--b", "b", "--formats", "png,gif"])).formats, ["png", "gif"]);
  assert.throws(() => parseArgs(["--formats", "jpeg"]), /--formats/);
});

test("resolves defaults → set → clip, most specific winning", () => {
  const [arm, village] = expandManifest(BASE);
  assert.equal(arm.zoom, 1);
  assert.equal(arm.b, "gpt-5.6-sol/think-medium");
  assert.equal(village.zoom, 1.5);
  assert.equal(village.b, "gpt-5.6-sol/think-max");
  assert.equal(village.why, "foliage sprawls 64u");
  assert.deepEqual(arm.formats, ["gif"]);
});

test("carries the set name and output directory onto every clip", () => {
  for (const clip of expandManifest(BASE)) {
    assert.equal(clip.set, "opus5-vs-sol");
    assert.equal(clip.outDir, "opus5-vs-sol");
  }
});

test("honours an explicit per-set output directory", () => {
  const m = { ...BASE, sets: { s: { ...BASE.sets["opus5-vs-sol"], out: "launch-teasers" } } };
  assert.equal(expandManifest(m)[0].outDir, "launch-teasers");
});

test("--task and --set narrow the render list", () => {
  assert.equal(expandManifest(BASE, { task: "robotic-arm" }).length, 1);
  assert.equal(expandManifest(BASE, { set: "opus5-vs-sol" }).length, 2);
});

test("a misspelled set name is an error, not an empty render", () => {
  // Silently rendering nothing reads as "done" and is how a set goes stale.
  assert.throws(() => expandManifest(BASE, { set: "opus5-vs-sl" }), /no set named/);
});

test("refuses a clip missing a contestant rather than guessing one", () => {
  const m = { sets: { s: { a: "x/y", clips: [{ task: "t" }] } } };
  assert.throws(() => expandManifest(m), /needs both/);
});

test("refuses a model compared with itself", () => {
  const m = { sets: { s: { a: "x/y", b: "x/y", clips: [{ task: "t" }] } } };
  assert.throws(() => expandManifest(m), /with itself/);
});

test("refuses nonsense zoom, framing and format values", () => {
  const mk = (clip) => ({ sets: { s: { a: "x/y", b: "p/q", clips: [{ task: "t", ...clip }] } } });
  assert.throws(() => expandManifest(mk({ zoom: 0 })), /non-positive zoom/);
  assert.throws(() => expandManifest(mk({ framing: "orbit" })), /unknown framing/);
  assert.throws(() => expandManifest(mk({ formats: ["avi"] })), /unknown format/);
  assert.throws(() => expandManifest(mk({ formats: [] })), /no formats/);
});

test("refuses an empty manifest instead of exporting nothing", () => {
  assert.throws(() => expandManifest({ sets: {} }), /no `sets`/);
  assert.throws(() => expandManifest(null), /empty or not a mapping/);
});

const FOUR = ["a/x", "b/y", "c/z", "d/w"];

test("a clip may list 4 models instead of a/b", () => {
  const m = { sets: { s: { out: "o/fourway", clips: [{ task: "t", models: FOUR, formats: ["gif", "png"] }] } } };
  const [c] = expandManifest(m);
  assert.deepEqual(c.models, FOUR);
  assert.equal(c.outDir, "o/fourway");
  assert.equal(
    filenameForClip(c, "gif"),
    "blenderbench__t__a-x-vs-b-y-vs-c-z-vs-d-w.gif",
  );
  assert.equal(expandManifest(BASE)[0].models, null);
  assert.equal(filenameForClip(expandManifest(BASE)[0], "gif"), "blenderbench__robotic-arm__opus-5-think-medium-vs-gpt-5.6-sol-think-medium.gif");
  assert.equal(clipFilenameMulti("t", FOUR, "png"), "blenderbench__t__a-x-vs-b-y-vs-c-z-vs-d-w.png");
});

test("multi-way models must be 3 to 5 distinct slugs", () => {
  const mk = (clip) => ({ sets: { s: { clips: [{ task: "t", ...clip }] } } });
  assert.throws(() => expandManifest(mk({ models: FOUR.slice(0, 2) })), /exactly 3, 4 or 5/);
  assert.equal(expandManifest(mk({ models: FOUR.slice(0, 3) }))[0].models.length, 3, "3-way is valid");
  assert.throws(() => expandManifest(mk({ models: [...FOUR, "e/v", "f/u"] })), /exactly 3, 4 or 5/);
  assert.throws(() => expandManifest(mk({ models: [...FOUR.slice(0, 4), FOUR[0]] })), /duplicate/);
  assert.equal(expandManifest(mk({ models: [...FOUR, "e/v"] }))[0].models.length, 5, "5-way is valid");
  assert.throws(() => expandManifest(mk({ models: ["a/x", "a/x", "c/z", "d/w"] })), /duplicate/);
  assert.throws(() => expandManifest(mk({ models: FOUR, a: "a/x" })), /both `models`/);
  assert.throws(() => expandManifest(mk({ models: FOUR, formats: ["webm"] })), /not webm/);
});

test("set-level models apply unless a clip names a/b; --formats narrows 4-way clips to gif/png", () => {
  const m = { sets: { s: { models: FOUR, formats: ["gif"], clips: [{ task: "t" }, { task: "u", a: "p/q", b: "r/s" }] } } };
  const [four, pair] = expandManifest(m);
  assert.deepEqual(four.models, FOUR);
  assert.equal(pair.models, null);
  assert.equal(pair.a, "p/q");
  const narrowed = expandManifest(m, { formats: ["webm"] });
  assert.equal(narrowed.length, 1, "a webm-only override skips the 4-way clip");
  assert.equal(narrowed[0].task, "u");
  assert.match(sandboxUrl("http://x", four), /sandbox\?task=t&view=both$/);
});

test("default formats are mp4 + png", () => {
  const m = { sets: { s: { a: "x/y", b: "p/q", clips: [{ task: "t" }] } } };
  assert.deepEqual(expandManifest(m)[0].formats, ["mp4", "png"]);
  assert.deepEqual(expandManifest(m, { formats: ["gif"] })[0].formats, ["gif"]);
  assert.deepEqual(clipFromArgs(parseArgs(["--task", "t", "--a", "a", "--b", "b"])).formats, ["mp4"]);
  assert.throws(() => parseArgs(["--formats", "avi"]), /mp4/);
});

test("the shipped manifest renders the Reddit pack as mp4 + png with no gif", () => {
  const text = readFileSync(new URL("../../comparisons/comparisons.yaml", import.meta.url), "utf8");
  const clips = expandManifest(parseYaml(text)).filter((c) => c.set.startsWith("reddit-"));
  assert.ok(clips.length > 0);
  for (const c of clips) assert.ok(!c.formats.includes("gif"), `${c.set}/${c.task} still asks for gif`);
  const multi = clips.filter((c) => c.models);
  assert.ok(multi.length > 0);
  for (const c of multi) assert.ok(c.why, `${c.set}/${c.task} has no why`);
});

test("--missing skips a clip only when every output file exists", () => {
  const [c] = expandManifest({ sets: { s: { a: "x/y", b: "p/q", clips: [{ task: "t", formats: ["mp4", "png"] }] } } });
  const names = outputFiles(c).map(([, n]) => n);
  assert.equal(names.length, 2);
  assert.equal(clipComplete(c, () => true), true);
  assert.equal(clipComplete(c, (n) => n === names[0]), false);
  assert.equal(clipComplete(c, () => false), false);
  assert.equal(parseArgs(["--missing", "--concurrency", "3", "--software"]).concurrency, 3);
  assert.throws(() => parseArgs(["--concurrency", "0"]), /concurrency/);
});

test("clips group by task in first-seen order and route to the hook unless pure webm", () => {
  const m = { sets: { s: { a: "x/y", b: "p/q", clips: [{ task: "u" }, { task: "t" }, { task: "u", formats: ["webm"] }] } } };
  const clips = expandManifest(m);
  const groups = groupByTask(clips);
  assert.deepEqual(groups.map((g) => [g.task, g.clips.length]), [["u", 2], ["t", 1]]);
  assert.equal(usesHook(clips[0]), true);
  assert.equal(usesHook(clips[2]), false);
});

test("filenames match what the web exporter downloads", () => {
  assert.equal(
    clipFilename("robotic-arm", "opus-5/think-medium", "gpt-5.6-sol/think-medium", "gif"),
    "blenderbench__robotic-arm__opus-5-think-medium-vs-gpt-5.6-sol-think-medium.gif",
  );
});

test("sandbox URL round-trips the framing so a clip is reachable by link", () => {
  const [, village] = expandManifest(BASE);
  const url = sandboxUrl("http://127.0.0.1:3000", village);
  assert.match(url, /task=abandoned-village/);
  assert.match(url, /zoom=1\.5/);
  assert.match(url, /who=opus-5%2Fthink-medium,gpt-5\.6-sol%2Fthink-max/);
  assert.ok(!url.includes("framing="), "subject framing is the default and stays out of the URL");
  assert.match(sandboxUrl("http://x", { ...village, framing: "turntable" }), /framing=turntable/);
});

test("parses the flags the dialog's copyable command emits", () => {
  // The literal below is what apps/web/lib/clipLayout.ts:clipReproCommand builds
  // (pinned by clipLayout.test.ts). The dialog invites you to copy and run it, so
  // the two must not drift.
  const copied = "npm run clips -- --task robotic-arm --a opus-5/think-medium --b gpt-5.6-sol/think-medium";
  assert.doesNotThrow(() => parseArgs(copied.split(" ").slice(4)));

  const opts = parseArgs(["--task", "robotic-arm", "--a", "opus-5/think-medium", "--b", "p/q", "--zoom", "1.5"]);
  assert.equal(opts.task, "robotic-arm");
  assert.equal(opts.zoom, 1.5);
  const clip = clipFromArgs(opts);
  assert.equal(clip.set, "adhoc");
  assert.equal(clip.zoom, 1.5);
});

test("rejects unknown flags and bad numbers rather than running the wrong export", () => {
  assert.throws(() => parseArgs(["--zooom", "2"]), /unknown argument/);
  assert.throws(() => parseArgs(["--zoom"]), /needs a value/);
  assert.throws(() => parseArgs(["--zoom", "0"]), /positive/);
  assert.throws(() => parseArgs(["--zooms", "1,-2"]), /positive/);
});

test("falls back to the manifest when the flags don't fully specify a clip", () => {
  assert.equal(clipFromArgs(parseArgs(["--task", "robotic-arm"])), null);
});

test("non-PNG clips pin an explicit view so AUTO never changes what the pipeline captures", () => {
  const clip = { task: "t", a: "a", b: "b", zoom: 1, formats: ["gif"] };
  assert.match(sandboxUrl("http://localhost", clip), /view=both/);
  assert.match(sandboxUrl("http://localhost", { task: "t", models: ["a", "b", "c", "d"], formats: ["gif"] }), /view=both/);
});
