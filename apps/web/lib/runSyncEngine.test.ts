import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeWorld, RUN_A, type World } from "./__fixtures__/syncWorld";
import type { RunnerEntry } from "./runnerConnection";
import { getRunSyncStatus, runSyncEligible, startRunSync, SyncEngine } from "./runSyncEngine";

let base = "";
let runsDir = "";
let world: World;
const engines: SyncEngine[] = [];

const registry = (): RunnerEntry[] => [
  { id: "arch", name: "Renderbox", url: "https://hub.example/hub/r/arch", token: "op", source: "saved" },
  { id: "environment", name: "local", url: "http://127.0.0.1:8766", token: "", source: "environment" },
  { id: "localhost", name: "localhost", url: "http://localhost:8765", token: "", source: "saved" },
];

function engine(over: Partial<ConstructorParameters<typeof SyncEngine>[0]> = {}): SyncEngine {
  const e = new SyncEngine({
    runsDir,
    loadRegistry: registry,
    fetchImpl: world.fetchImpl,
    lanFetch: world.lanFetch,
    tickMs: 3_600_000,
    heartbeatMs: 3_600_000,
    sleep: async () => {},
    ...over,
  });
  engines.push(e);
  return e;
}

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for sync");
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "bench-engine-"));
  runsDir = path.join(base, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  world = makeWorld();
  world.files[RUN_A] = { "metrics.json": "{}", "renders/hero.png": "hero" };
  world.fingerprints[RUN_A] = "fp1";
});
afterEach(async () => {
  while (engines.length) await engines.pop()!.stop();
  delete process.env.BENCH_DEV;
  delete process.env.BENCH_RUNS_DIR;
  delete process.env.BENCH_SYNC;
  startRunSync(); // not eligible now: just stops any process-wide engine a test started
  fs.rmSync(base, { recursive: true, force: true });
});

describe("SyncEngine", () => {
  it("syncs a runner's finished run into runs/ on start and reports progress", async () => {
    const e = engine();
    e.start();
    await until(() => fs.existsSync(path.join(runsDir, RUN_A, "metrics.json")));
    await until(() => e.status().last_cycle_iso !== null);
    const status = e.status();
    expect(status.engine).toBe("running");
    expect(status.runners[0]).toMatchObject({ id: "arch", via: "lan", synced: 1, queue: 0, current: null });
  });

  it("skips loopback runners (a loopback console shares this runs/)", async () => {
    const e = engine();
    e.start();
    await until(() => e.status().last_cycle_iso !== null);
    expect(e.status().runners.map((r) => r.id)).toEqual(["arch"]);
  });

  it("a second engine on the same runs/ stands by, then takes over when the first stops", async () => {
    const first = engine();
    const second = engine();
    first.start();
    second.start();
    expect(first.engineState()).toBe("running");
    expect(second.engineState()).toBe("standby");
    expect(second.status().runners).toEqual([]);
    await first.stop();
    second.kick(); // the next tick re-tries the lock
    await until(() => second.engineState() === "running");
  });

  it("SYNC NOW (kick) syncs a run that appeared after the last tick", async () => {
    const e = engine();
    e.start();
    await until(() => e.status().last_cycle_iso !== null);
    const second = "task-a__raw-x__r9__20260101-000900";
    world.files[second] = { "metrics.json": "{}" };
    e.kick();
    await until(() => fs.existsSync(path.join(runsDir, second, "metrics.json")));
  });

  it("stop() waits for the in-flight cycle before releasing the lock", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const inner = world.lanFetch;
    const e = engine({ lanFetch: (async (...args: Parameters<typeof inner>) => { await gate; return inner(...args); }) as typeof inner });
    e.start();
    await until(() => (world.fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls.length >= 3);
    const lock = path.join(runsDir, ".sync", "engine.lock");
    const stopped = e.stop();
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(lock)).toBe(true); // cycle still winding down
    release();
    await stopped;
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("stop() releases the lock and halts syncing", async () => {
    const e = engine();
    e.start();
    await e.stop();
    expect(fs.existsSync(path.join(runsDir, ".sync", "engine.lock"))).toBe(false);
    expect(e.engineState()).toBe("standby");
  });
});

describe("eligibility", () => {
  it("is off when runnerEnabled() is false (BENCH_DEV unset)", () => {
    process.env.BENCH_RUNS_DIR = runsDir;
    process.env.BENCH_SYNC = "1";
    expect(runSyncEligible()).toBe(false);
    expect(startRunSync()).toBeNull();
    expect(getRunSyncStatus()).toEqual({ engine: "off", runners: [], last_cycle_iso: null });
  });

  it("runs only for the primary checkout's runs/ (a real .git dir) or with BENCH_SYNC=1", () => {
    process.env.BENCH_DEV = "1";
    process.env.BENCH_RUNS_DIR = runsDir;
    fs.writeFileSync(path.join(base, ".git"), "gitdir: elsewhere"); // a worktree has a .git FILE
    expect(runSyncEligible()).toBe(false);
    process.env.BENCH_SYNC = "1";
    expect(runSyncEligible()).toBe(true);
    delete process.env.BENCH_SYNC;
    fs.rmSync(path.join(base, ".git"));
    fs.mkdirSync(path.join(base, ".git"));
    expect(runSyncEligible()).toBe(true);
  });
});
