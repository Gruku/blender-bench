// User intent: pin the drift definitions and the PUBLISH preflight refusals, and keep
// scripts/runner-package-paths.json and build-runner-archive.ps1 describing the same package.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultRepoRoot } from "./repoRoot";
import {
  areasFor, cargoBumpWarning, loadRunnerPaths, masterInfo, preflightPublish, relationTo, shippedPaths, updateState,
  type Git,
} from "./runnerDrift";

const M = "a".repeat(40);
const R = "b".repeat(40);
const PATHS = ["harness/blenderbench", "apps/runner"];

type Row = [string, { code?: number; stdout?: string }];

/** A fake git: first matching [prefix, result] wins; unmatched calls fail. */
function fakeGit(table: Row[]) {
  const calls: string[] = [];
  const git: Git = async (args) => {
    const line = args.join(" ");
    calls.push(line);
    for (const [prefix, res] of table) if (line.startsWith(prefix)) return { code: res.code ?? 0, stdout: res.stdout ?? "" };
    return { code: 1, stdout: "" };
  };
  return { git, calls };
}
const base = (extra: Row[] = []): Row[] => [
  ["rev-parse --verify master^{commit}", { stdout: M + "\n" }],
  [`rev-parse --verify ${R}^{commit}`, { stdout: R + "\n" }],
  ...extra,
];

describe("relationTo", () => {
  it("unknown for null, unknown_revision for junk without touching git", async () => {
    const { git, calls } = fakeGit(base());
    expect(await relationTo(git, null, PATHS)).toEqual({ kind: "unknown" });
    expect(await relationTo(git, "--upload-pack=x", PATHS)).toEqual({ kind: "unknown_revision" });
    expect(await relationTo(git, "main; rm", PATHS)).toEqual({ kind: "unknown_revision" });
    expect(calls.some((c) => c.includes("upload-pack") || c.includes("rm"))).toBe(false);
  });
  it("unknown_revision when git does not know it", async () => {
    const { git } = fakeGit([["rev-parse --verify master^{commit}", { stdout: M }]]);
    expect(await relationTo(git, "c".repeat(40), PATHS)).toEqual({ kind: "unknown_revision" });
  });
  it("current when equal to master", async () => {
    const { git } = fakeGit([["rev-parse --verify master^{commit}", { stdout: M }], [`rev-parse --verify ${M}^{commit}`, { stdout: M }]]);
    expect(await relationTo(git, M, PATHS)).toEqual({ kind: "current", non_code_behind: 0 });
  });
  it("current with non-code commits behind", async () => {
    const { git } = fakeGit(base([
      [`merge-base --is-ancestor ${R} ${M}`, { code: 0 }],
      [`merge-base --is-ancestor ${M} ${R}`, { code: 1 }],
      [`rev-list --count ${R}..${M} --`, { stdout: "0\n" }],
      [`rev-list --count ${R}..${M}`, { stdout: "4\n" }],
    ]));
    expect(await relationTo(git, R, PATHS)).toEqual({ kind: "current", non_code_behind: 4 });
  });
  it("behind with areas", async () => {
    const { git } = fakeGit(base([
      [`merge-base --is-ancestor ${R} ${M}`, { code: 0 }],
      [`merge-base --is-ancestor ${M} ${R}`, { code: 1 }],
      [`rev-list --count ${R}..${M} --`, { stdout: "3\n" }],
      [`diff --name-only ${R} ${M}`, { stdout: "harness/blenderbench/a.py\napps/console/console/app.py\n" }],
    ]));
    expect(await relationTo(git, R, ["harness/blenderbench", "apps/console/console"])).toEqual({ kind: "behind", commits: 3, areas: ["console", "harness"] });
  });
  it("ahead", async () => {
    const { git } = fakeGit(base([
      [`merge-base --is-ancestor ${R} ${M}`, { code: 1 }],
      [`merge-base --is-ancestor ${M} ${R}`, { code: 0 }],
      [`rev-list --count ${M}..${R}`, { stdout: "2\n" }],
    ]));
    expect(await relationTo(git, R, ["x"])).toEqual({ kind: "ahead", commits: 2 });
  });
  it("diverged", async () => {
    const { git } = fakeGit(base([
      ["merge-base --is-ancestor", { code: 1 }],
      [`rev-list --count ${R}..${M}`, { stdout: "5\n" }],
      [`rev-list --count ${M}..${R}`, { stdout: "1\n" }],
      ["diff --name-only", { stdout: "scripts/runner-ctl.ps1\n" }],
    ]));
    expect(await relationTo(git, R, ["scripts"])).toEqual({ kind: "diverged", behind: 5, ahead: 1, areas: ["scripts"] });
  });
});

