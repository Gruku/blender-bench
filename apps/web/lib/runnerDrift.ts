// User intent: make runner code drift visible. Compare the revision a hub/runner package was built
// from with master over the runner-shipped code paths only (scripts/runner-package-paths.json), and
// run the preflight that decides whether PUBLISH may start. Content paths sync live and never count.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Relation, UpdateState } from "./contentSyncTypes";

export type Git = (args: string[]) => Promise<{ code: number; stdout: string }>;
export type RunnerPaths = {
  code: string[]; content: string[]; exe: string[];
  /** Packaging-control files: not shipped, but a change to them changes what ships. */
  control?: string[];
  /** Name globs of secret/junk files the archive never copies. */
  secret_globs?: string[];
  secret_allow?: string[];
};

export function defaultGit(repoRoot: string): Git {
  return (args) =>
    new Promise((resolve) => {
      execFile("git", args, { cwd: repoRoot, timeout: 10_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        const raw = (err as { code?: unknown } | null)?.code;
        const code = !err ? 0 : typeof raw === "number" ? raw : 1;
        resolve({ code, stdout: String(stdout ?? "") });
      });
    });
}

export function loadRunnerPaths(repoRoot: string): RunnerPaths {
  const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, "scripts", "runner-package-paths.json"), "utf8").replace(/^﻿/, "")) as Partial<RunnerPaths>;
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return { code: list(raw.code), content: list(raw.content), exe: list(raw.exe), control: list(raw.control), secret_globs: list(raw.secret_globs), secret_allow: list(raw.secret_allow) };
}

/** Paths whose changes need a publish: runner code, the exe sources and the packaging-control files. */
export const shippedPaths = (p: RunnerPaths): string[] => [...p.code, ...p.exe, ...(p.control ?? [])];

const globRe = (g: string) => new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");

/** True when a git-ignored file would be a secret or junk the archive refuses to copy (mirrors build-runner-archive.ps1). */
export function isSecretFile(rel: string, p: RunnerPaths): boolean {
  const segs = rel.split("/");
  const name = segs[segs.length - 1];
  if (segs.includes(".runner")) return true;
  if ((p.secret_allow ?? []).some((a) => a.toLowerCase() === name.toLowerCase())) return false;
  return (p.secret_globs ?? []).some((g) => globRe(g).test(name));
}

const REV_SHAPE = /^[0-9a-f]{7,40}$/;
export const isRevisionShape = (rev: string): boolean => REV_SHAPE.test(rev);

/** Equal, or one is a prefix of the other (short vs full sha). */
export function sameRevision(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || (x.length >= 7 && y.startsWith(x)) || (y.length >= 7 && x.startsWith(y));
}

export function areasFor(files: string[]): string[] {
  const areas = new Set<string>();
  for (const f of files) {
    if (/(^|\/)(pyproject\.toml|uv\.lock|package(-lock)?\.json)$/.test(f)) areas.add("deps");
    else if (f.startsWith("apps/console/")) areas.add("console");
    else if (f.startsWith("harness/vendor/")) areas.add("vendor");
    else if (f.startsWith("harness/")) areas.add("harness");
    else if (f.startsWith("tools/glb-optimize/")) areas.add("glb-optimize");
    else if (f.startsWith("scripts/")) areas.add("scripts");
    else if (f.startsWith("docs/")) areas.add("docs");
    else if (f.startsWith("apps/runner")) areas.add("runner-exe");
  }
  return [...areas].sort();
}

const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const count = async (git: Git, args: string[]): Promise<number> => {
  const r = await git(args);
  const n = Number.parseInt(r.stdout.trim(), 10);
  return r.code === 0 && Number.isFinite(n) ? n : 0;
};

export async function masterRevision(git: Git): Promise<string | null> {
  const r = await git(["rev-parse", "--verify", "master^{commit}"]);
  const rev = r.stdout.trim();
  return r.code === 0 && isRevisionShape(rev) ? rev : null;
}

const cache = new Map<string, Relation>();

