// User intent: prove the content-sync engine pushes edits to online runners within seconds without
// storms, catches offline runners up on reconnect, never trusts the hub's lagging online flag, and
// reports honest per-runner state.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContentSyncEngine, contentSyncOffReason, getContentSyncStatus, isWatchedPath, type WatchFn } from "./contentSyncEngine";
import type { RunnerEntry } from "./runnerConnection";
import { readLocalContent } from "./runnerContent";
import type { Git } from "./runnerDrift";

const HUB = "https://hub.example/hub";
const ARCH: RunnerEntry = { id: "arch", name: "Renderbox", url: `${HUB}/r/arch`, token: "tok-secret", source: "saved" };
const LOOP: RunnerEntry = { id: "local", name: "Local", url: "http://127.0.0.1:8765", token: "", source: "saved" };
const HUB_REV = "a".repeat(40);
const RUN_REV = "b".repeat(40);

let root: string;
let events: (rel: string) => void;
let closed = 0;

function makeWorld() {
  const w = {
    online: true,
    contentMode: "ok" as "ok" | "timeout" | "consoledown",
    putStatus: 200,
    remoteHash: "",
    remoteEntries: {} as Record<string, string>,
    latestMode: "ok" as "ok" | "fail" | "404",
    runnerRev: RUN_REV as string | null,
    hubRev: HUB_REV,
    contentGets: 0,
    puts: 0,
    putTimes: [] as number[],
    urls: [] as string[],
    fetchImpl: undefined as unknown as typeof fetch,
  };
  w.fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    w.urls.push(url.href);
    const method = init?.method ?? "GET";
    const json = (b: unknown, status = 200) => Response.json(b, { status });
    if (url.pathname === "/hub/api/runners") return json([{ id: "arch", online: w.online, agent_version: "0.3.1" }]);
    if (url.pathname === "/hub/updates/latest.json") {
      if (w.latestMode === "fail") return new Response("boom", { status: 500 });
      if (w.latestMode === "404") return new Response("none", { status: 404 });
      return json({ version: "0.3.1", package_revision: w.hubRev });
    }
    if (url.pathname === "/hub/r/arch/api/queue") {
      if (w.contentMode === "consoledown") return new Response("console unreachable: refused", { status: 502 });
      return json({ running_jobs: [], pending: [] });
    }
    if (url.pathname === "/hub/r/arch/api/content") {
      if (method === "GET") {
        w.contentGets += 1;
        if (w.contentMode === "timeout") throw new DOMException("timed out", "TimeoutError");
        if (w.contentMode === "consoledown") return new Response("console unreachable: refused", { status: 502 });
        return json({ hash: w.remoteHash, files: 3, entries: w.remoteEntries, package_revision: w.runnerRev, package_dirty: false });
      }
      w.puts += 1;
      w.putTimes.push(Date.now());
      if (w.putStatus !== 200) return json({ error: "refused" }, w.putStatus);
      const hash = readLocalContent(root).hash;
      w.remoteHash = hash;
      w.remoteEntries = readLocalContent(root).entries;
      return json({ hash, files: 3, written: ["tasks/a.md"], deleted: [] });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  return w;
}

const fakeGit: Git = async (args) => {
  const line = args.join(" ");
  if (line.startsWith("rev-parse --verify master")) return { code: 0, stdout: HUB_REV };
  const verify = /^rev-parse --verify ([0-9a-f]{40})\^\{commit\}$/.exec(line);
  if (verify) return { code: 0, stdout: verify[1] };
  if (line.startsWith("show master:apps/runner/Cargo.toml")) return { code: 0, stdout: "version = \"0.3.1\"\n" };
  return { code: 1, stdout: "" };
};

const fakeLock = () => ({ nonce: "n", acquire: () => "owner" as const, heartbeat: () => true, stillOwner: () => true, release: () => {} });

function write(rel: string, data: string) {
  const file = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

async function boot(world: ReturnType<typeof makeWorld>, registry: RunnerEntry[] = [ARCH], match = true) {
  if (match) { world.remoteHash = readLocalContent(root).hash; world.remoteEntries = readLocalContent(root).entries; }
  const watch: WatchFn = (cb) => { events = cb; return { close: () => { closed += 1; } }; };
  const engine = new ContentSyncEngine({
    repoRoot: root, loadRegistry: () => registry, fetchImpl: world.fetchImpl, watch, git: fakeGit, lock: fakeLock(),
  });
  engine.start();
  await vi.advanceTimersByTimeAsync(0);
  return engine;
}

beforeEach(() => {
  vi.useFakeTimers();
  closed = 0;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "csync-"));
  write("tasks/a.md", "alpha\n");
  write("harness/contestants.yaml", "contestants: []\n");
  write("scripts/runner-package-paths.json", JSON.stringify({ code: ["harness/blenderbench"], content: ["tasks", "harness/contestants.yaml"], exe: ["apps/runner"] }));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const firstRunner = (e: ContentSyncEngine) => e.status().runners[0];

describe("isWatchedPath", () => {
  it("accepts tasks and contestants, rejects _fetched and others", () => {
    expect(isWatchedPath("tasks/x/task.md")).toBe(true);
    expect(isWatchedPath("harness/contestants.yaml")).toBe(true);
    expect(isWatchedPath("harness/config.toml")).toBe(false);
    expect(isWatchedPath("tasks/_assets/x/_fetched/big.bin")).toBe(false);
  });
});

describe("watcher and debounce", () => {
  it("5 events in 1 s give exactly one PUT", async () => {
    const w = makeWorld();
    const engine = await boot(w);
    write("tasks/a.md", "changed\n");
    for (let i = 0; i < 5; i++) { events("tasks/a.md"); await vi.advanceTimersByTimeAsync(200); }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(w.puts).toBe(1);
    expect(firstRunner(engine).content.state).toBe("in_sync");
    expect(engine.status().content_synced_total).toBe(1);
    engine.stop();
  });

  it("an event under _fetched does nothing", async () => {
    const w = makeWorld();
    const engine = await boot(w);
    const before = w.contentGets;
    write("tasks/a.md", "changed\n");
    events("tasks/_assets/x/_fetched/big.bin");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.puts).toBe(0);
    expect(w.contentGets).toBe(before);
    engine.stop();
  });

  it("equal hashes give no request at all", async () => {
    const w = makeWorld();
    const engine = await boot(w);
    const before = w.contentGets;
    events("harness/contestants.yaml");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.puts).toBe(0);
    expect(w.contentGets).toBe(before);
    engine.stop();
  });

  it("keeps at least 5 s between PUTs to one runner", async () => {
    const w = makeWorld();
    const engine = await boot(w);
    write("tasks/a.md", "one\n");
    events("tasks/a.md");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(w.puts).toBe(1);
    write("tasks/a.md", "two\n");
    events("tasks/a.md");
    await vi.advanceTimersByTimeAsync(2_000); // flush at +1.5 s, but the gap holds the PUT back
    expect(w.puts).toBe(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.puts).toBe(2);
    expect(w.putTimes[1] - w.putTimes[0]).toBeGreaterThanOrEqual(5_000);
    engine.stop();
  });

  it("stop() closes the watcher", async () => {
    const engine = await boot(makeWorld());
    engine.stop();
    expect(closed).toBeGreaterThan(0);
  });
});

