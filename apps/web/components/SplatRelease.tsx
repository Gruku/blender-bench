"use client";
// User intent: one dev page that shows how far the Splats release is — runs through the splat stages,
// the runner's live jobs, the workstreams and the page/data checklist — refreshed without a reload.
import { useCallback, useEffect, useMemo, useState } from "react";
import styles from "./SplatRelease.module.css";
import { DEV_WRITE_HEADERS } from "@/lib/devWriteHeader";
import {
  DEFAULT_PROCESS_COUNT,
  MAX_PROCESS_PER_CLICK,
  isNotStarted,
  isProcessable,
  jobPreviewUrl,
  pickProcessIds,
  processState,
  SPLAT_STAGES,
  STAGE_LABEL,
  type ChecklistItem,
  type SplatRunRow,
  type StageTotals,
  type WorkstreamRow,
} from "@/lib/splatReleaseShared";

interface RunnerReport {
  id: string;
  name: string;
  reachable: boolean;
  hostname?: string;
  splat_capable: boolean;
  lan?: string;
  jobs: { running: number; pending: number; failed: number; done: number };
  error?: string;
}
interface Feed {
  generated_at: string;
  title: string;
  totals: StageTotals;
  runs: SplatRunRow[];
  runners: RunnerReport[];
  control?: { active: boolean };
  workstreams: WorkstreamRow[];
  checks: ChecklistItem[];
}

const REFRESH_MS = 15_000;
const REFRESH_ACTIVE_MS = 3_000; // while runs are being seeded the bar should move
const COUNTS = [5, 10, 25, 50] as const;
type Scope = "filtered" | "next";
type Outcome = { accepted: string[]; already: string[]; rejected: { run_id: string; reason: string }[] };
const PAGE = 100;
type Filter = "all" | "todo" | "active" | "failed" | "blank" | "done";
const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "ALL" },
  { key: "todo", label: "NOT STARTED" },
  { key: "active", label: "IN PROGRESS" },
  { key: "failed", label: "FAILED" },
  { key: "blank", label: "BLANK (SKIPPED)" },
  { key: "done", label: "COMPRESSED+" },
];
const CHECK_CLASS: Record<ChecklistItem["status"], string> = { done: styles.ok, doing: styles.warn, blocked: styles.bad, todo: styles.pill };
const GROUPS: { key: ChecklistItem["group"]; label: string }[] = [
  { key: "pipeline", label: "PIPELINE" },
  { key: "data", label: "DATA" },
  { key: "pages", label: "PAGES" },
];

function matches(row: SplatRunRow, filter: Filter): boolean {
  const state = processState(row)?.state;
  const active = state === "seeding" || state === "queued" || state === "running";
  const failed = state === "failed" || Boolean(row.error);
  if (filter === "active") return active;
  if (filter === "failed") return failed;
  if (filter === "blank") return state === "blank";
  if (filter === "done") return row.stages.lod;
  if (filter === "todo") return !row.reached && !active && !failed && state !== "blank";
  return true;
}

const CHIP_CLASS: Record<string, string> = { running: styles.chipRunning, done: styles.chipDone, failed: styles.chipFailed };

