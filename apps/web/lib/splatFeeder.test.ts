// User intent: only runs that live solely on this PC and lack a splat are sent, only while the runner's passive
// splatting is on and the switch is on, and a broken link stops the pass instead of hammering every run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SplatFeeder, feedCandidates, type FeederDeps } from "./splatFeeder";
import { writeRecord, type SyncRecord } from "./runSync";

vi.mock("server-only", () => ({}));

let runs: string;
const NOW = Date.now() + 60 * 60_000;

function makeRun(id: string, over: Record<string, unknown> = {}, blend = true) {
  const dir = path.join(runs, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "metrics.json"), JSON.stringify({ status: "ok", task: "t", ...over }));
  if (blend) fs.writeFileSync(path.join(dir, "scene.blend"), "b");
  return dir;
}

beforeEach(() => { runs = fs.mkdtempSync(path.join(os.tmpdir(), "splat-feed-")); });
afterEach(() => { fs.rmSync(runs, { recursive: true, force: true }); });

const ids = ["t__m__r1__20261201-000000", "t__m__r1__20261203-000000", "t__m__r1__20261202-000000"];

function feeder(over: Partial<FeederDeps> = {}) {
  const sent: string[] = [];
  const deps: FeederDeps = {
    runsDir: () => runs,
    settingsFile: () => path.join(runs, "_feed.json"),
    loadRunner: (id) => ({ id, name: id, connection: { url: "https://hub.example/hub/r/a", token: "x" } }) as never,
    passiveOn: async () => true,
    localJobs: async () => new Set<string>(),
    seed: async (_runner, id) => { sent.push(id); },
    claimed: () => new Set<string>(),
    mayAct: () => true,
    now: () => NOW,
    ...over,
  };
  return { f: new SplatFeeder(deps), sent };
}

describe("feedCandidates", () => {
  it("takes finished runs with a scene and no splat that no runner holds, newest first", () => {
    for (const id of ids) makeRun(id);
    makeRun("t__failed__r1__20261204-000000", { status: "error" });
    makeRun("t__noblend__r1__20261204-000000", {}, false);
    makeRun("t__variant__r1__20261204-000000", { task: "t~animate" });
    fs.mkdirSync(path.join(makeRun("t__started__r1__20261204-000000"), "splat"));
    makeRun("t__theirs__r1__20261204-000000");
    writeRecord(runs, "t__theirs__r1__20261204-000000", { runner_id: "a" } as SyncRecord);
    expect(feedCandidates(runs, NOW)).toEqual([ids[1], ids[2], ids[0]]);
    // Just written: its post-steps may still be at work.
    expect(feedCandidates(runs, Date.now())).toEqual([]);
  });
});

describe("SplatFeeder", () => {
  it("sends nothing until switched on, then everything except runs busy on this PC", async () => {
    for (const id of ids) makeRun(id);
    const { f, sent } = feeder({ localJobs: async () => new Set([ids[2]]) });
    await f.tick();
    expect(sent).toEqual([]);
    expect(f.status(["a"]).runners[0]).toMatchObject({ enabled: false, state: "off", left: 3 });
    f.setEnabled("a", true);
    await f.tick();
    expect(sent).toEqual([ids[1], ids[0]]);
    expect(f.status(["a"]).runners[0]).toMatchObject({ enabled: true, sent: 2 });
  });

  it("rechecks each run right before its upload: splatted, queued or claimed since the pass began", async () => {
    const more = [...ids, "t__m__r1__20261130-000000"];
    for (const id of more) makeRun(id);
    const busy = new Set<string>();
    const claimed = new Set<string>();
    const sent: string[] = [];
    const { f } = feeder({
      localJobs: async () => busy,
      claimed: () => claimed,
      seed: async (_r, id) => {
        sent.push(id);
        // While the first one uploads, things happen to the others.
        fs.mkdirSync(path.join(runs, ids[2], "splat"), { recursive: true });
        busy.add(ids[0]);
        claimed.add(more[3]);
      },
    });
    f.setEnabled("a", true);
    await f.tick();
    expect(sent).toEqual([ids[1]]);
  });

  it("leaves the sending to the server that holds the run-sync lock", async () => {
    makeRun(ids[0]);
    const { f, sent } = feeder({ mayAct: () => false });
    f.setEnabled("a", true);
    await f.tick();
    expect(sent).toEqual([]);
  });

  it("waits while passive splatting is off on the runner or it cannot be reached", async () => {
    makeRun(ids[0]);
    for (const [passiveOn, note] of [[async () => false, /passive splatting is off/], [async () => { throw new Error("HTTP 503"); }, /cannot reach it: HTTP 503/]] as const) {
      const { f, sent } = feeder({ passiveOn });
      f.setEnabled("a", true);
      await f.tick();
      expect(sent).toEqual([]);
      expect(f.status([]).runners[0]).toMatchObject({ state: "waiting", note: expect.stringMatching(note) });
    }
  });

  it("stops a pass after three failures in a row and does not retry those at once", async () => {
    for (let day = 1; day <= 5; day++) makeRun(`t__m__r1__2026120${day}-000000`);
    const tried: string[] = [];
    const { f } = feeder({ seed: async (_r, id) => { tried.push(id); throw new Error("seed needs LAN"); } });
    f.setEnabled("a", true);
    await f.tick();
    expect(tried).toHaveLength(3);
    expect(f.status([]).runners[0]).toMatchObject({ state: "waiting", note: expect.stringContaining("seed needs LAN") });
    await f.tick();
    expect(tried).toHaveLength(5);
  });
});