describe("offline and reconnect", () => {
  it("an offline runner gets no content request, then syncs the moment it comes online", async () => {
    const w = makeWorld();
    w.online = false;
    const engine = await boot(w, [ARCH], false);
    expect(w.contentGets).toBe(0);
    expect(firstRunner(engine).content.state).toBe("offline");
    w.online = true;
    w.remoteHash = "stale";
    await vi.advanceTimersByTimeAsync(15_000);
    expect(w.puts).toBe(1);
    expect(firstRunner(engine).content.state).toBe("in_sync");
    engine.stop();
  });

  it("hub says online but the relay times out: offline with the error, no tight retry loop", async () => {
    const w = makeWorld();
    w.contentMode = "timeout";
    const engine = await boot(w);
    const r = firstRunner(engine);
    expect(r.content.state).toBe("offline");
    expect(r.online).toBe(false);
    expect(r.content.last_error).toContain("timed out");
    expect(r.content.next_retry_iso).not.toBeNull();
    const after = w.contentGets;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w.contentGets).toBe(after);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.contentGets - after).toBeLessThanOrEqual(3);
    engine.stop();
  });

  it("skips loopback runners", async () => {
    const w = makeWorld();
    const engine = await boot(w, [LOOP, ARCH]);
    expect(engine.status().runners.map((r) => r.id)).toEqual(["arch"]);
    expect(w.urls.some((u) => u.includes("127.0.0.1"))).toBe(false);
    engine.stop();
  });
});

