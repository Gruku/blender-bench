import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadUnifiedRuns } from "./runsUnified";
import type { CurrentVersions } from "./runDrift";
import type { RunnerConnection } from "./runnerConnection";

const connection: RunnerConnection = {
  url: "http://runner-pc:8765",
  token: "pairing-secret",
  source: "saved",
};

let repoRoot = "";

beforeEach(() => {
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bench-unified-"));
});

afterEach(() => {
  fs.rmSync(repoRoot, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const CURRENT: CurrentVersions = {
  system: "v8",
  harness: { full: "raw-v3", "3d": "raw-3d-v1", oneshot: "oneshot-v3" },
  tasks: {
    "cabin-pond": { promptVersion: "v3", category: null, blocks: {} },
  },
};

function metrics(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    task: "cabin-pond",
    slug: "claude-sonnet-5/raw",
    mode: "full",
    status: "ok",
    prompt_version: "v3",
    prompt_blocks: [],
    system_prompt_version: "v8",
    harness_prompt_version: "raw-v3",
    category_system_prompt_id: null,
    category_system_prompt_version: null,
    ...over,
  });
}

/** Write a complete local run (metrics.json present == complete). */
function writeLocalRun(id: string, over: Record<string, unknown> = {}) {
  const dir = path.join(repoRoot, "runs", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "metrics.json"), metrics(over));
}

/**
 * Runner stub. `remote` maps run_id -> its /api/runs summary; `files` maps
 * run_id -> {path: text} for the manifest + static mount.
 */
function makeRunner(
  remote: Record<string, Record<string, unknown>>,
  files: Record<string, Record<string, string>> = {},
  opts: { listStatus?: number; listThrows?: boolean } = {},
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/runs")) {
      if (opts.listThrows) throw new TypeError("fetch failed");
      if (opts.listStatus && opts.listStatus !== 200) return json({ error: "no" }, opts.listStatus);
      return json(Object.entries(remote).map(([run_id, s]) => ({ run_id, ...s })));
    }
    const manifest = url.match(/\/api\/runs\/([^/]+)\/files$/);
    if (manifest) {
      const runId = decodeURIComponent(manifest[1]);
      const entries = files[runId];
      if (!entries) return json({ error: "unknown run" }, 404);
      return json({
        run_id: runId,
        files: Object.entries(entries).map(([p, text]) => ({
          path: p,
          bytes: Buffer.byteLength(text),
          sha256: sha(text),
        })),
        total_bytes: 0,
      });
    }
    const file = url.match(/\/runs\/([^/]+)\/(.+)$/);
    if (file) {
      const runId = decodeURIComponent(file[1]);
      const rel = file[2].split("/").map(decodeURIComponent).join("/");
      const text = files[runId]?.[rel];
      if (text == null) return new Response("missing", { status: 404 });
      return new Response(text);
    }
    return new Response("not found", { status: 404 });
  });
}

const load = (fetchImpl: unknown, over: Record<string, unknown> = {}) =>
  loadUnifiedRuns({
    fetchImpl: fetchImpl as typeof fetch,
    connection,
    repoRoot,
    current: CURRENT,
    ...over,
  });

