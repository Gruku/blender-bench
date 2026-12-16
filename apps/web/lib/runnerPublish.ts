// User intent: Eval Lab's PUBLISH button runs scripts/publish-runner.ps1 so runner code drift can be
// fixed from the UI. The click is the go-ahead; this is the only caller of publish, only from the
// loopback dev server on the primary checkout's clean master, never automatically, never with -AllowDirty.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getContentSyncStatus } from "./contentSyncEngine";
import { loadRunnerRegistry } from "./runnerConnection";
import { runnerEnabled } from "./runnerProxy";
import { defaultGit, masterRevision, preflightPublish, type Git } from "./runnerDrift";
import { defaultRepoRoot } from "./repoRoot";

export const PUBLISH_TIMEOUT_MS = 20 * 60_000;
const RING = 1000;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export type ChildLike = {
  pid?: number;
  stdout: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown } | null;
  stderr: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown } | null;
  on(event: "exit" | "close", cb: (code: number | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
};

export type PublishState = {
  state: "idle" | "running" | "stopping" | "succeeded" | "failed";
  dry_run: boolean;
  started_iso: string | null;
  finished_iso: string | null;
  revision: string | null;
  exit_code: number | null;
  log: string[];
};

export const newPublishState = (): PublishState => ({
  state: "idle", dry_run: false, started_iso: null, finished_iso: null, revision: null, exit_code: null, log: [],
});

const holder = globalThis as unknown as { __benchPublishState?: PublishState };
const sharedState = (): PublishState => (holder.__benchPublishState ??= newPublishState());

export type PublishDeps = {
  benchDev: boolean;
  repoRoot: string;
  git: Git;
  now: () => number;
  spawn: (cmd: string, args: string[], opts: { cwd: string; windowsHide: boolean; shell: false }) => ChildLike;
  killTree: (pid: number) => Promise<{ ok: boolean; error?: string }>;
  shell: string;
  tokens: () => string[];
  hubRevision: () => string | null;
  appendLog: (line: string) => void;
  resetLog: () => void;
  onPublished: () => void;
  timeoutMs: number;
  state: PublishState;
};

export type PublishRequest = {
  method: string;
  remoteAddress: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
};
export type PublishResponse = { status: number; json: unknown };

const header = (h: PublishRequest["headers"], name: string): string | undefined => {
  const v = h[name];
  return Array.isArray(v) ? v.join(",") : v;
};

export function redact(line: string, tokens: string[]): string {
  let out = line;
  for (const t of tokens) if (t.length >= 4) out = out.split(t).join("[redacted]");
  return out.replace(/(operator_token\s*[=:]\s*"?)[^"\s]+/gi, "$1[redacted]").replace(/(x-blender-bench-token"?\s*[=:]\s*"?)[^"\s,}]+/gi, "$1[redacted]");
}

function summary(state: PublishState) {
  return {
    state: state.state, dry_run: state.dry_run, started_iso: state.started_iso, finished_iso: state.finished_iso,
    revision: state.revision, exit_code: state.exit_code, log_tail: state.log.slice(-200),
  };
}

const bodyDryRun = (body: unknown): boolean => {
  let b = body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch { return false; } }
  return !!b && typeof b === "object" && (b as { dry_run?: unknown }).dry_run === true;
};

/** The guard chain, in the order the plan fixes. Returns the refusal, or null to proceed. */
export async function handlePublish(req: PublishRequest, deps: PublishDeps): Promise<PublishResponse> {
  const method = req.method.toUpperCase();
  // 1. dev mode only
  if (!deps.benchDev) return { status: 404, json: { error: "not found" } };
  // 2. loopback socket, and no forwarded-for that says otherwise
  if (!req.remoteAddress || !LOOPBACK.has(req.remoteAddress)) return { status: 403, json: { error: "publish is loopback-only" } };
  const xff = header(req.headers, "x-forwarded-for");
  if (xff !== undefined && xff.split(",").some((a) => !LOOPBACK.has(a.trim()))) {
    return { status: 403, json: { error: "publish is loopback-only" } };
  }
  if (method !== "GET" && method !== "POST") return { status: 405, json: { error: "method not allowed" } };

  if (method === "GET") {
    const pre = await preflightPublish(deps.git, deps.repoRoot, { hubRev: deps.hubRevision(), dryRun: false });
    return { status: 200, json: { ...summary(deps.state), preflight: pre } };
  }

  // 3. POST needs the dev header and a local Origin
  if (header(req.headers, "x-bench-dev") !== "1") return { status: 403, json: { error: "missing x-bench-dev header" } };
  const origin = header(req.headers, "origin");
  if (origin !== undefined) {
    let host = "";
    try { host = new URL(origin).hostname; } catch { /* invalid */ }
    if (host !== "127.0.0.1" && host !== "localhost") return { status: 403, json: { error: "foreign origin" } };
  }
  const dryRun = bodyDryRun(req.body);
  const running = () => deps.state.state === "running" || deps.state.state === "stopping";

  // 4-6. primary checkout, on master at master, runner code paths clean
  const checks = await preflightPublish(deps.git, deps.repoRoot, { hubRev: null, dryRun: true });
  if (!checks.ok) return { status: 409, json: { error: checks.reasons.join("; "), reasons: checks.reasons } };
  // 7. one publish at a time
  if (running()) return { status: 409, json: { error: "a publish is already running", ...summary(deps.state) } };
  // 8. nothing new to ship (a dry run is always allowed)
  if (!dryRun) {
    const again = await preflightPublish(deps.git, deps.repoRoot, { hubRev: deps.hubRevision(), dryRun: false });
    if (!again.ok) return { status: 409, json: { error: again.reasons.join("; "), reasons: again.reasons } };
  }

  const tokens = deps.tokens();
  const revision = await masterRevision(deps.git);
  // Re-check and claim with no await in between: two POSTs that both passed the guards above must not both spawn.
  if (running()) return { status: 409, json: { error: "a publish is already running", ...summary(deps.state) } };
  const st = deps.state;
  st.state = "running";
  st.dry_run = dryRun;
  st.started_iso = new Date(deps.now()).toISOString();
  st.finished_iso = null;
  st.exit_code = null;
  st.revision = revision;
  st.log = [];
  deps.resetLog();

  const script = path.join(deps.repoRoot, "scripts", "publish-runner.ps1");
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...(dryRun ? ["-DryRun"] : [])];
  const push = (raw: string) => {
    const line = redact(raw, tokens);
    st.log.push(line);
    if (st.log.length > RING) st.log.splice(0, st.log.length - RING);
    try { deps.appendLog(line); } catch { /* the ring buffer still has it */ }
  };
  const flushers: Array<() => void> = [];
  const pipe = (stream: ChildLike["stdout"]) => {
    let rest = "";
    stream?.on("data", (chunk) => {
      rest += chunk.toString();
      const parts = rest.split(/\r?\n/);
      rest = parts.pop() ?? "";
      for (const p of parts) push(p);
    });
    // The last line may have no trailing newline.
    flushers.push(() => { if (rest) push(rest); rest = ""; });
  };

  let finished = false;
  let timedOut = false;
  let exitGrace: ReturnType<typeof setTimeout> | undefined;
  const finish = (code: number | null, why?: string) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearTimeout(exitGrace);
    for (const f of flushers) f();
    if (why) push(why);
    const ok = code === 0 && !timedOut;
    st.exit_code = code;
    st.state = ok ? "succeeded" : "failed";
    st.finished_iso = new Date(deps.now()).toISOString();
    if (ok && !dryRun) deps.onPublished();
  };

  let child: ChildLike | undefined;
  // On timeout the slot stays claimed ("stopping") until the process is really gone, so a second publish
  // can never start while the first tree is still alive.
  const timer = setTimeout(() => {
    timedOut = true;
    push(`publish timed out after ${Math.round(deps.timeoutMs / 60000)} min; killing the process tree`);
    if (!child?.pid) { finish(null); return; }
    st.state = "stopping";
    void Promise.resolve(deps.killTree(child.pid)).then(
      (r) => { if (r && r.ok === false) push(`taskkill failed${r.error ? `: ${r.error}` : ""}; the publish process may still be running`); },
      (e) => push(`taskkill failed: ${e instanceof Error ? e.message : String(e)}; the publish process may still be running`),
    );
  }, deps.timeoutMs);
  timer.unref?.();
  try {
    child = deps.spawn(deps.shell, args, { cwd: deps.repoRoot, windowsHide: true, shell: false });
  } catch (error) {
    finish(null, `could not start ${deps.shell}: ${error instanceof Error ? error.message : String(error)}`);
    return { status: 500, json: { error: "could not start publish", ...summary(st) } };
  }
  pipe(child.stdout);
  pipe(child.stderr);
  child.on("error", (err) => finish(null, `publish process error: ${err.message}`));
  // "close" fires after the output streams end; if only "exit" arrives, finish after a short grace period.
  child.on("close", (code) => finish(code));
  child.on("exit", (code) => { exitGrace = setTimeout(() => finish(code), 2000); exitGrace.unref?.(); });
  return { status: 202, json: { started: true, ...summary(st) } };
}