describe("failures", () => {
  it("a refused PUT is failed with backoff, and a new local hash retries", async () => {
    const w = makeWorld();
    w.putStatus = 400;
    const engine = await boot(w);
    write("tasks/a.md", "one\n");
    events("tasks/a.md");
    await vi.advanceTimersByTimeAsync(2_000);
    let r = firstRunner(engine);
    expect(r.content.state).toBe("failed");
    expect(r.content.last_error).toContain("refused");
    expect(r.content.next_retry_iso).not.toBeNull();
    const putsBefore = w.puts;
    w.putStatus = 200;
    write("tasks/a.md", "two\n");
    events("tasks/a.md");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(w.puts).toBeGreaterThan(putsBefore);
    r = firstRunner(engine);
    expect(r.content.state).toBe("in_sync");
    engine.stop();
  });

  it("a syncNow during an in-flight sync shares it", async () => {
    const w = makeWorld();
    const engine = await boot(w, [ARCH], false);
    w.remoteHash = "stale";
    const before = w.puts;
    const a = engine.syncNow("arch", { url: ARCH.url, token: ARCH.token, source: "saved" });
    const b = engine.syncNow("arch", { url: ARCH.url, token: ARCH.token, source: "saved" });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toEqual(rb);
    expect(ra.synced).toBe(true);
    expect(w.puts - before).toBe(1);
    engine.stop();
  });
});

describe("update state", () => {
  it("502 console unreachable while online: applying when the runner revision differs from the hub's", async () => {
    const w = makeWorld();
    const engine = await boot(w);
    w.contentMode = "consoledown";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(firstRunner(engine).code.update).toBe("applying");
    engine.stop();
  });

  it("... and console_down when the revisions match", async () => {
    const w = makeWorld();
    w.runnerRev = HUB_REV;
    const engine = await boot(w);
    w.contentMode = "consoledown";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(firstRunner(engine).code.update).toBe("console_down");
    engine.stop();
  });

  it("reports pending with a differing revision and an idle queue, plus the hub row", async () => {
    const w = makeWorld();
    const engine = await boot(w);
    const s = engine.status();
    expect(s.runners[0].code.update).toBe("pending");
    expect(s.runners[0].code.package_revision).toBe(RUN_REV);
    expect(s.hub?.package_revision).toBe(HUB_REV);
    expect(s.hub?.relation).toEqual({ kind: "current", non_code_behind: 0 });
    expect(s.master.revision).toBe(HUB_REV);
    engine.stop();
  });
});

describe("eligibility", () => {
  it("a worktree layout (.git file) is off", async () => {
    vi.stubEnv("BENCH_DEV", "1");
    vi.stubEnv("BENCH_REPO_ROOT", root);
    fs.writeFileSync(path.join(root, ".git"), "gitdir: elsewhere");
    expect(contentSyncOffReason(root)).toBe("dev server runs from a worktree");
    const s = getContentSyncStatus();
    expect(s.engine).toBe("off");
    expect(s.engine_why).toBe("dev server runs from a worktree");
  });
  it("a primary layout (.git dir) is eligible", () => {
    vi.stubEnv("BENCH_DEV", "1");
    fs.mkdirSync(path.join(root, ".git"));
    expect(contentSyncOffReason(root)).toBeNull();
  });
});