describe("areasFor / masterInfo / cargoBumpWarning", () => {
  it("maps files to areas", () => {
    expect(areasFor(["harness/vendor/x", "harness/uv.lock", "tools/glb-optimize/optimize.mjs", "docs/runner/README.md", "apps/runner/src/a.rs"]))
      .toEqual(["deps", "docs", "glb-optimize", "runner-exe", "vendor"]);
  });
  it("reads master revision and cargo version", async () => {
    const { git } = fakeGit([["rev-parse --verify master^{commit}", { stdout: M }], ["show master:apps/runner/Cargo.toml", { stdout: "[package]\nversion = \"0.3.1\"\n" }]]);
    expect(await masterInfo(git)).toEqual({ revision: M, cargo_version: "0.3.1" });
  });
  it("warns only when Rust changed and the version matches the hub", async () => {
    const { git } = fakeGit([["diff --name-only", { stdout: "apps/runner/src/main.rs\n" }]]);
    expect(await cargoBumpWarning(git, R, "0.3.1", "0.3.1")).toContain("Cargo bump");
    expect(await cargoBumpWarning(git, R, "0.3.0", "0.3.1")).toBeNull();
    const none = fakeGit([["diff --name-only", { stdout: "" }]]);
    expect(await cargoBumpWarning(none.git, R, "0.3.1", "0.3.1")).toBeNull();
  });
});

describe("updateState", () => {
  const q = (running: number, pending: number) => ({ running, pending });
  const i = { online: true as boolean | null, consoleDown: false, runnerRev: R as string | null, hubRev: M as string | null, queue: q(0, 0) as { running: number; pending: number } | null, recentPublish: false };
  it("truth table", () => {
    expect(updateState({ ...i, online: false })).toBe("offline");
    expect(updateState({ ...i, consoleDown: true })).toBe("applying");
    expect(updateState({ ...i, consoleDown: true, runnerRev: M })).toBe("console_down");
    expect(updateState({ ...i, consoleDown: true, runnerRev: M, recentPublish: true })).toBe("applying");
    expect(updateState({ ...i, consoleDown: true, runnerRev: null })).toBe("console_down");
    expect(updateState({ ...i, runnerRev: null })).toBe("unknown");
    expect(updateState({ ...i, runnerRev: M })).toBe("none");
    expect(updateState({ ...i, queue: q(1, 4) })).toBe("waiting_idle");
    expect(updateState(i)).toBe("pending");
    expect(updateState({ ...i, queue: null })).toBe("pending");
  });
});