// --- production wiring ----------------------------------------------------------------------------

function onPath(exe: string): boolean {
  return (process.env.PATH ?? "").split(path.delimiter).some((dir) => dir && fs.existsSync(path.join(dir, exe)));
}

function hubOperatorToken(): string | null {
  try {
    const text = fs.readFileSync(path.join(os.homedir(), ".blender-bench", "hub.toml"), "utf8");
    return /^\s*operator_token\s*=\s*"([^"]+)"/m.exec(text)?.[1] ?? null;
  } catch {
    return null;
  }
}

export function defaultPublishDeps(): PublishDeps {
  const repoRoot = defaultRepoRoot();
  const logFile = path.join(repoRoot, ".runner", "publish-last.log");
  return {
    benchDev: runnerEnabled(),
    repoRoot,
    git: defaultGit(repoRoot),
    now: Date.now,
    spawn: (cmd, args, opts) => spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] }) as unknown as ChildLike,
    killTree: (pid) => new Promise((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (err) => resolve(err ? { ok: false, error: err.message } : { ok: true }));
    }),
    shell: onPath("pwsh.exe") ? "pwsh.exe" : "powershell.exe",
    tokens: () => {
      const out: string[] = [];
      try { for (const r of loadRunnerRegistry()) if (r.token) out.push(r.token); } catch { /* none */ }
      const op = hubOperatorToken();
      if (op) out.push(op);
      return out;
    },
    hubRevision: () => getContentSyncStatus().hub?.package_revision ?? null,
    appendLog: (line) => { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, line + "\n"); },
    resetLog: () => { try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.writeFileSync(logFile, ""); } catch { /* best effort */ } },
    onPublished: () => { void import("./contentSyncEngine").then((m) => m.ensureContentSync()?.notePublished()); },
    timeoutMs: PUBLISH_TIMEOUT_MS,
    state: sharedState(),
  };
}
