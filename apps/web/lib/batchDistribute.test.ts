import { describe, expect, it, vi } from "vitest";
import { pairKey, type QueueJob } from "./evalWorkspace";
import {
  planSpread, queueBacklogS,
  batchDoneSince, batchProgress, buildDurationHistory, DEFAULT_RUN_S, estimateDurationS, moveJob, movableJobs,
  planMoves, splitPairs, type Move, type MoveApi, type RebalanceQueue, type SplitTarget,
} from "./batchDistribute";

const job = (id: string, task: string, contestant = "m", over: Partial<QueueJob> & Record<string, unknown> = {}): QueueJob => ({
  id, task, contestant, mode: "full", rep: null, status: "pending", run_id: null, error: null, enqueued_iso: "2026-11-29T10:00:00Z", ...over,
} as QueueJob);
const all = new Set(["openrouter", "anthropic"]);
const target = (id: string, over: Partial<SplitTarget> = {}): SplitTarget => ({ id, label: id, routes: all, backlogS: 0, ...over });
const opts = (durations: Record<string, number> = {}, deps: Record<string, string> = {}, routes: Record<string, string> = {}) => ({
  durationOf: (key: string) => durations[key] ?? 600,
  routeOf: (contestant: string) => routes[contestant] ?? "openrouter",
  dependsOn: (task: string) => deps[task] ?? null,
});

describe("splitPairs", () => {
  it("balances by estimated duration and never gives a pair to two runners", () => {
    const keys = ["a", "b", "c", "d"].map((t) => pairKey(t, "m"));
    const d = { [keys[0]]: 3000, [keys[1]]: 1000, [keys[2]]: 1000, [keys[3]]: 1000 };
    const { byRunner, loadS, unlaunchable } = splitPairs([...keys, keys[0]], [target("hub"), target("local")], opts(d));
    expect(byRunner.get("hub")).toEqual([keys[0]]);
    expect(byRunner.get("local")?.sort()).toEqual([keys[1], keys[2], keys[3]].sort());
    expect([...loadS.values()]).toEqual([3000, 3000]);
    expect(unlaunchable).toEqual([]);
  });
  it("counts work already queued on a runner", () => {
    const keys = ["a", "b"].map((t) => pairKey(t, "m"));
    const { byRunner } = splitPairs(keys, [target("busy", { backlogS: 10_000 }), target("free")], opts());
    expect(byRunner.get("busy")).toEqual([]);
    expect(byRunner.get("free")).toHaveLength(2);
  });
  it("sends a pair only to a runner with its provider key, and names the ones nobody can run", () => {
    const keys = [pairKey("a", "claude"), pairKey("b", "gemini")];
    const { byRunner, unlaunchable } = splitPairs(keys, [target("hub", { routes: new Set(["anthropic"]) }), target("local", { routes: new Set(["openrouter"]) })],
      opts({}, {}, { claude: "anthropic", gemini: "google" }));
    expect(byRunner.get("hub")).toEqual([keys[0]]);
    expect(byRunner.get("local")).toEqual([]);
    expect(unlaunchable).toEqual([{ key: keys[1], reason: "no chosen runner has the google key" }]);
  });
  it("keeps a chained task with its upstream for the same contestant", () => {
    const keys = [pairKey("arm", "m"), pairKey("arm-animate", "m"), pairKey("x", "m"), pairKey("y", "m")];
    const { byRunner } = splitPairs(keys, [target("hub"), target("local")], opts({}, { "arm-animate": "arm" }));
    const holder = [...byRunner.entries()].find(([, list]) => list.includes(keys[0]))![0];
    expect(byRunner.get(holder)).toContain(keys[1]);
  });
});

