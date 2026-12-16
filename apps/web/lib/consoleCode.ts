// User intent: Eval Lab tells the operator when the LOCAL console is running older code than the checkout (the console
// reports it in /api/health "code"), so a 500 on the run list or a refused splat job reads as "restart the console"
// instead of a mystery (2026-11-30). Remote runners update through the hub and are never judged here.
import { isLoopbackUrl } from "./runnerMark";

export type ConsoleCodeReport = {
  state: "fresh" | "stale" | "unknown";
  reason: string | null;
  commitsBehind: number | null;
  files: string[];
};

/** The `code` object of a console's /api/health body; null for a console that predates it or a shape we don't know. */
export function parseConsoleCode(health: unknown): ConsoleCodeReport | null {
  const code = (health as { code?: unknown } | null)?.code as Record<string, unknown> | undefined;
  if (!code || typeof code !== "object") return null;
  const state = code.state === "fresh" || code.state === "stale" || code.state === "unknown" ? code.state : null;
  if (!state) return null;
  return {
    state,
    reason: typeof code.reason === "string" ? code.reason : null,
    commitsBehind: typeof code.commits_behind === "number" ? code.commits_behind : null,
    files: Array.isArray(code.files) ? code.files.filter((f): f is string => typeof f === "string") : [],
  };
}

export type ProbedRunner = { url: string; health?: { reachable?: boolean; code?: ConsoleCodeReport | null } | null };

export type ConsoleNotice = { headline: string; reason: string; files: string[]; restart: string };

/** The notice for a stale local console, or null (fresh, unknown, unreachable, or no local console registered). */
export function staleLocalConsoleNotice(runners: ProbedRunner[]): ConsoleNotice | null {
  for (const runner of runners) {
    if (!isLoopbackUrl(runner.url)) continue;
    const code = runner.health?.reachable ? runner.health.code : null;
    if (code?.state !== "stale") continue;
    return {
      headline: "LOCAL CONSOLE RUNS OLDER CODE",
      reason: code.reason ?? "the checkout changed since it started",
      files: code.files,
      restart: "Restart it from the station window (Console, Restart). Until then the run list or splat jobs can fail. Restarting interrupts a running eval.",
    };
  }
  return null;
}