describe("diff in status (user ruling 3)", () => {
  it("a refused push shows what differs", async () => {
    const w = makeWorld();
    w.putStatus = 400;
    const engine = await boot(w);
    write("tasks/a.md", "changed\n");
    write("tasks/new.md", "new\n");
    events("tasks/a.md");
    await vi.advanceTimersByTimeAsync(2_000);
    const c = firstRunner(engine).content;
    expect(c.state).toBe("failed");
    expect(c.diff).toEqual({ added: ["tasks/new.md"], changed: ["tasks/a.md"], removed: [], total: 2, truncated: false });
    engine.stop();
  });

  it("STALE (local edited, push held back by the 5 s gap) carries the diff", async () => {
    const w = makeWorld();
    const engine = await boot(w);
    write("tasks/a.md", "one\n");
    events("tasks/a.md");
    await vi.advanceTimersByTimeAsync(2_000);
    write("tasks/a.md", "two\n");
    write("tasks/gone-soon.md", "x\n");
    events("tasks/a.md");
    await vi.advanceTimersByTimeAsync(2_000); // flushed, but the PUT waits for the gap
    const c = firstRunner(engine).content;
    expect(c.state).toBe("stale");
    expect(c.diff?.changed).toEqual(["tasks/a.md"]);
    expect(c.diff?.added).toEqual(["tasks/gone-soon.md"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(firstRunner(engine).content.diff).toBeNull();
    engine.stop();
  });
});

describe("hub latest.json failures", () => {
  it("keeps the last known hub revision when a later read fails", async () => {
    const w = makeWorld();
    const engine = await boot(w);
    expect(engine.status().hub?.package_revision).toBe(HUB_REV);
    w.latestMode = "fail";
    await vi.advanceTimersByTimeAsync(15_000);
    const hub = engine.status().hub!;
    expect(hub.package_revision).toBe(HUB_REV);
    expect(hub.relation.kind).toBe("current");
    expect(hub.publish_available).toBe(false);
    expect(hub.latest_error).toContain("last known");
    engine.stop();
  });
  it("never known: unknown with a reason; a 404 is not an error", async () => {
    const w = makeWorld();
    w.latestMode = "fail";
    const e1 = await boot(w);
    const hub = e1.status().hub!;
    expect(hub.package_revision).toBeNull();
    expect(hub.latest_error).toBe("hub latest.json unreachable");
    e1.stop();
    const w2 = makeWorld();
    w2.latestMode = "404";
    const e2 = await boot(w2);
    expect(e2.status().hub?.latest_error).toBeNull();
    expect(e2.status().hub?.publish_available).toBe(true);
    e2.stop();
  });
});

describe("fsWatch resilience", () => {
  it("an FSWatcher error is handled (no crash), the watcher is closed and re-armed", async () => {
    const { EventEmitter } = await import("node:events");
    const { fsWatch } = await import("./contentSyncEngine");
    const made: Array<InstanceType<typeof EventEmitter> & { close: () => void; closed?: boolean }> = [];
    const spy = vi.spyOn(fs, "watch").mockImplementation((() => {
      const w = new EventEmitter() as InstanceType<typeof EventEmitter> & { close: () => void; closed?: boolean };
      w.close = () => { w.closed = true; };
      made.push(w);
      return w;
    }) as unknown as typeof fs.watch);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handle = fsWatch(root)(() => {});
    const first = made.length;
    expect(first).toBeGreaterThan(0);
    expect(() => made[0].emit("error", new Error("EPERM"))).not.toThrow();
    expect(made[0].closed).toBe(true);
    expect(warn).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(made.length).toBe(first + 1);
    handle.close();
    spy.mockRestore();
    warn.mockRestore();
  });
});
