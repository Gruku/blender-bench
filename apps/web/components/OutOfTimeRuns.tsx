// User intent: one place in the Eval Lab that lists every run which stopped at its time or tool-call limit,
// across all runners, says how long it worked against its limit, whether it can be finished and (if not)
// why, and finishes one or many on the runner that holds each. It informs; it never changes voting.
"use client";

import { finishState, hitLimit, lastAttemptNote, limitInfo, runStartedAt, type FleetRun } from "@/lib/evalWorkspace";
import TaskName from "./TaskName";
import styles from "./EvalWorkspace.module.css";

/** When the run stopped, in the viewer's own time zone; the run id's stamp stands in for old runs. */
function stoppedAt(run: FleetRun): string {
  const when = run.finished_at ? new Date(run.finished_at) : runStartedAt(run);
  return when && !Number.isNaN(when.getTime()) ? when.toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "unknown";
}

export default function OutOfTimeRuns({ runs, titleOf, selected, onToggle, onFinish, finishingIds }: {
  /** Every run the page lists (already narrowed by the runner filter); this view keeps the ones that hit a limit. */
  runs: FleetRun[];
  /** The title a person reads for a task id (null when unknown). */
  titleOf: (taskId: string | null | undefined) => string | null;
  selected: Set<string>;
  onToggle: (runId: string) => void;
  onFinish: (runIds: string[]) => void;
  /** Runs whose FINISH request is in flight. */
  finishingIds: ReadonlySet<string>;
}) {
  const limited = runs.filter(hitLimit);
  const finishable = limited.filter((run) => finishState(run).can);
  const picked = finishable.filter((run) => selected.has(run.run_id));
  const busy = finishingIds.size > 0;
  return (
    <div data-testid="out-of-time-view">
      <div className={styles.resultActions}>
        <button
          className="bl-btn hot"
          disabled={busy || picked.length === 0}
          title="Queue a FINISH on the runner that holds each selected run"
          onClick={() => onFinish(picked.map((run) => run.run_id))}
        >
          {busy ? "QUEUING…" : `FINISH SELECTED (${picked.length})`}
        </button>
        <button
          className="bl-btn"
          disabled={finishable.length === 0}
          onClick={() => {
            const all = finishable.every((run) => selected.has(run.run_id));
            for (const run of finishable) if (all === selected.has(run.run_id)) onToggle(run.run_id);
          }}
        >
          {finishable.length > 0 && finishable.every((run) => selected.has(run.run_id)) ? "CLEAR SELECTION" : `SELECT ALL THAT CAN FINISH (${finishable.length})`}
        </button>
      </div>
      <p className={styles.limitNote}>
        Runs that stopped because they hit their time or tool-call limit, not because the model said it was done.
        They stay in voting as they are; FINISH continues the same conversation and saved scene with the budget left.
      </p>
      {limited.length === 0 ? (
        <div className={styles.runsEmpty}>No run has hit its time or tool-call limit.</div>
      ) : (
        <div className={`${styles.matrixWrap} ${styles.limitWrap}`}>
          <table className={`${styles.runsTable} ${styles.limitTable}`}>
            <thead>
              <tr>
                <th aria-label="Select" />
                <th>MODEL</th>
                <th>TASK</th>
                <th>HELD BY</th>
                <th>WORKING TIME</th>
                <th>STOPPED</th>
                <th>CAN FINISH?</th>
                <th aria-label="Action" />
              </tr>
            </thead>
            <tbody>
              {limited.map((run) => {
                const info = limitInfo(run);
                const state = finishState(run);
                const finishing = finishingIds.has(run.run_id);
                return (
                  <tr key={run.run_id} data-testid="out-of-time-row">
                    <td data-label="">
                      <input
                        type="checkbox"
                        aria-label={`Select run ${run.run_id}`}
                        disabled={!state.can}
                        checked={selected.has(run.run_id)}
                        onChange={() => onToggle(run.run_id)}
                      />
                    </td>
                    <td data-label="MODEL"><b>{run.slug ?? run.model ?? "?"}</b> <span className={styles.limitBadge}>{info.marker}</span></td>
                    <td data-label="TASK" title={run.run_id}><TaskName id={run.task} title={titleOf(run.task)} /></td>
                    <td data-label="HELD BY">
                      {run.held_by.length === 0 ? "—" : run.held_by.map((name) => <span key={name} className={styles.heldBy}>{name}</span>)}
                    </td>
                    <td data-label="WORKING TIME">
                      <b>{info.working ?? "—"}</b>
                      <small className={styles.limitSub}>{[info.calls, info.total].filter(Boolean).join(" · ")}</small>
                    </td>
                    <td data-label="STOPPED">{stoppedAt(run)}</td>
                    <td data-label="CAN FINISH?" className={state.can ? styles.ok : styles.bad}>
                      {state.can ? `YES, on ${state.runner}` : `NO: ${state.reason}`}
                      {run.resume_count ? <small className={styles.limitSub}>already continued {run.resume_count}×</small> : null}
                      {lastAttemptNote(run) ? <small className={styles.limitSub}>{lastAttemptNote(run)}</small> : null}
                    </td>
                    <td data-label="">
                      <button
                        className="bl-btn hot"
                        disabled={!state.can || busy}
                        title={state.can ? `Continue this run on ${state.runner} with the budget it has left` : state.reason}
                        onClick={() => onFinish([run.run_id])}
                      >
                        {finishing ? "QUEUING…" : "FINISH"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