describe("preflightPublish", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-")); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = { code: ["harness/blenderbench"], content: ["tasks"], exe: ["apps/runner"] };
  const clean = (): Row[] => [
    ["rev-parse --abbrev-ref HEAD", { stdout: "master\n" }],
    ["rev-parse HEAD", { stdout: M + "\n" }],
    ["rev-parse --verify master^{commit}", { stdout: M + "\n" }],
    ["status --porcelain", { stdout: "" }],
    ["ls-files", { stdout: "" }],
  ];
  it("passes on a clean primary master checkout", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    expect(await preflightPublish(fakeGit(clean()).git, root, { hubRev: R, dryRun: false, paths })).toEqual({ ok: true, reasons: [] });
  });
  it("refuses a worktree (.git file)", async () => {
    fs.writeFileSync(path.join(root, ".git"), "gitdir: x");
    const r = await preflightPublish(fakeGit(clean()).git, root, { hubRev: R, dryRun: false, paths });
    expect(r.ok).toBe(false);
    expect(r.reasons[0]).toContain("primary checkout");
  });
  it("refuses another branch", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    const t = clean(); t[0] = ["rev-parse --abbrev-ref HEAD", { stdout: "feature/x\n" }];
    const r = await preflightPublish(fakeGit(t).git, root, { hubRev: R, dryRun: false, paths });
    expect(r.reasons.join()).toContain("on feature/x");
  });
  it("refuses HEAD that is not master", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    const t = clean(); t[1] = ["rev-parse HEAD", { stdout: R + "\n" }];
    expect((await preflightPublish(fakeGit(t).git, root, { hubRev: R, dryRun: false, paths })).ok).toBe(false);
  });
  it("lists dirty code paths (capped at 10), untracked included", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    const t = clean();
    t[3] = ["status --porcelain", { stdout: Array.from({ length: 12 }, (_, n) => `?? harness/blenderbench/f${n}.py`).join("\n") }];
    const f = fakeGit(t);
    const r = await preflightPublish(f.git, root, { hubRev: R, dryRun: false, paths });
    expect(r.reasons[0]).toContain("harness/blenderbench/f0.py");
    expect(r.reasons[0]).toContain("2 more");
    expect(f.calls.find((c) => c.startsWith("status"))).toBe("status --porcelain --untracked-files=all -- harness/blenderbench apps/runner");
  });
  it("checks the packaging-control files too: a dirty runner-package-paths.json refuses", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    const real = loadRunnerPaths(defaultRepoRoot());
    expect(real.control).toEqual(expect.arrayContaining(["scripts/runner-package-paths.json", "scripts/build-runner-archive.ps1", "scripts/publish-runner.ps1"]));
    const t = clean(); t[3] = ["status --porcelain", { stdout: " M scripts/runner-package-paths.json\n" }];
    const f = fakeGit(t);
    const r = await preflightPublish(f.git, root, { hubRev: R, dryRun: false, paths: real });
    expect(r.ok).toBe(false);
    expect(r.reasons[0]).toContain("scripts/runner-package-paths.json");
    expect(f.calls.find((c) => c.startsWith("status"))).toContain("scripts/publish-runner.ps1");
  });
  it("refuses git-ignored secret files under code paths, naming them; allows .env.example", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    const secretPaths = { ...paths, secret_globs: [".env", ".env.*", "*.pem", "*.key", "*.log"], secret_allow: [".env.example"] };
    const t = clean(); t[4] = ["ls-files", { stdout: "harness/blenderbench/.env\napps/console/console/debug.log\nharness/blenderbench/.env.example\nharness/blenderbench/__pycache__/a.pyc\n" }];
    const r = await preflightPublish(fakeGit(t).git, root, { hubRev: R, dryRun: false, paths: secretPaths });
    expect(r.ok).toBe(false);
    expect(r.reasons[0]).toContain("harness/blenderbench/.env,");
    expect(r.reasons[0]).toContain("debug.log");
    expect(r.reasons[0]).not.toContain(".env.example");
    expect(r.reasons[0]).not.toContain("pyc");
  });
  it("refuses an already-published revision, except for a dry run", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    const real = await preflightPublish(fakeGit(clean()).git, root, { hubRev: M, dryRun: false, paths });
    expect(real.reasons.join()).toContain("already published");
    expect((await preflightPublish(fakeGit(clean()).git, root, { hubRev: M, dryRun: true, paths })).ok).toBe(true);
  });
});

describe("runner-package-paths.json vs build-runner-archive.ps1", () => {
  const root = defaultRepoRoot();
  const script = fs.readFileSync(path.join(root, "scripts", "build-runner-archive.ps1"), "utf8");
  const copied = new Set<string>();
  for (const m of script.matchAll(/Copy-Runtime(?:File|Tree)\s+"([^"]+)"/g)) copied.add(m[1]);
  const p = loadRunnerPaths(root);
  it("every code and content path is copied, and every copy is listed", () => {
    expect([...copied].sort()).toEqual([...p.code, ...p.content].sort());
  });
  it("exe paths are not packaged files and shippedPaths = code + exe", () => {
    expect(p.exe).toEqual(["apps/runner"]);
    expect(shippedPaths(p)).toEqual([...p.code, ...p.exe, ...(p.control ?? [])]);
  });
});