/** How `rev` (a package's source revision) relates to master over the shipped code paths. */
export async function relationTo(git: Git, rev: string | null | undefined, paths: string[], master?: string | null): Promise<Relation> {
  if (!rev) return { kind: "unknown" };
  const r = rev.trim().toLowerCase();
  if (!isRevisionShape(r)) return { kind: "unknown_revision" };
  const masterRev = master === undefined ? await masterRevision(git) : master;
  if (!masterRev) return { kind: "unknown" };
  const key = `${r}|${masterRev}|${paths.join(",")}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const resolved = await git(["rev-parse", "--verify", `${r}^{commit}`]);
  const full = resolved.stdout.trim();
  let out: Relation;
  if (resolved.code !== 0 || !isRevisionShape(full)) {
    out = { kind: "unknown_revision" };
  } else if (full === masterRev) {
    out = { kind: "current", non_code_behind: 0 };
  } else {
    const revIsAncestor = (await git(["merge-base", "--is-ancestor", full, masterRev])).code === 0;
    const masterIsAncestor = (await git(["merge-base", "--is-ancestor", masterRev, full])).code === 0;
    if (revIsAncestor) {
      const codeCommits = await count(git, ["rev-list", "--count", `${full}..${masterRev}`, "--", ...paths]);
      if (codeCommits === 0) {
        out = { kind: "current", non_code_behind: await count(git, ["rev-list", "--count", `${full}..${masterRev}`]) };
      } else {
        const files = lines((await git(["diff", "--name-only", full, masterRev, "--", ...paths])).stdout);
        out = { kind: "behind", commits: codeCommits, areas: areasFor(files) };
      }
    } else if (masterIsAncestor) {
      out = { kind: "ahead", commits: await count(git, ["rev-list", "--count", `${masterRev}..${full}`]) };
    } else {
      const files = lines((await git(["diff", "--name-only", full, masterRev, "--", ...paths])).stdout);
      out = {
        kind: "diverged",
        behind: await count(git, ["rev-list", "--count", `${full}..${masterRev}`]),
        ahead: await count(git, ["rev-list", "--count", `${masterRev}..${full}`]),
        areas: areasFor(files),
      };
    }
  }
  if (cache.size > 200) cache.clear();
  cache.set(key, out);
  return out;
}

export async function masterInfo(git: Git): Promise<{ revision: string | null; cargo_version: string | null }> {
  const revision = await masterRevision(git);
  const show = await git(["show", "master:apps/runner/Cargo.toml"]);
  const m = show.code === 0 ? /^version\s*=\s*"([^"]+)"/m.exec(show.stdout) : null;
  return { revision, cargo_version: m ? m[1] : null };
}

export async function cargoBumpWarning(
  git: Git, hubRev: string | null, hubVersion: string | null, masterCargo: string | null,
): Promise<string | null> {
  if (!hubRev || !isRevisionShape(hubRev.toLowerCase()) || !hubVersion || !masterCargo || hubVersion !== masterCargo) return null;
  const diff = await git(["diff", "--name-only", hubRev, "master", "--", "apps/runner/src"]);
  if (diff.code !== 0 || lines(diff.stdout).length === 0) return null;
  return "Rust changed without a Cargo bump: publish ships package-only.";
}

export function updateState(i: {
  online: boolean | null;
  consoleDown: boolean;
  runnerRev: string | null;
  hubRev: string | null;
  queue: { running: number; pending: number } | null;
  recentPublish: boolean;
}): UpdateState {
  if (i.online === false) return "offline";
  if (i.consoleDown) {
    const differs = !!i.runnerRev && !!i.hubRev && !sameRevision(i.runnerRev, i.hubRev);
    return i.recentPublish || differs ? "applying" : "console_down";
  }
  if (!i.runnerRev || !i.hubRev) return "unknown";
  if (sameRevision(i.runnerRev, i.hubRev)) return "none";
  return i.queue && i.queue.running + i.queue.pending > 0 ? "waiting_idle" : "pending";
}

/** Every refusal the PUBLISH route must apply (guards 4 to 6 and 8); `ok` when `reasons` is empty. */
export async function preflightPublish(
  git: Git, repoRoot: string, opts: { hubRev: string | null; dryRun: boolean; paths?: RunnerPaths },
): Promise<{ ok: boolean; reasons: string[] }> {
  const reasons: string[] = [];
  let primary = false;
  try { primary = fs.statSync(path.join(repoRoot, ".git")).isDirectory(); } catch { /* none */ }
  if (!primary) reasons.push(`publish runs from the primary checkout; this dev server runs from ${repoRoot}`);

  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
  const master = await masterRevision(git);
  if (branch !== "master" || !master || head !== master) {
    reasons.push(`primary checkout is on ${branch || "an unknown branch"}; publish-runner ships HEAD`);
  }

  let paths: RunnerPaths | null = opts.paths ?? null;
  if (!paths) {
    try { paths = loadRunnerPaths(repoRoot); } catch { reasons.push("scripts/runner-package-paths.json is missing or unreadable"); }
  }
  if (paths) {
    const st = await git(["status", "--porcelain", "--untracked-files=all", "--", ...shippedPaths(paths)]);
    // porcelain is `XY path`; X may be a space, so do not trim before slicing
    const dirty = st.stdout.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.slice(3));
    if (st.code !== 0) reasons.push("could not inspect git status for runner code paths");
    else if (dirty.length) {
      const shown = dirty.slice(0, 10).join(", ");
      reasons.push(`runner code paths have uncommitted changes: ${shown}${dirty.length > 10 ? `, and ${dirty.length - 10} more` : ""}`);
    }
  }
  if (paths) {
    const ign = await git(["ls-files", "--others", "--ignored", "--exclude-standard", "--", ...shippedPaths(paths)]);
    if (ign.code !== 0) reasons.push("could not list git-ignored files under runner code paths");
    else {
      const secrets = lines(ign.stdout).filter((f) => isSecretFile(f, paths!));
      if (secrets.length) reasons.push(`git-ignored secret/junk files under runner code paths: ${secrets.slice(0, 10).join(", ")}${secrets.length > 10 ? `, and ${secrets.length - 10} more` : ""}`);
    }
  }
  if (!opts.dryRun && master && opts.hubRev && sameRevision(opts.hubRev, master)) {
    reasons.push("already published: the hub package is at master");
  }
  return { ok: reasons.length === 0, reasons };
}
