import "server-only";
import path from "node:path";
import { normalizeSlug } from "./contestantLabel";
import { loadCurrentVersions } from "./currentVersions";
import { deriveMode, type RunMode } from "./modes";
import { computeCoverage, coverageCellKey, DEFAULT_COVERAGE_TARGET, type CoverageCell, type CoverageRun } from "./runCoverage";
import { computeDrift, type CurrentVersions, type RunDrift } from "./runDrift";
import { RunnerUnreachableError } from "./runnerPull";
import type { RunnerConnection } from "./runnerConnection";
import { listRuns, type RunSummary } from "./runsData";
import { upstreamRunnerUrl } from "./runnerProxy";
import { resolveRunsDir } from "./runsDir";
import { readRecord } from "./runSync";
import { LOCAL_RUNNER, isLoopbackUrl, runnerKey } from "./runnerMark";

/**
 * User intent: one place to see every run we have — the local library AND the
 * remote LAN runner — shown read-only (the background sync engine does the downloading),
 * how many runs each cell already has, and whether each run used the latest
 * prompts.
 *
 * Exists because the Eval Lab talks to ONE runner at a time: pointing it at the
 * LAN box hides the local library entirely. This module is the testable core;
 * the route stays a thin shell.
 */

export type RunOrigin = "local" | "both" | "remote-only";

export type UnifiedRun = {
  id: string;
  origin: RunOrigin;
  task: string;
  contestant: string;
  mode: RunMode;
  status: string;
  /** Null for remote-only runs: there is no local metrics.json to read yet. */
  drift: RunDrift | null;
  coverageKey: string;
  /** Full local detail when the run is on disk; null while remote-only. */
  local: RunSummary | null;
  /** Ids of the runners holding this run. Empty when it is local-only. */
  remoteOn: string[];
  /** Where the run was made (runnerMark key): "local" for this PC, else the runner's registry id. */
  ranOn: string;
};

/** One runner to list from. `connection` carries its own url + token. */
export type RunnerRef = {
  id: string;
  name: string;
  connection: RunnerConnection;
};

export type RunnerStatus = {
  id: string;
  name: string;
  reachable: boolean;
  error: string | null;
};

export type UnifiedCoverageCell = CoverageCell & { key: string };

export type UnifiedRunsResult = {
  runs: UnifiedRun[];
  coverage: UnifiedCoverageCell[];
  target: number;
  runnerReachable: boolean;
  /** Human-readable degradation notice; null when everything worked. */
  notice: string | null;
  /** Per-runner reachability. One entry even in single-connection mode. */
  runnerStatus: RunnerStatus[];
  /**
   * Each runner's own run listing exactly as its console answered (with includeListings). The Eval
   * Lab builds its RESULTS cards from these instead of listing every runner a second time.
   */
  listings?: RunnerListing[];
};

/** One runner's console run summaries; `id` is its registry id ("" for the lone active runner). */
export type RunnerListing = { id: string; name: string; url: string; reachable: boolean; runs: unknown[] };

type RemoteEntry = {
  run_id: string;
  task?: unknown;
  slug?: unknown;
  mode?: unknown;
  harness?: unknown;
  status?: unknown;
};

/** Listing Renderbox through the hub takes ~7 s; a dead runner behind a stale hub never answers. */
const LIST_TIMEOUT_MS = 20_000;

const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

async function listRemoteRuns(
  fetchImpl: typeof fetch,
  connection: RunnerConnection,
): Promise<RemoteEntry[]> {
  const url = upstreamRunnerUrl(["api", "runs"], "", connection);
  let response: Response;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), LIST_TIMEOUT_MS);
  try {
    response = await fetchImpl(url, {
      headers: connection.token ? { "x-blender-bench-token": connection.token } : undefined,
      cache: "no-store",
      // The hub can report a powered-off runner online and hold the relay open
      // forever; without a cap one dead runner stalls the whole fleet view.
      signal: deadline.signal,
    });
  } catch {
    // A raw fetch failure (box off, DNS, refused) carries no origin — wrap it so
    // the notice can name which runner is missing.
    throw new RunnerUnreachableError(url.origin, deadline.signal.aborted ? `no answer in ${LIST_TIMEOUT_MS / 1000} s` : undefined);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new RunnerUnreachableError(url.origin, `runner returned ${response.status} listing runs`);
  }
  const body = (await response.json()) as unknown;
  if (!Array.isArray(body)) return [];
  return body.filter((e): e is RemoteEntry => typeof (e as RemoteEntry)?.run_id === "string");
}

