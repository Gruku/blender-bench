// User intent: prove the PUBLISH route's guard chain (security-sensitive) refuses in the planned order,
// spawns publish-runner.ps1 with exactly the safe arguments, redacts tokens and kills a hung publish.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handlePublish, newPublishState, redact, type ChildLike, type PublishDeps, type PublishRequest,
} from "./runnerPublish";
import type { Git } from "./runnerDrift";

const M = "a".repeat(40);
const OLD = "b".repeat(40);

let root: string;

type Row = [string, { code?: number; stdout?: string }];
const gitFor = (rows: Row[]): Git => async (args) => {
  const line = args.join(" ");
  for (const [prefix, r] of rows) if (line.startsWith(prefix)) return { code: r.code ?? 0, stdout: r.stdout ?? "" };
  return { code: 1, stdout: "" };
};
const cleanRows = (): Row[] => [
  ["rev-parse --abbrev-ref HEAD", { stdout: "master\n" }],
  ["rev-parse HEAD", { stdout: M + "\n" }],
  ["rev-parse --verify master^{commit}", { stdout: M + "\n" }],
  ["status --porcelain", { stdout: "" }],
  ["ls-files", { stdout: "" }],
];

type FakeChild = ChildLike & { emitOut(s: string): void; emitErr(s: string): void; exit(code: number): void };
function fakeChild(pid = 4242): FakeChild {
  const out: Array<(c: string) => void> = [];
  const err: Array<(c: string) => void> = [];
  const exits: Array<(c: number | null) => void> = [];
  const closes: Array<(c: number | null) => void> = [];
  return {
    pid,
    stdout: { on: (_e, cb) => { out.push(cb); } },
    stderr: { on: (_e, cb) => { err.push(cb); } },
    on: ((event: string, cb: (x: never) => void) => { if (event === "exit") exits.push(cb as never); if (event === "close") closes.push(cb as never); }) as ChildLike["on"],
    emitOut: (s) => out.forEach((f) => f(s)),
    emitErr: (s) => err.forEach((f) => f(s)),
    exit: (code) => { exits.forEach((f) => f(code)); closes.forEach((f) => f(code)); },
  };
}

function makeDeps(over: Partial<PublishDeps> = {}) {
  const spawned: Array<{ cmd: string; args: string[]; opts: unknown }> = [];
  const child = fakeChild();
  const killed: number[] = [];
  const kill: { ok: boolean; error?: string } = { ok: true };
  const logLines: string[] = [];
  const published = vi.fn();
  const deps: PublishDeps = {
    benchDev: true,
    repoRoot: root,
    git: gitFor(cleanRows()),
    now: Date.now,
    spawn: (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return child; },
    killTree: async (pid) => { killed.push(pid); return kill; },
    shell: "pwsh.exe",
    tokens: () => ["tok-secret-123"],
    hubRevision: () => OLD,
    appendLog: (l) => { logLines.push(l); },
    resetLog: () => { logLines.length = 0; },
    onPublished: published,
    timeoutMs: 20 * 60_000,
    state: newPublishState(),
    ...over,
  };
  return { deps, spawned, child, killed, kill, logLines, published };
}

