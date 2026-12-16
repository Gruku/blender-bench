"use client";
import { TaskAnimIcon } from "./animatedTasksContext";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import styles from "./EvalWorkspace.module.css";
import { SyncStrip } from "./SyncStrip";
import RunnerChip from "./RunnerChip";
import { ALL_RUNNERS, LOCAL_RUNNER, matchesRunner } from "@/lib/runnerMark";

/**
 * User intent: one place to see every run we have — the local library AND the
 * remote runner — read-only (the background sync downloads), how
 * many runs each cell already has, and whether each run used the latest prompts.
 *
 * Reads /api/dev/runs-unified. Presentation only: every decision (what is stale,
 * what counts as a rep) is made server-side in runDrift/runCoverage.
 */

type AxisState = "current" | "compatible" | "stale" | "unknown";
type DriftAxis = "task" | "system" | "harness" | "blocks" | "category";
type AxisDrift = { state: AxisState; ran: string | null; latest: string | null };
type RunDrift = { axes: Record<DriftAxis, AxisDrift>; overall: "green" | "stale" | "unknown" };

export type UnifiedRun = {
  id: string;
  origin: "local" | "both" | "remote-only";
  task: string;
  contestant: string;
  mode: string;
  status: string;
  coverageKey: string;
  drift: RunDrift | null;
  /** Runner the run was made on (runnerMark key); absent from an older server. */
  ranOn?: string;
};

export type CoverageCell = {
  key: string;
  task: string;
  contestant: string;
  mode: string;
  ok: number;
  total: number;
  target: number;
  under: boolean;
};

export type UnifiedRunsPayload = {
  runs: UnifiedRun[];
  coverage: CoverageCell[];
  target: number;
  runnerReachable: boolean;
  notice: string | null;
};

const AXES: DriftAxis[] = ["task", "system", "harness", "blocks", "category"];

const ORIGIN_LABEL: Record<UnifiedRun["origin"], string> = {
  local: "LOCAL",
  both: "SYNCED",
  "remote-only": "REMOTE-ONLY",
};

const DRIFT_LABEL = { green: "LATEST", stale: "STALE", unknown: "UNKNOWN" } as const;

function driftClass(overall: RunDrift["overall"]): string {
  if (overall === "green") return styles.driftGreen;
  if (overall === "stale") return styles.driftStale;
  return styles.driftUnknown;
}

function originClass(origin: UnifiedRun["origin"]): string {
  if (origin === "both") return styles.originBoth;
  if (origin === "remote-only") return styles.originRemote;
  return "";
}

/** "v7 → v8" for a stale axis; a bare value when it matches; "—" when unrecorded. */
function axisText(axis: AxisDrift): string {
  const ran = axis.ran ?? "—";
  if (axis.state === "stale") return `${ran} → ${axis.latest ?? "—"}`;
  if (axis.state === "compatible") return `${ran} (latest ${axis.latest ?? "—"}; compatible, no breaking change)`;
  if (axis.state === "unknown") return `${ran} (latest ${axis.latest ?? "—"})`;
  return ran || "—";
}