describe("splitPairs: animated variants", () => {
  const deps = { "chest~animate": "chest" };
  it("keeps a base and its animated variant together when both are in the batch", () => {
    const keys = [pairKey("chest", "m"), pairKey("chest~animate", "m"), pairKey("x", "m"), pairKey("y", "m")];
    const { byRunner } = splitPairs(keys, [target("hub"), target("local")], { ...opts({}, deps), sourceRunners: () => new Set(["hub", "local"]) });
    const holder = [...byRunner.entries()].find(([, list]) => list.includes(keys[0]))![0];
    expect(byRunner.get(holder)).toContain(keys[1]);
  });
  it("sends a variant whose base is not in the batch only to a runner holding its finished source run", () => {
    const keys = [pairKey("chest~animate", "m"), pairKey("x", "m"), pairKey("y", "m")];
    const { byRunner, unlaunchable } = splitPairs(keys, [target("hub"), target("local")], { ...opts({}, deps), sourceRunners: (key) => (key === keys[0] ? new Set(["local"]) : null) });
    expect(byRunner.get("local")).toContain(keys[0]);
    expect(byRunner.get("hub")).not.toContain(keys[0]);
    expect(unlaunchable).toEqual([]);
  });
  it("names a variant that no chosen runner can start", () => {
    const keys = [pairKey("chest~animate", "m")];
    const { byRunner, unlaunchable } = splitPairs(keys, [target("hub")], { ...opts({}, deps), sourceRunners: () => new Set(["local"]) });
    expect(byRunner.get("hub")).toEqual([]);
    expect(unlaunchable).toEqual([{ key: keys[0], reason: "no chosen runner holds the finished run it starts from" }]);
  });
});

describe("duration estimate", () => {
  it("uses the pair, then the model, then the budget-scaled field, then a default", () => {
    const history = buildDurationHistory([
      { task: "a", contestant: "m", status: "ok", durationS: 600 },
      { task: "a", contestant: "m", status: "error", durationS: 5 },
      { task: "b", contestant: "n", status: "ok", durationS: 1200 },
    ], [{ id: "a", budget_tool_calls: 50 }, { id: "c", budget_tool_calls: 100 }] as never);
    expect(estimateDurationS(history, pairKey("a", "m"))).toBe(600);
    expect(estimateDurationS(history, pairKey("z", "n"))).toBe(1200);
    expect(estimateDurationS(history, pairKey("c", "new"))).toBeCloseTo(900 * (100 / 75));
    expect(estimateDurationS(buildDurationHistory([], []), pairKey("c", "new"))).toBe(DEFAULT_RUN_S);
  });
});

const queue = (runnerId: string, over: Partial<RebalanceQueue> = {}): RebalanceQueue => ({
  runnerId, reachable: true, paused: false, running: 0, pending: [], routes: all, ...over,
});

describe("planMoves", () => {
  const inBatch = () => true;
  const routeOf = () => "openrouter";
  it("moves the last waiting job from the busiest runner to an idle one", () => {
    const moves = planMoves([
      queue("hub", { running: 1, pending: [job("h2", "a"), job("h3", "b")] }),
      queue("local"),
    ], { inBatch, routeOf });
    expect(moves.map((m) => [m.job.id, m.from, m.to])).toEqual([["h3", "hub", "local"]]);
  });
  it("leaves running jobs, chained jobs, other job types, paused and unreachable runners alone", () => {
    const pending = [
      job("c1", "arm"), job("c2", "arm-animate", "m", { after_job: "c1" }),
      job("s1", "", "", { type: "splat-bench", run_id: "r" }),
    ];
    expect(planMoves([queue("hub", { running: 1, pending }), queue("local")], { inBatch, routeOf })).toEqual([]);
    const busy = queue("hub", { running: 1, pending: [job("h2", "a"), job("h3", "b")] });
    expect(planMoves([busy, queue("local", { paused: true })], { inBatch, routeOf })).toEqual([]);
    expect(planMoves([busy, queue("local", { reachable: false })], { inBatch, routeOf })).toEqual([]);
    expect(planMoves([{ ...busy, paused: true }, queue("local")], { inBatch, routeOf })).toEqual([]);
    expect(planMoves([busy, queue("local")], { inBatch: () => false, routeOf })).toEqual([]);
  });
  it("only moves a job to a runner with its provider key", () => {
    const busy = queue("hub", { running: 1, pending: [job("h2", "a", "claude"), job("h3", "b", "claude")] });
    expect(planMoves([busy, queue("local", { routes: new Set(["openrouter"]) })], { inBatch, routeOf: () => "anthropic" })).toEqual([]);
  });
  it("never empties a runner to feed another", () => {
    expect(planMoves([queue("hub", { pending: [job("h1", "a")] }), queue("local")], { inBatch, routeOf })).toEqual([]);
    expect(movableJobs(queue("hub", { pending: [job("h1", "a")] }), inBatch)).toHaveLength(1);
  });
});