const post = (over: Partial<PublishRequest> = {}): PublishRequest => ({
  method: "POST", remoteAddress: "127.0.0.1", headers: { "x-bench-dev": "1" }, body: {}, ...over,
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "publish-"));
  fs.mkdirSync(path.join(root, ".git"));
  fs.mkdirSync(path.join(root, "scripts"));
  fs.writeFileSync(path.join(root, "scripts", "runner-package-paths.json"), JSON.stringify({ code: ["harness/blenderbench"], content: ["tasks"], exe: ["apps/runner"] }));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("guards", () => {
  it("404 without BENCH_DEV", async () => {
    const { deps, spawned } = makeDeps({ benchDev: false });
    expect((await handlePublish(post(), deps)).status).toBe(404);
    expect(spawned).toHaveLength(0);
  });
  it("403 for a LAN address", async () => {
    const { deps, spawned } = makeDeps();
    expect((await handlePublish(post({ remoteAddress: "192.168.1.10" }), deps)).status).toBe(403);
    expect((await handlePublish(post({ remoteAddress: undefined }), deps)).status).toBe(403);
    expect(spawned).toHaveLength(0);
  });
  it("403 for loopback with a forwarded-for LAN address", async () => {
    const { deps } = makeDeps();
    const r = await handlePublish(post({ headers: { "x-bench-dev": "1", "x-forwarded-for": "192.168.1.10" } }), deps);
    expect(r.status).toBe(403);
    const ok = await handlePublish(post({ headers: { "x-bench-dev": "1", "x-forwarded-for": "127.0.0.1" } }), deps);
    expect(ok.status).toBe(202);
  });
  it("403 without the dev header", async () => {
    const { deps } = makeDeps();
    expect((await handlePublish(post({ headers: {} }), deps)).status).toBe(403);
  });
  it("403 for a foreign Origin, allows localhost", async () => {
    const { deps } = makeDeps();
    expect((await handlePublish(post({ headers: { "x-bench-dev": "1", origin: "https://evil.example" } }), deps)).status).toBe(403);
    expect((await handlePublish(post({ headers: { "x-bench-dev": "1", origin: "not a url" } }), deps)).status).toBe(403);
    expect((await handlePublish(post({ headers: { "x-bench-dev": "1", origin: "http://localhost:3001" } }), deps)).status).toBe(202);
  });
  it("409 for a worktree", async () => {
    fs.rmSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git"), "gitdir: x");
    const { deps, spawned } = makeDeps();
    const r = await handlePublish(post(), deps);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.json)).toContain("primary checkout");
    expect(spawned).toHaveLength(0);
  });
  it("409 for a non-master branch", async () => {
    const rows = cleanRows(); rows[0] = ["rev-parse --abbrev-ref HEAD", { stdout: "feature/x\n" }];
    const { deps } = makeDeps({ git: gitFor(rows) });
    const r = await handlePublish(post(), deps);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.json)).toContain("publish-runner ships HEAD");
  });
  it("409 for dirty code paths, listing them", async () => {
    const rows = cleanRows(); rows[3] = ["status --porcelain", { stdout: " M harness/blenderbench/x.py\n" }];
    const { deps } = makeDeps({ git: gitFor(rows) });
    const r = await handlePublish(post(), deps);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.json)).toContain("harness/blenderbench/x.py");
  });
  it("409 while a publish is running", async () => {
    const { deps } = makeDeps();
    expect((await handlePublish(post(), deps)).status).toBe(202);
    const second = await handlePublish(post(), deps);
    expect(second.status).toBe(409);
    expect(JSON.stringify(second.json)).toContain("already running");
  });
  it("409 for an already-published revision, but a dry run is allowed", async () => {
    const { deps } = makeDeps({ hubRevision: () => M });
    const real = await handlePublish(post(), deps);
    expect(real.status).toBe(409);
    expect(JSON.stringify(real.json)).toContain("already published");
    expect((await handlePublish(post({ body: { dry_run: true } }), deps)).status).toBe(202);
  });
});