describe("loadUnifiedRuns — across several runners", () => {
  const ref = (id: string, host: string, token = "") => ({
    id,
    name: id,
    connection: { url: `http://${host}:8765`, token, source: "saved" as const },
  });

  /** Runner stub keyed by host, so each runner answers for itself. */
  function makeFleet(byHost: Record<string, Record<string, Record<string, unknown>> | "down">) {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const host = new URL(url).hostname;
      const entry = byHost[host];
      if (entry === undefined) return new Response("not found", { status: 404 });
      if (entry === "down") throw new TypeError("fetch failed");
      if (url.endsWith("/api/runs")) {
        return json(Object.entries(entry).map(([run_id, s]) => ({ run_id, ...s })));
      }
      return new Response("not found", { status: 404 });
    });
  }

  const remoteRun = (task = "cabin-pond") => ({
    task, slug: "claude-sonnet-5/raw", mode: "full", status: "ok",
  });

  it("lists runs from every runner and says which runner holds each", async () => {
    const fetchImpl = makeFleet({
      "runner-a": { "cabin-pond__a__r1__20260717-010000": remoteRun() },
      "runner-b": { "cabin-pond__b__r1__20260717-020000": remoteRun() },
    });
    const result = await load(fetchImpl, {
      runners: [ref("a", "runner-a"), ref("b", "runner-b")],
    });

    expect(result.runs.map((r) => r.id).sort()).toEqual([
      "cabin-pond__a__r1__20260717-010000",
      "cabin-pond__b__r1__20260717-020000",
    ]);
    expect(result.runs.find((r) => r.id.includes("__a__"))?.remoteOn).toEqual(["a"]);
    expect(result.runs.find((r) => r.id.includes("__b__"))?.remoteOn).toEqual(["b"]);
  });

  it("relays each runner's own listing, untouched, when asked (the Eval Lab's RESULTS cards)", async () => {
    const fetchImpl = makeFleet({
      "runner-a": { "cabin-pond__a__r1__20260717-010000": { ...remoteRun(), published: true, cost_usd: 1.5 } },
      "runner-b": "down",
    });
    const result = await load(fetchImpl, { runners: [ref("a", "runner-a"), ref("b", "runner-b")], includeListings: true });
    expect(result.listings).toEqual([
      { id: "a", name: "a", url: "http://runner-a:8765", reachable: true,
        runs: [{ run_id: "cabin-pond__a__r1__20260717-010000", ...remoteRun(), published: true, cost_usd: 1.5 }] },
      { id: "b", name: "b", url: "http://runner-b:8765", reachable: false, runs: [] },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // one listing per runner, no second pass
    expect((await load(makeFleet({ "runner-a": {} }), { runners: [ref("a", "runner-a")] })).listings).toBeUndefined();
  });

  it("does not call a run synced because the dev PC's own console lists it", async () => {
    writeLocalRun("cabin-pond__mine__r1__20260717-080000");
    const fetchImpl = makeFleet({ "127.0.0.1": { "cabin-pond__mine__r1__20260717-080000": remoteRun() } });
    const result = await load(fetchImpl, { runners: [ref("loc", "127.0.0.1")] });
    expect(result.runs[0]).toMatchObject({ origin: "local", ranOn: "local", remoteOn: ["loc"] });
  });

  it("marks each run with the runner it was made on", async () => {
    // A synced copy on this PC names the runner it came from; a seeded copy was made here.
    writeLocalRun("cabin-pond__synced__r1__20260717-040000");
    writeLocalRun("cabin-pond__seeded__r1__20260717-050000");
    writeLocalRun("cabin-pond__here__r1__20260717-060000");
    const sync = path.join(repoRoot, "runs", ".sync");
    fs.mkdirSync(sync, { recursive: true });
    fs.writeFileSync(path.join(sync, "cabin-pond__synced__r1__20260717-040000.json"), JSON.stringify({ runner_id: "a" }));
    fs.writeFileSync(path.join(sync, "cabin-pond__seeded__r1__20260717-050000.json"), JSON.stringify({ runner_id: "a", seeded: ["scene.blend"] }));
    const fetchImpl = makeFleet({ "runner-a": { "cabin-pond__remote__r1__20260717-070000": remoteRun() } });
    const result = await load(fetchImpl, { runners: [ref("a", "runner-a")] });
    const ranOn = Object.fromEntries(result.runs.map((r) => [r.id.split("__")[1], r.ranOn]));
    expect(ranOn).toEqual({ synced: "a", seeded: "local", here: "local", remote: "a" });
  });

  it("counts a run present on two runners once, attributed to both", async () => {
    const shared = "cabin-pond__shared__r1__20260717-030000";
    const fetchImpl = makeFleet({
      "runner-a": { [shared]: remoteRun() },
      "runner-b": { [shared]: remoteRun() },
    });
    const result = await load(fetchImpl, {
      runners: [ref("a", "runner-a"), ref("b", "runner-b")],
    });

    expect(result.runs.filter((r) => r.id === shared)).toHaveLength(1);
    expect(result.runs[0].remoteOn).toEqual(["a", "b"]);
    const cell = result.coverage.find((c) => c.key.includes("cabin-pond"));
    expect(cell?.total).toBe(1);
  });

  it("degrades only the slice of an unreachable runner", async () => {
    const fetchImpl = makeFleet({
      "runner-a": { "cabin-pond__a__r1__20260717-010000": remoteRun() },
      "runner-b": "down",
    });
    const result = await load(fetchImpl, {
      runners: [ref("a", "runner-a"), ref("b", "runner-b")],
    });

    // The healthy runner's runs still list...
    expect(result.runs.map((r) => r.id)).toEqual(["cabin-pond__a__r1__20260717-010000"]);
    // ...and the dead one is named, not silently dropped.
    expect(result.runnerStatus).toEqual([
      { id: "a", name: "a", reachable: true, error: null },
      { id: "b", name: "b", reachable: false, error: expect.stringContaining("runner-b") },
    ]);
    expect(result.notice).toMatch(/b/);
  });

  it("times out a runner that never answers instead of hanging the fleet view", async () => {
    const healthy = makeFleet({ "runner-a": { "cabin-pond__a__r1__20260717-010000": remoteRun() } });
    const fetchImpl = ((url: URL | string, init?: RequestInit) => {
      if (String(url).includes("runner-b")) {
        // A hub relay for a powered-off runner the hub still lists as online.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")));
        });
      }
      return healthy(url);
    }) as typeof fetch;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = load(fetchImpl, { runners: [ref("a", "runner-a"), ref("b", "runner-b")] });
      await vi.advanceTimersByTimeAsync(20_000);
      const result = await pending;
      expect(result.runs.map((r) => r.id)).toEqual(["cabin-pond__a__r1__20260717-010000"]);
      expect(result.runnerStatus[1]).toMatchObject({ id: "b", reachable: false, error: expect.stringContaining("no answer") });
    } finally {
      vi.useRealTimers();
    }
  });

  it("without a runner list, behaves exactly as the single-connection view", async () => {
    writeLocalRun("cabin-pond__local__r1__20260717-000000");
    const fetchImpl = makeRunner({});
    const result = await load(fetchImpl);

    expect(result.runs.map((r) => r.id)).toEqual(["cabin-pond__local__r1__20260717-000000"]);
    expect(result.runs[0].remoteOn).toEqual([]);
    expect(result.runnerStatus).toHaveLength(1);
  });
});