export function RunsPanel({ runnerFilter = ALL_RUNNERS, labelFor = (key: string) => (key === LOCAL_RUNNER ? "Local" : key) }: {
  /** The page-wide RUNNER filter: rows from other runners are hidden, and the count says so. */
  runnerFilter?: string;
  labelFor?: (key: string) => string;
} = {}) {
  const [target, setTarget] = useState(3);
  const [data, setData] = useState<UnifiedRunsPayload | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  /**
   * Requests do not finish in order: a slow listing can land long after a
   * later, cheaper one. Without this guard a stale reply repaints the table with
   * the wrong target — e.g. every cell showing 1/1 while the input reads 12.
   */
  const latest = useRef(0);

  const load = useCallback(async (n: number) => {
    const seq = ++latest.current;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/dev/runs-unified?n=${n}&source=all`, { cache: "no-store" });
      const body = await response.json();
      if (seq !== latest.current) return; // superseded — drop it
      if (!response.ok) throw new Error(body?.error || "Could not load runs.");
      setData(body as UnifiedRunsPayload);
    } catch (err) {
      if (seq !== latest.current) return;
      setError(err instanceof Error ? err.message : "Could not load runs.");
    } finally {
      // Only the newest request owns the busy flag; an older one settling must
      // not signal "done" while the current sync is still running.
      if (seq === latest.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load(target);
  }, [load, target]);

  const rows = useMemo(
    () => (data?.runs ?? []).filter((run) => matchesRunner(runnerFilter, run.ranOn ?? LOCAL_RUNNER)),
    [data, runnerFilter],
  );
  const coverage = useMemo(
    () => new Map((data?.coverage ?? []).map((cell) => [cell.key, cell])),
    [data],
  );

  return (
    <section className={styles.panel}>
      <div className={styles.panelHead}>
        <h2>RUNS</h2>
        <p>Everything we have — local library and remote runner, merged. Finished runs sync in the background.</p>
      </div>

      <div className={styles.runsBar}>
        <label className={styles.runsN}>
          TARGET N
          <input
            type="number"
            min={1}
            max={100}
            aria-label="Target runs per cell"
            value={target}
            onChange={(event) => {
              const next = Number(event.target.value);
              if (Number.isInteger(next) && next >= 1 && next <= 100) setTarget(next);
            }}
          />
        </label>
        <span className={styles.runsCount}>{data ? `${rows.length}${rows.length !== data.runs.length ? ` OF ${data.runs.length}` : ""} RUNS · ${data.coverage.length} CELLS` : ""}</span>
        <span className={styles.spacer} />
        <button className="bl-btn" disabled={busy} onClick={() => void load(target)}>
          {busy ? "LOADING…" : "REFRESH"}
        </button>
      </div>

      <SyncStrip onSynced={() => void load(target)} />

      {error && <div className={styles.offline}><b>COULD NOT LOAD RUNS.</b> {error}</div>}

      {!busy && data && !data.runnerReachable && data.notice && (
        <div className={`${styles.runsSync} ${styles.runsSyncOffline}`}>
          {data.notice}
          {/* Only claim the runner's runs are missing when they actually are —
              a mid-sync failure still renders the rows it already listed. */}
          {!data.runs.some((run) => run.origin !== "local") && (
            <small>The local library is shown below. Start the runner to see its runs.</small>
          )}
        </div>
      )}

      {data && data.runs.length === 0 && !busy && (
        <div className={styles.runsEmpty}>
          No runs yet.<br />Queue one from the RUN tab, or connect a runner and its results sync in.
        </div>
      )}

      {data && data.runs.length > 0 && rows.length === 0 && !busy && (
        <div className={styles.runsEmpty}>No runs from {labelFor(runnerFilter)}. Choose RUNNER: All to see every runner.</div>
      )}

      {data && rows.length > 0 && (
        <div className={styles.matrixWrap}>
          <table className={styles.runsTable}>
            <thead>
              <tr>
                <th>RUN</th>
                <th>RAN ON</th>
                <th>WHERE</th>
                <th>TASK</th>
                <th>CONTESTANT</th>
                <th>MODE</th>
                <th>STATUS</th>
                <th>PROMPTS</th>
                <th>HAVE</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((run) => {
                const cell = coverage.get(run.coverageKey);
                const expanded = open === run.id;
                return (
                  <tr key={run.id}>
                    <td className={styles.runId} title={run.id}>{run.id}</td>
                    <td><RunnerChip runnerKey={run.ranOn ?? LOCAL_RUNNER} label={labelFor(run.ranOn ?? LOCAL_RUNNER)} /></td>
                    <td>
                      <span className={`${styles.origin} ${originClass(run.origin)}`}>
                        {ORIGIN_LABEL[run.origin]}
                      </span>
                    </td>
                    <td><b>{run.task}</b> <TaskAnimIcon task={run.task} /></td>
                    <td>{run.contestant}</td>
                    <td>{run.mode}</td>
                    <td className={run.status === "ok" ? styles.ok : styles.bad}>{run.status}</td>
                    <td>
                      {run.drift ? (
                        <>
                          <button
                            className={styles.driftRow}
                            aria-expanded={expanded}
                            onClick={() => setOpen(expanded ? null : run.id)}
                          >
                            <span className={`${styles.drift} ${driftClass(run.drift.overall)}`}>
                              {DRIFT_LABEL[run.drift.overall]}
                            </span>
                          </button>
                          {expanded && (
                            <div className={styles.driftAxes} data-testid="drift-axes">
                              {AXES.map((axis) => {
                                const value = run.drift!.axes[axis];
                                return (
                                  <div
                                    key={axis}
                                    className={`${styles.driftAxis} ${value.state === "stale" ? styles.axisStale : ""}`}
                                  >
                                    <b>{axis}</b>
                                    <span className={`${styles.drift} ${driftClass(
                                      value.state === "current" || value.state === "compatible" ? "green" : value.state === "stale" ? "stale" : "unknown",
                                    )}`}>
                                      {value.state.toUpperCase()}
                                    </span>
                                    <span className={styles.axisRan}>{axisText(value)}</span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </>
                      ) : (
                        // Not on disk yet, so there is no metrics.json to read.
                        <span className={styles.driftNone} title="Not pulled yet — no local metrics to compare">—</span>
                      )}
                    </td>
                    <td className={styles.num}>
                      {cell ? (
                        <span
                          className={`${styles.cov} ${cell.under ? "" : styles.covDone}`}
                          title={`${cell.ok} of ${cell.target} successful runs for ${cell.task} · ${cell.contestant} · ${cell.mode}`}
                        >
                          {cell.ok}/{cell.target}
                          {!cell.under && <span className={styles.covTick}>✓</span>}
                        </span>
                      ) : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default RunsPanel;