/** Live view of one running splat job: stage chips, stage bar, numbers and the console's latest picture. */
function RunningJob({ row }: { row: SplatRunRow }) {
  const job = row.job;
  const [broken, setBroken] = useState<string | null>(null);
  if (!job?.progress) {
    return (
      <div className={styles.runningRow}>
        <div className={styles.thumb}><span className={styles.muted}>no picture yet</span></div>
        <div className={styles.runningText}>
          <b title={row.id}>{row.id}</b>
          <span className={styles.muted}>running{job?.runner ? ` @ ${job.runner}` : ""}, no progress reported yet</span>
        </div>
      </div>
    );
  }
  const p = job.progress;
  const url = jobPreviewUrl(job);
  return (
    <div className={styles.runningRow}>
      <div className={styles.thumb}>
        {url && broken !== url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={url} alt={p.previewLabel || "latest picture"} title={p.previewLabel} onError={() => setBroken(url)} />
        ) : (
          <span className={styles.muted}>no picture yet</span>
        )}
      </div>
      <div className={styles.runningText}>
        <div className={styles.runningHead}>
          <b title={row.id}>{row.id}</b>
          <span className={`${styles.pill} ${styles.warn}`}>{p.stage.toUpperCase()}</span>
          {job.runner ? <span className={styles.muted}>@ {job.runner}</span> : null}
          {p.stale ? <span className={`${styles.pill} ${styles.bad}`}>NO UPDATE FOR A WHILE</span> : null}
        </div>
        <div className={styles.chips}>
          {p.chips.map((c) => (
            <span key={c.label} className={`${styles.chip} ${CHIP_CLASS[c.state] ?? ""}`}>{c.label}</span>
          ))}
        </div>
        <div className={styles.track}>
          <div className={styles.fill} style={{ width: `${(p.fraction ?? 0) * 100}%` }} />
        </div>
        {p.barText ? <span>{p.barText}</span> : null}
        {p.detail ? <small className={styles.muted}>{p.detail}</small> : null}
      </div>
    </div>
  );
}

function mb(bytes: number | null): string {
  return bytes == null ? "" : `${(bytes / 1048576).toFixed(1)} MB`;
}

const PILL: Record<string, string> = { seeding: styles.warn, queued: styles.warn, running: styles.warn, failed: styles.bad, done: styles.ok, blank: styles.pill };

function ProcessCell({ row }: { row: SplatRunRow }) {
  const p = processState(row);
  if (!p) return row.error ? <span className={`${styles.pill} ${styles.bad}`} title={row.error}>ERROR</span> : null;
  const c = row.control;
  const overall = row.job?.state === "running" ? row.job.progress?.overall : null;
  const pct = p.state === "seeding" && c?.bytes_total
    ? ` ${Math.floor(((c.bytes_done ?? 0) / c.bytes_total) * 100)}%`
    : overall != null ? ` ${Math.round(overall * 100)}%` : "";
  const where = row.job?.runner ? ` @ ${row.job.runner}` : "";
  return (
    <span className={`${styles.pill} ${PILL[p.state]}`} title={p.detail}>
      {p.state === "blank" ? "BLANK (SKIPPED)" : p.state.toUpperCase()}
      {pct}
      {where}
    </span>
  );
}