describe("loadUnifiedRuns — merging local and remote", () => {
  it("a run only on local disk is origin local", async () => {
    writeLocalRun("cabin-pond__claude-sonnet-5-raw__r1__20260101-000000");

    const result = await load(makeRunner({}));

    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].origin).toBe("local");
  });

  it("a run on both local disk and the runner is origin both, listed once", async () => {
    const id = "cabin-pond__claude-sonnet-5-raw__r1__20260101-000000";
    writeLocalRun(id);

    const result = await load(makeRunner({ [id]: { status: "ok" } }));

    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].origin).toBe("both");
  });

  it("pointing at the local console does not double-count its runs", async () => {
    // The default connection IS the local console, so remote and local describe
    // the same directory. Every run must appear exactly once.
    const a = "cabin-pond__claude-sonnet-5-raw__r1__20260101-000000";
    const b = "cabin-pond__claude-sonnet-5-raw__r2__20260101-000100";
    writeLocalRun(a);
    writeLocalRun(b);

    const result = await load(makeRunner({ [a]: { status: "ok" }, [b]: { status: "ok" } }));

    expect(result.runs.map((r) => r.id).sort()).toEqual([a, b]);
    expect(result.runs.every((r) => r.origin === "both")).toBe(true);
  });
});

describe("loadUnifiedRuns — read-only", () => {
  it("never downloads: a remote run that is not local stays remote-only, and no manifest is requested", async () => {
    const id = "cabin-pond__claude-sonnet-5-raw__r1__20260101-000000";
    const fetchImpl = makeRunner(
      { [id]: { status: "ok", task: "cabin-pond", slug: "claude-sonnet-5/raw", mode: "full" } },
      { [id]: { "metrics.json": metrics(), "renders/hero.png": "hero" } },
    );

    const result = await load(fetchImpl);

    expect(fs.existsSync(path.join(repoRoot, "runs", id))).toBe(false);
    expect(result.runs[0].origin).toBe("remote-only");
    expect(fetchImpl.mock.calls.every(([u]) => !String(u).includes("/files") && !String(u).includes("/runs/"))).toBe(true);
  });

  it("reads the runs dir from the shared resolver when no repo root is given", async () => {
    const id = "cabin-pond__claude-sonnet-5-raw__r1__20260101-000000";
    writeLocalRun(id);
    process.env.BENCH_RUNS_DIR = path.join(repoRoot, "runs");
    try {
      const result = await loadUnifiedRuns({
        fetchImpl: makeRunner({}) as unknown as typeof fetch,
        connection,
        current: CURRENT,
      });
      expect(result.runs.map((r) => r.id)).toEqual([id]);
    } finally {
      delete process.env.BENCH_RUNS_DIR;
    }
  });
});