export type LoadUnifiedRunsOptions = {
  fetchImpl: typeof fetch;
  /** The active runner (listing only; this view never downloads — the sync engine does). */
  connection: RunnerConnection;
  /** Tests pass a temp repo root (runs under <root>/runs); omitted, the shared runs-dir resolver decides. */
  repoRoot?: string;
  target?: number;
  /** Injected in tests; defaults to reading the real tasks/harness tree. */
  current?: CurrentVersions;
  /**
   * List across these runners instead of just `connection`. Omit for the
   * single-connection view.
   */
  runners?: RunnerRef[];
  /** Also return each runner's raw listing (see UnifiedRunsResult.listings). */
  includeListings?: boolean;
};

/** List one runner. Never throws: a dead runner is a status, not an exception. */
async function listOneRunner(
  fetchImpl: typeof fetch,
  runner: RunnerRef,
): Promise<{ status: RunnerStatus; entries: RemoteEntry[] }> {
  try {
    const entries = await listRemoteRuns(fetchImpl, runner.connection);
    return {
      status: { id: runner.id, name: runner.name, reachable: true, error: null },
      entries,
    };
  } catch (error) {
    const origin = error instanceof RunnerUnreachableError
      ? error.origin
      : new URL(runner.connection.url).origin;
    return {
      status: {
        id: runner.id,
        name: runner.name,
        reachable: false,
        error: error instanceof RunnerUnreachableError && error.message
          ? `${origin}: ${error.message}`
          : `${origin} unreachable`,
      },
      entries: [],
    };
  }
}

