import { defaultRepoRoot } from "@/lib/repoRoot";
import { loadRunnerRegistry } from "@/lib/runnerConnection";
import { runnerEnabled, upstreamRunnerUrl } from "@/lib/runnerProxy";
import { resolveRunsDir } from "@/lib/runsDir";
import { getSplatController } from "@/lib/splatControl";
import { listTasks } from "@/lib/tasksData";
import { taskDeliverable, type Deliverable } from "@/lib/autoView";
import { attachDeliverables } from "@/lib/splatReleaseShared";
import {
  attachControl,
  attachSplatJobs,
  loadManifest,
  loadSplatRuns,
  loadWorkstreams,
  summarizeRuns,
  type SplatRunRow,
} from "@/lib/splatRelease";

/**
 * User intent: READ-ONLY feed for the /dev/splats release tracker. Combines the local runs/ tree,
 * each registered runner's splat jobs, taskmaster workstreams and data/splat-release.json.
 * A dead runner degrades to an "unreachable" entry, never an error.
 */
export const dynamic = "force-dynamic";

const RUNNER_TIMEOUT_MS = 8_000;

interface RunnerReport {
  id: string;
  name: string;
  reachable: boolean;
  hostname?: string;
  /** health.capabilities.job_types.splat === "ok": this runner can run splat jobs. */
  splat_capable: boolean;
  /** Why the LAN path (needed for seeding) may not work, from the runner's own health. */
  lan?: string;
  jobs: { running: number; pending: number; failed: number; done: number };
  error?: string;
}

async function getJson(url: URL, token: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: token ? { "x-blender-bench-token": token } : {},
    cache: "no-store",
    signal: AbortSignal.timeout(RUNNER_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export async function GET() {
  if (!runnerEnabled()) return Response.json({ error: "not found" }, { status: 404 });

  const root = defaultRepoRoot();
  const control = getSplatController().status();
  let rows: SplatRunRow[] = attachControl(loadSplatRuns(resolveRunsDir()), control.entries);
  // Every task with a scene gets a splat (GLB-deliverable ones too, ruling 2026-11-30); the rows carry each task's deliverable.
  let deliverables: Map<string, Deliverable>;
  let defaultViews: Map<string, "2d" | "3d">;
  try {
    const tasks = listTasks(undefined, { variants: true });
    deliverables = new Map(tasks.map((task) => [task.id, taskDeliverable(task)]));
    defaultViews = new Map(tasks.flatMap((task) => task.defaultView ? [[task.id, task.defaultView] as const] : []));
  } catch { deliverables = new Map(); defaultViews = new Map(); }
  rows = attachDeliverables(rows, (task) => deliverables.get(task) ?? null).map((row) => ({ ...row, defaultView: defaultViews.get(row.task) }));
  const manifest = loadManifest(root);
  const runners: RunnerReport[] = [];

  const reports = await Promise.all(
    loadRunnerRegistry().map(async (entry) => {
      const connection = { url: entry.url, token: entry.token, source: entry.source };
      const report: RunnerReport = {
        id: entry.id,
        name: entry.name,
        reachable: false,
        splat_capable: false,
        jobs: { running: 0, pending: 0, failed: 0, done: 0 },
      };
      try {
        const [health, jobs] = await Promise.all([
          getJson(upstreamRunnerUrl(["api", "health"], "", connection), entry.token),
          getJson(upstreamRunnerUrl(["api", "jobs"], "?type=splat", connection), entry.token),
        ]);
        report.reachable = true;
        const h = health as { hostname?: unknown; capabilities?: { job_types?: Record<string, unknown> }; lan?: { tls_port?: unknown; firewall?: unknown; profile?: unknown } };
        report.hostname = typeof h?.hostname === "string" ? h.hostname : undefined;
        report.splat_capable = h?.capabilities?.job_types?.splat === "ok";
        if (h?.lan && h.lan.tls_port == null) report.lan = "no LAN listener";
        else if (h?.lan?.firewall === "missing") report.lan = "LAN firewall rule missing";
        else if (h?.lan?.profile === "Public") report.lan = "runner network profile is Public";
        return { report, jobs, label: report.hostname ?? entry.name };
      } catch (error) {
        report.error = error instanceof Error ? error.message : "unreachable";
        return { report, jobs: null, label: entry.name };
      }
    }),
  );
  for (const { report, jobs, label } of reports) {
    runners.push(report);
    if (!Array.isArray(jobs)) continue;
    rows = attachSplatJobs(rows, jobs, label, report.id);
    for (const job of jobs as { type?: string; status?: string }[]) {
      if (job.type !== "splat") continue;
      if (job.status === "running") report.jobs.running += 1;
      else if (job.status === "pending" || job.status === "queued") report.jobs.pending += 1;
      else if (job.status === "error" || job.status === "failed") report.jobs.failed += 1;
      else report.jobs.done += 1;
    }
  }

  return Response.json(
    {
      generated_at: new Date().toISOString(),
      title: manifest.title ?? "Splats release",
      totals: summarizeRuns(rows),
      runs: rows,
      runners,
      control: { active: control.active },
      workstreams: loadWorkstreams(root, manifest.workstreams),
      checks: manifest.checks,
    },
    { headers: { "cache-control": "no-store" } },
  );
}