describe("spawn", () => {
  it("202 spawns publish-runner.ps1 with the exact safe args", async () => {
    const { deps, spawned } = makeDeps();
    const r = await handlePublish(post(), deps);
    expect(r.status).toBe(202);
    expect(spawned).toHaveLength(1);
    expect(spawned[0].cmd).toBe("pwsh.exe");
    expect(spawned[0].args).toEqual([
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "scripts", "publish-runner.ps1"),
    ]);
    expect(spawned[0].args).not.toContain("-AllowDirty");
    expect(spawned[0].opts).toEqual({ cwd: root, windowsHide: true, shell: false });
  });
  it("adds -DryRun only when asked (also from a JSON string body)", async () => {
    const a = makeDeps();
    await handlePublish(post({ body: { dry_run: true } }), a.deps);
    expect(a.spawned[0].args.at(-1)).toBe("-DryRun");
    const b = makeDeps();
    await handlePublish(post({ body: JSON.stringify({ dry_run: true }) }), b.deps);
    expect(b.spawned[0].args.at(-1)).toBe("-DryRun");
    const c = makeDeps();
    await handlePublish(post({ body: { dry_run: "yes" } }), c.deps);
    expect(c.spawned[0].args).not.toContain("-DryRun");
  });
  it("redacts tokens in the log, ring buffer and file", async () => {
    const { deps, child, logLines } = makeDeps();
    await handlePublish(post(), deps);
    child.emitOut("uploading with tok-secret-123 now\nsecond");
    child.emitErr("operator_token = \"zzzzzzzzzz\"\n");
    child.emitOut(" line\n");
    expect(deps.state.log).toEqual(["uploading with [redacted] now", "operator_token = \"[redacted]\"", "second line"]);
    expect(logLines.join("\n")).not.toContain("tok-secret-123");
    expect(redact("a tok-secret-123 b", ["tok-secret-123"])).toBe("a [redacted] b");
  });
  it("flushes a trailing line that has no newline when the process closes", async () => {
    const { deps, child } = makeDeps();
    await handlePublish(post(), deps);
    child.emitOut("first\nlast line without newline");
    expect(deps.state.log).toEqual(["first"]);
    child.exit(0);
    expect(deps.state.log).toEqual(["first", "last line without newline"]);
  });
  it("redacts short tokens too (4 characters)", () => {
    expect(redact("key abcd here", ["abcd"])).toBe("key [redacted] here");
  });
  it("records success and fires onPublished only for a real publish", async () => {
    const real = makeDeps();
    await handlePublish(post(), real.deps);
    real.child.exit(0);
    expect(real.deps.state.state).toBe("succeeded");
    expect(real.published).toHaveBeenCalledTimes(1);
    const dry = makeDeps();
    await handlePublish(post({ body: { dry_run: true } }), dry.deps);
    dry.child.exit(0);
    expect(dry.published).not.toHaveBeenCalled();
    const bad = makeDeps();
    await handlePublish(post(), bad.deps);
    bad.child.exit(3);
    expect(bad.deps.state.state).toBe("failed");
    expect(bad.deps.state.exit_code).toBe(3);
  });
  it("two concurrent POSTs: exactly one spawns (202), the other is 409", async () => {
    const { deps, spawned } = makeDeps();
    const [a, b] = await Promise.all([handlePublish(post(), deps), handlePublish(post(), deps)]);
    expect([a.status, b.status].sort()).toEqual([202, 409]);
    expect(spawned).toHaveLength(1);
  });
  it("timeout keeps the slot claimed until the killed tree actually exits", async () => {
    vi.useFakeTimers();
    const { deps, killed, child, spawned } = makeDeps({ timeoutMs: 1000 });
    await handlePublish(post(), deps);
    await vi.advanceTimersByTimeAsync(1001);
    expect(killed).toEqual([4242]);
    expect(deps.state.state).toBe("stopping");
    expect(deps.state.log.at(-1)).toContain("killing the process tree");
    const during = await handlePublish(post(), deps);
    expect(during.status).toBe(409);
    expect(spawned).toHaveLength(1);
    child.exit(1); // the child finally dies
    expect(deps.state.state).toBe("failed");
    expect(deps.state.exit_code).toBe(1);
    expect((await handlePublish(post(), deps)).status).toBe(202);
  });
  it("surfaces a taskkill failure in the log", async () => {
    vi.useFakeTimers();
    const { deps, kill } = makeDeps({ timeoutMs: 500 });
    kill.ok = false; kill.error = "Access is denied";
    await handlePublish(post(), deps);
    await vi.advanceTimersByTimeAsync(501);
    expect(deps.state.log.some((l) => l.includes("taskkill failed: Access is denied"))).toBe(true);
    expect(deps.state.state).toBe("stopping");
  });
  it("a timed-out publish that exits 0 is still failed and never fires onPublished", async () => {
    vi.useFakeTimers();
    const { deps, child, published } = makeDeps({ timeoutMs: 500 });
    await handlePublish(post(), deps);
    await vi.advanceTimersByTimeAsync(501);
    child.exit(0);
    expect(deps.state.state).toBe("failed");
    expect(published).not.toHaveBeenCalled();
  });
});

describe("GET", () => {
  it("returns status with the preflight reasons", async () => {
    const rows = cleanRows(); rows[0] = ["rev-parse --abbrev-ref HEAD", { stdout: "feature/x\n" }];
    const { deps } = makeDeps({ git: gitFor(rows) });
    const r = await handlePublish({ method: "GET", remoteAddress: "::1", headers: {}, body: undefined }, deps);
    expect(r.status).toBe(200);
    const j = r.json as { state: string; preflight: { ok: boolean; reasons: string[] } };
    expect(j.state).toBe("idle");
    expect(j.preflight.ok).toBe(false);
    expect(j.preflight.reasons[0]).toContain("feature/x");
  });
  it("is loopback-only too", async () => {
    const { deps } = makeDeps();
    expect((await handlePublish({ method: "GET", remoteAddress: "10.0.0.5", headers: {}, body: undefined }, deps)).status).toBe(403);
  });
});