export async function loadUnifiedRuns(options: LoadUnifiedRunsOptions): Promise<UnifiedRunsResult> {
  const { fetchImpl, connection } = options;
  const target = options.target ?? DEFAULT_COVERAGE_TARGET;

  // The runner being off must never fail the view — it degrades to the local
  // library plus a notice. With a fleet, one dead runner costs only its slice.
  let remote: RemoteEntry[] = [];
  let runnerReachable = true;
  let notice: string | null = null;
  let runnerStatus: RunnerStatus[] = [];
  /** run_id -> ids of the runners holding it. */
  const remoteOn = new Map<string, string[]>();
  const listings: RunnerListing[] = [];

  if (options.runners) {
    const listed = await Promise.all(
      options.runners.map((runner) => listOneRunner(fetchImpl, runner)),
    );
    runnerStatus = listed.map((entry) => entry.status);
    options.runners.forEach((runner, index) => listings.push({
      id: runner.id, name: runner.name, url: runner.connection.url,
      reachable: listed[index].status.reachable, runs: listed[index].entries,
    }));

    // Dedupe by run_id: the same run on two runners is one run, attributed to
    // both. This also covers the local-console-is-the-remote case, where a
    // runner's runs/ IS this repo's runs/.
    const byId = new Map<string, RemoteEntry>();
    for (const { status, entries } of listed) {
      for (const entry of entries) {
        if (!byId.has(entry.run_id)) byId.set(entry.run_id, entry);
        const holders = remoteOn.get(entry.run_id) ?? [];
        if (!holders.includes(status.id)) holders.push(status.id);
        remoteOn.set(entry.run_id, holders);
      }
    }
    remote = [...byId.values()];

    const down = runnerStatus.filter((entry) => !entry.reachable);
    runnerReachable = down.length === 0;
    if (down.length) {
      const names = down.map((entry) => entry.name).join(", ");
      notice = down.length === runnerStatus.length
        ? `No runner reachable (${names}) — showing local runs only.`
        : `Runner unreachable: ${names} — its runs are missing from this view.`;
    }
  } else {
    try {
      remote = await listRemoteRuns(fetchImpl, connection);
      runnerStatus = [{
        id: "active", name: new URL(connection.url).host, reachable: true, error: null,
      }];
      listings.push({ id: "", name: new URL(connection.url).host, url: connection.url, reachable: true, runs: remote });
    } catch (error) {
      runnerReachable = false;
      remote = [];
      const origin = error instanceof RunnerUnreachableError ? error.origin : connection.url;
      runnerStatus = [{
        id: "active", name: new URL(connection.url).host, reachable: false,
        error: `${origin} unreachable`,
      }];
      notice =
        error instanceof RunnerUnreachableError
          ? `Runner unreachable at ${error.origin} — showing local runs only.`
          : `Runner unreachable — showing local runs only.`;
    }
  }

  // Read-only: the background sync engine brings remote runs down, this view only reports.
  const runsDir = options.repoRoot ? path.join(options.repoRoot, "runs") : resolveRunsDir();
  const local = listRuns(runsDir);
  const known = options.runners ?? [{ id: "active", name: "", connection }];
  const loopbackIds = new Set(known.filter((runner) => isLoopbackUrl(runner.connection.url)).map((runner) => runner.id));
  /** A run sync copied down names its runner; a seeded run (made here, uploaded) does not. */
  const ranOn = (id: string, onDisk: boolean): string => {
    const record = onDisk ? readRecord(runsDir, id) : null;
    if (record && !record.seeded?.length) {
      const source = known.find((runner) => runner.id === record.runner_id);
      return source ? runnerKey({ id: source.id, url: source.connection.url }) : record.runner_id;
    }
    if (onDisk) return LOCAL_RUNNER;
    return (remoteOn.get(id) ?? []).find((holder) => !loopbackIds.has(holder)) ?? LOCAL_RUNNER;
  };
  const current = options.current ?? loadCurrentVersions();

  const remoteById = new Map(remote.map((entry) => [entry.run_id, entry]));
  const runs: UnifiedRun[] = [];

  for (const run of local) {
    runs.push({
      id: run.id,
      // "both" = a remote runner holds it too; the dev PC's own console (loopback) lists this
      // same runs/ folder, so its copy is not a second place.
      origin: (remoteOn.get(run.id) ?? []).some((holder) => !loopbackIds.has(holder))
        || (!options.runners && remoteById.has(run.id) && !isLoopbackUrl(connection.url)) ? "both" : "local",
      task: run.task,
      contestant: run.contestant,
      mode: run.mode,
      status: run.status,
      drift: computeDrift(
        {
          task: run.task,
          mode: run.mode,
          promptVersionRecorded: run.promptVersionRecorded,
          promptBlocks: run.promptBlocks,
          systemPromptVersion: run.systemPromptVersion,
          harnessPromptVersion: run.harnessPromptVersion,
          categorySystemPromptId: run.categorySystemPromptId,
          categorySystemPromptVersion: run.categorySystemPromptVersion,
        },
        current,
      ),
      coverageKey: coverageCellKey(run.task, run.contestant, run.mode),
      local: run,
      remoteOn: remoteOn.get(run.id) ?? [],
      ranOn: ranOn(run.id, true),
    });
  }

  const localIds = new Set(local.map((run) => run.id));
  for (const entry of remote) {
    if (localIds.has(entry.run_id)) continue;
    // Not on disk yet: the sync engine has not brought it down (or it is deliberately absent).
    // Identity comes from the runner's own summary, normalized the same way
    // runsData normalizes local slugs so the two merge into one contestant.
    const task = str(entry.task) ?? "(unknown)";
    const slug = str(entry.slug);
    const contestant = slug ? normalizeSlug(slug) : "(unknown)";
    const mode = deriveMode(entry.mode, entry.harness);
    runs.push({
      id: entry.run_id,
      origin: "remote-only",
      task,
      contestant,
      mode,
      status: str(entry.status) ?? "unknown",
      drift: null,
      coverageKey: coverageCellKey(task, contestant, mode),
      local: null,
      remoteOn: remoteOn.get(entry.run_id) ?? [],
      ranOn: ranOn(entry.run_id, false),
    });
  }

  // Coverage counts the MERGED set, so a successful run that exists on the
  // runner but isn't local yet still counts (user decision, 2026-07-17):
  // coverage answers "how many runs exist for this cell", not "how many are on
  // this disk". The sync engine normally brings them down anyway, so remote-only is a
  // transient state — and the number should not dip because a sync failed.
  const coverageRuns: CoverageRun[] = runs.map((run) => ({
    task: run.task,
    contestant: run.contestant,
    mode: run.mode,
    status: run.status,
    staleEpoch: run.drift?.axes.task.state === "stale",
  }));
  const coverage = [...computeCoverage(coverageRuns, target).entries()].map(([key, cell]) => ({
    ...cell,
    key,
  }));

  // Newest first — run ids end in a sortable YYYYMMDD-HHMMSS stamp.
  runs.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));

  return {
    runs, coverage, target, runnerReachable, notice, runnerStatus,
    ...(options.includeListings ? { listings } : {}),
  };
}