describe("moveJob: never lose or double a job", () => {
  const move: Move = { job: job("a1", "t"), from: "A", to: "B" };
  const api = (over: Partial<MoveApi> = {}): MoveApi & { calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      enqueue: vi.fn(async (runner) => { calls.push(`enqueue@${runner}`); return "b9"; }),
      removePending: vi.fn(async (runner, id) => { calls.push(`remove ${id}@${runner}`); return "removed" as const; }),
      isPending: vi.fn(async () => true),
      ...over,
    };
  };
  it("queues on the new runner before removing from the old one", async () => {
    const a = api();
    expect(await moveJob(move, a)).toEqual({ status: "moved", newJobId: "b9" });
    expect(a.calls).toEqual(["enqueue@B", "remove a1@A"]);
  });
  it("touches nothing on the old runner when the new one refuses", async () => {
    const a = api({ enqueue: vi.fn(async () => { throw new Error("400 missing key"); }) });
    expect((await moveJob(move, a)).status).toBe("skipped");
    expect(a.removePending).not.toHaveBeenCalled();
  });
  it("takes the new copy back when the old job already started or was moved by another page", async () => {
    const a = api({ removePending: vi.fn(async (runner: string) => (runner === "A" ? "gone" as const : "removed" as const)) });
    expect((await moveJob(move, a)).status).toBe("skipped");
    expect(a.removePending).toHaveBeenLastCalledWith("B", "b9");
  });
  it("on a removal with no answer, keeps whichever copy is real", async () => {
    const lostAnswer = vi.fn(async (runner: string) => { if (runner === "A") throw new Error("timeout"); return "removed" as const; });
    const stillWaiting = api({ removePending: lostAnswer, isPending: vi.fn(async () => true) });
    expect((await moveJob(move, stillWaiting)).status).toBe("skipped");
    expect(lostAnswer).toHaveBeenLastCalledWith("B", "b9");
    const gone = api({ removePending: vi.fn(async (runner: string) => { if (runner === "A") throw new Error("timeout"); return "removed" as const; }), isPending: vi.fn(async () => false) });
    expect(await moveJob(move, gone)).toEqual({ status: "moved", newJobId: "b9" });
  });
  it("says so when a run may happen twice", async () => {
    const a = api({ removePending: vi.fn(async (runner: string) => { if (runner === "A") return "gone" as const; throw new Error("B down"); }) });
    expect((await moveJob(move, a)).status).toBe("doubled");
  });
});

describe("batchProgress", () => {
  it("reports per-runner progress, totals and an ETA from the slowest runner", () => {
    const keys = ["a", "b", "c", "d"].map((t) => pairKey(t, "m"));
    const batch = { id: "x", createdIso: "2026-11-29T10:00:00Z", mode: "full", runners: ["hub", "local"], assigned: { [keys[0]]: "hub", [keys[1]]: "hub", [keys[2]]: "local", [keys[3]]: "local" } };
    const now = Date.parse("2026-11-29T10:30:00Z");
    const p = batchProgress(batch, {
      hub: { running: job("h1", "a", "m", { status: "running", started_iso: "2026-11-29T10:20:00Z" }), pending: [job("h2", "b")], done: [] },
      // c moved to the hub's queue mid-flight still counts; d finished ok.
      local: { running: null, pending: [], done: [job("l1", "d", "m", { status: "ok" }), job("old", "c", "m", { status: "ok", enqueued_iso: "2026-11-01T00:00:00Z" })] },
    }, () => 1800, now);
    expect(p).toMatchObject({ total: 4, done: 1, running: 1, pending: 1, lost: 1, finished: false });
    expect(p.etaS).toBe(1200 + 1800);
  });
  it("finds a finished job in the runs once it has fallen off the queue's done list", () => {
    const key = pairKey("c", "m");
    const batch = { id: "x", createdIso: new Date(2026, 10, 29, 10, 0).toISOString(), mode: "full", runners: ["local"], assigned: { [key]: "local" } };
    const empty = { local: { running: null, pending: [], done: [] } };
    expect(batchProgress(batch, empty, () => 60).lost).toBe(1);
    const runs = [
      { id: "c__m__r1__20261101-090000", task: "c", contestant: "m", mode: "full", status: "ok" },
      { id: "c__m__r1__20261129-101500", task: "c", contestant: "m", mode: "full", status: "error" },
    ];
    expect(batchProgress(batch, empty, () => 60, Date.now(), runs)).toMatchObject({ lost: 0, failed: 1, finished: true });
  });
});