describe("loadUnifiedRuns — degradation", () => {
  it("an unreachable runner still returns local runs with a notice", async () => {
    // Degradation is a requirement: the view must never fail because the LAN
    // box is off.
    writeLocalRun("cabin-pond__claude-sonnet-5-raw__r1__20260101-000000");

    const result = await load(makeRunner({}, {}, { listThrows: true }));

    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].origin).toBe("local");
    expect(result.runnerReachable).toBe(false);
    // Name the box — "unreachable" alone doesn't tell you which one to go poke.
    expect(result.notice).toContain("runner-pc:8765");
  });

  it("a runner erroring on the list degrades the same way", async () => {
    writeLocalRun("cabin-pond__claude-sonnet-5-raw__r1__20260101-000000");

    const result = await load(makeRunner({}, {}, { listStatus: 500 }));

    expect(result.runs).toHaveLength(1);
    expect(result.notice).toMatch(/runner/i);
    expect(result.runnerReachable).toBe(false);
  });
});

describe("loadUnifiedRuns — drift and coverage", () => {
  it("annotates a local run with its drift", async () => {
    writeLocalRun("cabin-pond__claude-sonnet-5-raw__r1__20260101-000000");

    const result = await load(makeRunner({}));

    expect(result.runs[0].drift?.overall).toBe("green");
  });

  it("a stale local run reports stale", async () => {
    writeLocalRun("cabin-pond__claude-sonnet-5-raw__r1__20260101-000000", {
      system_prompt_version: "v7",
    });

    const result = await load(makeRunner({}));

    expect(result.runs[0].drift?.overall).toBe("stale");
    expect(result.runs[0].drift?.axes.system).toMatchObject({ ran: "v7", latest: "v8" });
  });

  it("a remote-only run has no drift, because there is no local metrics to read", async () => {
    const id = "cabin-pond__claude-sonnet-5-raw__r1__20260101-000000";
    const fetchImpl = makeRunner({
      [id]: { status: "model_error", task: "cabin-pond", slug: "claude-sonnet-5/raw", mode: "full" },
    });

    const result = await load(fetchImpl);

    expect(result.runs[0].drift).toBeNull();
  });

  it("counts coverage across the merged set with the default target of 3", async () => {
    writeLocalRun("cabin-pond__claude-sonnet-5-raw__r1__20260101-000000");
    writeLocalRun("cabin-pond__claude-sonnet-5-raw__r2__20260101-000100");

    const result = await load(makeRunner({}));

    expect(result.coverage).toHaveLength(1);
    expect(result.coverage[0]).toMatchObject({ ok: 2, target: 3, under: true });
  });

  it("counts a successful remote-only run toward its cell", async () => {
    // User decision 2026-07-17: coverage answers "how many runs exist for this
    // cell", not "how many are on this disk". A sync that has not landed yet must not make
    // the count dip. Pinned so it can't be silently reversed.
    const local = "cabin-pond__claude-sonnet-5-raw__r1__20260101-000000";
    const remote = "cabin-pond__claude-sonnet-5-raw__r2__20260101-000100";
    writeLocalRun(local);
    const fetchImpl = makeRunner(
      { [remote]: { status: "ok", task: "cabin-pond", slug: "claude-sonnet-5/raw", mode: "full" } },
      // Not synced yet -> it stays remote-only.
    );

    const result = await load(fetchImpl);

    expect(result.runs.find((r) => r.id === remote)?.origin).toBe("remote-only");
    expect(result.coverage).toHaveLength(1);
    expect(result.coverage[0].ok).toBe(2);
  });

  it("the coverage target is configurable", async () => {
    writeLocalRun("cabin-pond__claude-sonnet-5-raw__r1__20260101-000000");
    writeLocalRun("cabin-pond__claude-sonnet-5-raw__r2__20260101-000100");

    const result = await load(makeRunner({}), { target: 2 });

    expect(result.coverage[0]).toMatchObject({ ok: 2, target: 2, under: false });
  });

  it("each run carries the key of the cell it belongs to", async () => {
    writeLocalRun("cabin-pond__claude-sonnet-5-raw__r1__20260101-000000");

    const result = await load(makeRunner({}));

    expect(result.coverage.some((c) => c.key === result.runs[0].coverageKey)).toBe(true);
  });
});