export default function SplatRelease() {
  const [feed, setFeed] = useState<Feed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [runnerId, setRunnerId] = useState<string | null>(null);
  const [scope, setScope] = useState<Scope>("next");
  const [count, setCount] = useState<number>(DEFAULT_PROCESS_COUNT);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string; rejected?: Outcome["rejected"] } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/dev/splat-release", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setFeed((await response.json()) as Feed);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "load failed");
    } finally {
      setLoading(false);
    }
  }, []);

  const active = Boolean(feed?.control?.active);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), active ? REFRESH_ACTIVE_MS : REFRESH_MS);
    return () => clearInterval(timer);
  }, [load, active]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (feed?.runs ?? []).filter((r) => matches(r, filter) && (!needle || r.id.toLowerCase().includes(needle)));
  }, [feed, filter, query]);

  const counts = useMemo(() => {
    const all = feed?.runs ?? [];
    return Object.fromEntries(FILTERS.map((f) => [f.key, all.filter((r) => matches(r, f.key)).length])) as Record<Filter, number>;
  }, [feed]);

  // Default target: the first reachable runner that can run splat jobs; the choice sticks until it stops qualifying.
  const capable = (feed?.runners ?? []).filter((r) => r.reachable && r.splat_capable);
  const targetId = capable.some((r) => r.id === runnerId) ? runnerId : (capable[0]?.id ?? null);
  const planned = useMemo(
    () => (scope === "filtered" ? pickProcessIds(rows, "filtered", MAX_PROCESS_PER_CLICK) : pickProcessIds(feed?.runs ?? [], "next", count)),
    [scope, rows, feed, count],
  );
  const filteredProcessable = useMemo(() => rows.filter(isProcessable).length, [rows]);
  const notStarted = useMemo(() => (feed?.runs ?? []).filter(isNotStarted).length, [feed]);

  const process = useCallback(async () => {
    if (!targetId || !planned.length) return;
    setBusy(true);
    setOutcome(null);
    try {
      const response = await fetch("/api/dev/splat-process", {
        method: "POST",
        headers: { ...DEV_WRITE_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ runner_id: targetId, run_ids: planned }),
      });
      const body = (await response.json()) as Partial<Outcome> & { error?: string };
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      const parts = [`${body.accepted?.length ?? 0} accepted`];
      if (body.already?.length) parts.push(`${body.already.length} already in progress`);
      if (body.rejected?.length) parts.push(`${body.rejected.length} skipped`);
      setOutcome({ ok: true, text: parts.join(" · "), rejected: body.rejected });
      await load();
    } catch (e) {
      setOutcome({ ok: false, text: e instanceof Error ? e.message : "request failed" });
    } finally {
      setBusy(false);
    }
  }, [targetId, planned, load]);

  const failures = useMemo(() => (feed?.runs ?? []).filter((r) => processState(r)?.state === "failed").slice(0, 12), [feed]);

  if (!feed) {
    return <div className={styles.root}>{error ? `Could not load: ${error}` : "Loading…"}</div>;
  }
  const { totals } = feed;
  const eligible = Math.max(totals.eligible, 1);
  const runningRunners = feed.runners.filter((r) => r.reachable);
  const runningRows = feed.runs.filter((r) => r.job?.state === "running");
  const checksDone = feed.checks.filter((c) => c.status === "done").length;

  return (
    <div className={styles.root}>
      <div className={styles.bar}>
        <b>{feed.title.toUpperCase()}</b>
        <small>
          {totals.eligible} eligible runs (status ok) · updated {new Date(feed.generated_at).toLocaleTimeString()}
        </small>
        <span className={styles.spacer} />
        {error ? <span className={`${styles.pill} ${styles.bad}`}>REFRESH FAILED: {error}</span> : null}
        <button className={styles.btn} onClick={() => void load()} disabled={loading}>
          {loading ? "REFRESHING…" : "REFRESH"}
        </button>
      </div>

      <div className={styles.tiles}>
        <div className={styles.tile}><b>{totals.byStage.lod}/{totals.eligible}</b><small>runs with a compressed splat</small></div>
        <div className={styles.tile}><b>{totals.byStage.published}</b><small>published to the site</small></div>
        <div className={styles.tile}><b>{totals.running}</b><small>training now · {totals.pending} queued · {totals.seeding} seeding</small></div>
        <div className={styles.tile}><b>{totals.failed}</b><small>failed</small></div>
        <div className={styles.tile}><b>{checksDone}/{feed.checks.length}</b><small>checklist items done</small></div>
      </div>

      <section className={styles.section}>
        <h2>PROCESS RUNS</h2>
        <div className={styles.body}>
          <div className={styles.controlRow}>
            <span className={styles.controlLabel}>RUNNER</span>
            {feed.runners.length === 0 ? <span className={styles.muted}>No runners registered.</span> : null}
            {feed.runners.map((r) => {
              const usable = r.reachable && r.splat_capable;
              const why = !r.reachable ? "unreachable" : !r.splat_capable ? "no splat capability" : r.lan ? `LAN: ${r.lan}` : "";
              return (
                <button
                  key={r.id}
                  className={`${styles.btn} ${targetId === r.id ? styles.btnOn : ""}`}
                  disabled={!usable}
                  aria-pressed={targetId === r.id}
                  title={why}
                  onClick={() => setRunnerId(r.id)}
                >
                  {(r.hostname ?? r.name).toUpperCase()}
                  {why ? ` (${why})` : ""}
                </button>
              );
            })}
          </div>
          <div className={styles.controlRow}>
            <span className={styles.controlLabel}>SCOPE</span>
            <button className={`${styles.btn} ${scope === "next" ? styles.btnOn : ""}`} aria-pressed={scope === "next"} onClick={() => setScope("next")}>
              NEXT NOT STARTED ({notStarted})
            </button>
            <button className={`${styles.btn} ${scope === "filtered" ? styles.btnOn : ""}`} aria-pressed={scope === "filtered"} onClick={() => setScope("filtered")}>
              FILTERED ROWS ({filteredProcessable})
            </button>
            {scope === "next" ? (
              <>
                <span className={styles.controlLabel}>HOW MANY</span>
                {COUNTS.map((n) => (
                  <button key={n} className={`${styles.btn} ${count === n ? styles.btnOn : ""}`} aria-pressed={count === n} onClick={() => setCount(n)}>
                    {n}
                  </button>
                ))}
              </>
            ) : null}
          </div>
          <div className={styles.controlRow}>
            <button className={styles.btn} disabled={busy || !targetId || planned.length === 0} onClick={() => void process()}>
              {busy ? "SENDING…" : `PROCESS ${planned.length} RUN${planned.length === 1 ? "" : "S"}`}
            </button>
            <span className={styles.muted}>
              Uploads scene.blend + metrics.json over the LAN, then queues a splat job. At most {MAX_PROCESS_PER_CLICK} per click; runs already in progress are skipped.
            </span>
          </div>
          {!targetId && feed.runners.length > 0 ? <div className={styles.notice}>No reachable runner reports the splat capability.</div> : null}
          {outcome ? (
            <div className={outcome.ok ? styles.controlOk : styles.notice}>
              {outcome.text}
              {outcome.rejected?.length ? (
                <ul className={styles.list}>
                  {outcome.rejected.slice(0, 8).map((r) => (
                    <li key={r.run_id}>
                      <span>{r.run_id}</span>
                      <span>{r.reason}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
          {failures.length ? (
            <div>
              <div className={styles.group}>FAILED ({failures.length} shown)</div>
              <ul className={styles.list}>
                {failures.map((r) => (
                  <li key={r.id}>
                    <span className={`${styles.pill} ${styles.bad}`}>FAILED</span>
                    <span>{r.id}</span>
                    <span>{processState(r)?.detail ?? ""}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </section>

      <section className={styles.section}>
        <h2>RUN PIPELINE</h2>
        <div className={styles.body}>
          {SPLAT_STAGES.map((stage) => (
            <div className={styles.funnelRow} key={stage}>
              <span>{STAGE_LABEL[stage]}</span>
              <div className={styles.track}>
                <div className={styles.fill} style={{ width: `${(totals.byStage[stage] / eligible) * 100}%` }} />
              </div>
              <span>{totals.byStage[stage]} / {totals.eligible}</span>
            </div>
          ))}
          <div className={styles.funnelRow}>
            <span>QUEUED / RUNNING</span>
            <div className={styles.track}>
              <div className={`${styles.fill} ${styles.fillPending}`} style={{ width: `${((totals.running + totals.pending) / eligible) * 100}%` }} />
            </div>
            <span>{totals.running + totals.pending} / {totals.eligible}</span>
          </div>
          {totals.withScene < totals.eligible ? (
            <div className={styles.notice}>{totals.eligible - totals.withScene} eligible runs have no scene file locally (stripped or not synced): they cannot be processed here.</div>
          ) : null}
        </div>
      </section>

      <section className={styles.section}>
        <h2>RUNNERS (splat jobs)</h2>
        <div className={`${styles.body} ${styles.runners}`}>
          {feed.runners.length === 0 ? <span className={styles.muted}>No runners registered.</span> : null}
          {feed.runners.map((r) => (
            <div className={styles.runner} key={r.id}>
              <b>{r.hostname ?? r.name}</b>
              <span className={`${styles.pill} ${r.reachable ? styles.ok : styles.bad}`}>{r.reachable ? "REACHABLE" : "UNREACHABLE"}</span>
              {r.reachable ? (
                <span>running {r.jobs.running} · queued {r.jobs.pending} · failed {r.jobs.failed} · done {r.jobs.done}</span>
              ) : (
                <span className={styles.muted}>{r.error}</span>
              )}
            </div>
          ))}
          {runningRunners.length === 0 && feed.runners.length > 0 ? <div className={styles.notice}>No runner answered: job state below comes from files only.</div> : null}
        </div>
      </section>

      {runningRows.length > 0 ? (
        <section className={styles.section}>
          <h2>RUNNING NOW</h2>
          <div className={styles.body}>
            {runningRows.map((r) => <RunningJob key={r.id} row={r} />)}
          </div>
        </section>
      ) : null}

      <section className={styles.section}>
        <h2>WORKSTREAMS</h2>
        <div className={styles.body}>
          <ul className={styles.list}>
            {feed.workstreams.map((w) => (
              <li key={w.id}>
                <b>{w.id}</b>
                <span>{w.title}</span>
                <span>
                  <span className={`${styles.pill} ${w.status === "done" ? styles.ok : w.status === "missing" ? styles.bad : styles.warn}`}>{w.status.toUpperCase()}</span>
                  {w.gate ? ` ${w.gate}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className={styles.section}>
        <h2>PAGES, DATA AND PIPELINE CHECKLIST</h2>
        <div className={styles.body}>
          {GROUPS.map((g) => (
            <div key={g.key}>
              <div className={styles.group}>{g.label}</div>
              <ul className={styles.list}>
                {feed.checks.filter((c) => c.group === g.key).map((c) => (
                  <li key={c.id}>
                    <span className={`${styles.pill} ${CHECK_CLASS[c.status]}`}>{c.status.toUpperCase()}</span>
                    <span>{c.label}</span>
                    <span>{c.note ?? ""}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>

      <section className={styles.section}>
        <h2>RUNS</h2>
        <div className={styles.body}>
          <div className={styles.filters}>
            <span>FILTER</span>
            {FILTERS.map((f) => (
              <button key={f.key} className={`${styles.btn} ${filter === f.key ? styles.btnOn : ""}`} onClick={() => { setFilter(f.key); setShown(PAGE); }}>
                {f.label} ({counts[f.key]})
              </button>
            ))}
            <input className={styles.search} placeholder="search run id" value={query} onChange={(e) => { setQuery(e.target.value); setShown(PAGE); }} />
          </div>
          <div className={styles.tableWrap}>
            <table>
              <thead>
                <tr>
                  <th>RUN</th>
                  {SPLAT_STAGES.map((s) => <th key={s}>{STAGE_LABEL[s]}</th>)}
                  <th>SIZE</th>
                  <th>JOB</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, shown).map((r) => (
                  <tr key={r.id}>
                    <td title={r.id}>
                      <a className={styles.runLink} href={`/runs/${encodeURIComponent(r.id)}${r.stages.lod ? "?view=splat" : ""}`} target="_blank" rel="noreferrer">{r.id}</a>
                      {" "}
                      <a className={styles.runLink} href={`/dev/splats/${encodeURIComponent(r.id)}`} title="splat inspector: training cameras, plan stats, bench scores">[INSPECT]</a>
                    </td>
                    {SPLAT_STAGES.map((s) => (
                      <td key={s}><span className={`${styles.cell} ${r.stages[s] ? styles.cellOn : ""}`} /></td>
                    ))}
                    <td>{mb(r.lodBytes)}</td>
                    <td>
                      <ProcessCell row={r} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.length > shown ? (
            <div>
              <button className={styles.btn} onClick={() => setShown((n) => n + PAGE)}>SHOW {Math.min(PAGE, rows.length - shown)} MORE ({rows.length - shown} left)</button>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
