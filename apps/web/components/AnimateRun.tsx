// User intent: ANIMATE on Eval Lab runs (card, detail, multi-select) with the reason printed when it is off, an "animated ×N"
// list on a source run and a Source card on an animated run. All decisions come from lib/animateRuns; this only renders them.
"use client";
import { useState } from "react";
import { repLabel, sourceChips, type AnimateState } from "@/lib/animateRuns";
import { runnerPath, type FleetRun } from "@/lib/evalWorkspace";
import styles from "./EvalWorkspace.module.css";

export type AnimateApi = {
  stateOf: (run: FleetRun) => AnimateState;
  onAnimate: (runIds: string[]) => void;
  /** Run ids whose animation is being queued right now. */
  queuing: ReadonlySet<string>;
  /** Animated versions made from a run, newest first. */
  versionsOf: (runId: string) => FleetRun[];
  runById: (runId: string) => FleetRun | undefined;
  onOpen: (runId: string, runnerId: string) => void;
};

/** ANIMATE for one run: hidden when nothing is on offer, disabled when it cannot be done (AnimateReason prints why). */
export function AnimateButton({ run, api }: { run: FleetRun; api: AnimateApi }) {
  const state = api.stateOf(run);
  if (state.kind === "none") return null;
  const busy = api.queuing.has(run.run_id);
  if (state.kind === "blocked") return <button className="bl-btn" disabled title={`Cannot animate: ${state.reason}`}>ANIMATE</button>;
  return <button className="bl-btn hot" disabled={api.queuing.size > 0} title={`Open this run's scene on ${state.target.name} and ask the same model to animate it (one paid run). Asks first.`} onClick={() => api.onAnimate([run.run_id])}>{busy ? "QUEUING…" : "ANIMATE"}</button>;
}

/** Why ANIMATE is disabled for a run, as a visible line (never only a tooltip); nothing when it is on offer or not applicable. */
export function AnimateReason({ run, api }: { run: FleetRun; api: AnimateApi }) {
  const state = api.stateOf(run);
  return state.kind === "blocked" ? <small className={styles.animateNote} data-testid="animate-reason">Cannot animate: {state.reason}</small> : null;
}

/** "ANIMATED ×N" on a source run; opens the list of its animated versions in place. */
export function AnimatedBadge({ run, api }: { run: FleetRun; api: AnimateApi }) {
  const [open, setOpen] = useState(false);
  const versions = api.versionsOf(run.run_id);
  if (!versions.length) return null;
  return <>
    <button type="button" className={styles.animatedBadge} aria-expanded={open} title="Animated versions of this run: click to list them" onClick={() => setOpen(!open)}>ANIMATED ×{versions.length}</button>
    {open && <AnimatedVersionsList versions={versions} api={api} />}
  </>;
}

export function AnimatedVersionsList({ versions, api }: { versions: FleetRun[]; api: AnimateApi }) {
  if (!versions.length) return null;
  return <div className={styles.animatedList} data-testid="animated-versions"><b>ANIMATED VERSIONS</b>{versions.map((version) => <div key={version.run_id}>
    <span className={version.status === "ok" ? styles.ok : styles.bad}>{version.status ?? "?"}</span>
    <button type="button" className="bl-btn" title={version.run_id} onClick={() => api.onOpen(version.run_id, version.runner_id)}>OPEN {repLabel(version) ?? "RUN"}</button>
    <code>{version.run_id}</code>
  </div>)}</div>;
}

/** "ANIMATED · from r1" on a variant run's card: the link back to the scene it started from. */
export function AnimatedFrom({ run, api }: { run: FleetRun; api: AnimateApi }) {
  if (!run.variant && !run.source_run_id) return null;
  const source = run.source_run_id ? api.runById(run.source_run_id) : undefined;
  return <span className={styles.animatedFrom}>ANIMATED{run.source_run_id ? <> · {source
    ? <button type="button" className={styles.linkButton} title={`Open the run it started from: ${source.run_id}`} onClick={() => api.onOpen(source.run_id, source.runner_id)}>from {repLabel(source) ?? "source"}</button>
    : <span title={run.source_run_id}>source not listed</span>}</> : null}</span>;
}

/** The detail view's Source card for an animated run: the scene it started from, a link, and what became of that run. */
export function SourceCard({ run, variantBlock, api }: { run: FleetRun; variantBlock: Record<string, unknown> | null; api: AnimateApi }) {
  const sourceId = run.source_run_id ?? (typeof variantBlock?.source_run_id === "string" ? variantBlock.source_run_id : null);
  if (!sourceId) return null;
  const source = api.runById(sourceId) ?? null;
  const chips = sourceChips(source, variantBlock);
  return <section className={styles.sourceCard} data-testid="source-card">
    <b>SOURCE · the scene this was animated from</b>
    {source?.has_hero && <img src={runnerPath(`runs/${encodeURIComponent(source.run_id)}/renders/hero.png`, source.runner_id)} alt="Source scene" loading="lazy" />}
    <div>{source
      ? <button type="button" className="bl-btn" onClick={() => api.onOpen(source.run_id, source.runner_id)}>OPEN SOURCE {repLabel(source) ?? ""}</button>
      : <code>{sourceId}</code>}
      {chips.map((chip) => <span key={chip.label} className={chip.tone === "warn" ? styles.limitBadge : styles.versionBadge} title={chip.title}>{chip.label}</span>)}</div>
  </section>;
}