describe("planSpread: spread a queue that was filled the ordinary way", () => {
  const durationOf = () => 600;
  const routeOf = (c: string) => (c === "claude" ? "anthropic" : "openrouter");
  it("splits the waiting evals evenly, keeps chained and non-eval jobs, and moves nothing for no gain", () => {
    const pending = [
      job("j1", "a"), job("j2", "b"), job("j3", "c"), job("j4", "d"),
      job("c1", "arm"), job("c2", "arm-animate", "m", { after_job: "c1" }),
      job("s1", "", "", { type: "splat", run_id: "r" }),
    ];
    const plan = planSpread({ runnerId: "loc", running: null, pending }, [target("loc"), target("hub")], { durationOf, routeOf });
    expect(plan.fixed.map((j) => j.id)).toEqual(["c1", "c2", "s1"]);
    // loc keeps c1+c2 (1200 s of fixed work), so the hub takes more of the four free ones.
    expect(plan.moves.map((m) => m.to)).toEqual(["hub", "hub", "hub"]);
    expect(plan.stays.map((s) => s.job.id)).toHaveLength(1);
    expect(planSpread({ runnerId: "loc", running: null, pending: [job("j1", "a")] }, [target("loc"), target("hub")], { durationOf, routeOf }).moves).toEqual([]);
  });
  it("keeps a job whose key no chosen runner has, and can empty the source when it isn't chosen", () => {
    const pending = [job("j1", "a", "claude"), job("j2", "b"), job("j3", "c")];
    const plan = planSpread({ runnerId: "loc", running: null, pending }, [target("hub", { routes: new Set(["openrouter"]) })], { durationOf, routeOf });
    expect(plan.moves.map((m) => m.job.id)).toEqual(["j2", "j3"]);
    expect(plan.stays).toEqual([{ job: pending[0], reason: "no chosen runner has the anthropic key" }]);
  });
  it("counts the running eval's remaining time as backlog", () => {
    const now = Date.parse("2026-11-29T10:10:00Z");
    const running = job("r", "a", "m", { status: "running", started_iso: "2026-11-29T10:00:00Z" });
    expect(queueBacklogS({ running, pending: [job("j", "b")] }, () => 1800, now)).toBe(1200 + 1800);
  });
});

describe("batchDoneSince", () => {
  it("gives each runner the earliest launch (minus the matching slack) among its batches", () => {
    const batch = (createdIso: string, runners: string[], assigned: Record<string, string> = {}) =>
      ({ id: createdIso, createdIso, mode: "full", runners, assigned } as never);
    expect(batchDoneSince([
      batch("2026-11-29T10:00:00.000Z", ["hub", "loc"]),
      batch("2026-11-29T09:00:00.000Z", ["hub"], { [pairKey("t", "m")]: "moved-to" }),
      batch("not a date", ["loc"]),
    ])).toEqual({
      hub: "2026-11-29T08:59:00.000Z",
      "moved-to": "2026-11-29T08:59:00.000Z",
      loc: "2026-11-29T09:59:00.000Z",
    });
    expect(batchDoneSince([])).toEqual({});
  });
});
