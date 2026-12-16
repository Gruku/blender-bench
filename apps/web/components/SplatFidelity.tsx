"use client";
// User intent: one "Increase fidelity" action per run wherever its splat is viewed or managed (Eval Lab run view,
// /dev/splats inspector and compare): levers prefilled at 600 views / 60k steps, resolution and samples raisable, the
// re-render cost of those two shown beside them, and a start button that queues the runner's splat-upgrade job. The
// finished splat keeps serving until the upgrade succeeds (the runner promotes it only then).
import { useCallback, useEffect, useState } from "react";
import { runnerPath } from "@/lib/evalWorkspace";
import { announceAnchors, anchorDistance, isApplied, listAnchors, onAnchors, rearmAnchor, removeAnchor, type Anchor } from "@/lib/splatAnchors";
import {
  anchorReportLines,
  attemptLine,
  estimateLines,
  fmtLever,
  fmtMinutes,
  jobBody,
  LEVER_KEYS,
  LEVER_LABEL,
  planQuery,
  rendersLine,
  rerenders,
  type FidelityLevers,
  type FidelityPlan,
  type LeverKey,
} from "@/lib/splatFidelity";
import styles from "./SplatFidelity.module.css";

type Holder = { id: string; name: string; plan: FidelityPlan };

async function getPlan(run: string, runnerId: string | null, levers: Partial<FidelityLevers>): Promise<FidelityPlan | null> {
  const response = await fetch(runnerPath(`api/splat-upgrade/${encodeURIComponent(run)}${planQuery(levers)}`, runnerId), { cache: "no-store" });
  if (response.status === 404) return null; // the run is not on that runner
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error((body as { error?: string } | null)?.error ?? `HTTP ${response.status}`);
  return body as FidelityPlan;
}

/** Runners holding this run: the given one, else every registered runner asked in parallel. */
async function findHolders(run: string, runnerId?: string | null, runnerName?: string): Promise<{ holders: Holder[]; errors: string[] }> {
  if (runnerId !== undefined) {
    const plan = await getPlan(run, runnerId, {});
    return { holders: plan ? [{ id: runnerId ?? "", name: runnerName ?? runnerId ?? "runner", plan }] : [], errors: [] };
  }
  const reg = await fetch("/api/dev/runner-connection", { cache: "no-store" }).then((r) => r.json()).catch(() => null) as
    { runners?: { id: string; name: string }[] } | null;
  const errors: string[] = [];
  const found = await Promise.all((reg?.runners ?? []).map(async (r) => {
    try {
      const plan = await getPlan(run, r.id, {});
      return plan ? { id: r.id, name: r.name, plan } : null;
    } catch (error) {
      errors.push(`${r.name}: ${error instanceof Error ? error.message : "unreachable"}`);
      return null;
    }
  }));
  const holders = found.filter((h): h is Holder => h !== null).sort((a, b) => Number(b.plan.eligible) - Number(a.plan.eligible));
  return { holders, errors };
}

export default function SplatFidelity({ run, runnerId, anchorRunnerId, runnerName, buttonClassName }: {
  run: string;
  /** The runner holding the run (Eval Lab knows it); omitted = ask every registered runner. */
  runnerId?: string | null;
  /** The runner the splat viewer saves this run's marked views on (the viewer's own `anchors.runnerId`); this dialog reads,
   * edits and sends the same list. Default: runnerId, else the console this page talks to (null). */
  anchorRunnerId?: string | null;
  runnerName?: string;
  buttonClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [holders, setHolders] = useState<Holder[] | null>(null);
  const [holderId, setHolderId] = useState<string | null>(null);
  const [lookupErrors, setLookupErrors] = useState<string[]>([]);
  const [target, setTarget] = useState<FidelityLevers | null>(null);
  const [plan, setPlan] = useState<FidelityPlan | null>(null);
  const [keepPlan, setKeepPlan] = useState<FidelityPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [anchors, setAnchors] = useState<Anchor[]>([]);

  const holder = holders?.find((h) => h.id === holderId) ?? holders?.[0] ?? null;
  const rid = holder ? (holder.id || null) : null;
  const arid = anchorRunnerId !== undefined ? anchorRunnerId : (runnerId !== undefined ? runnerId : null);

  useEffect(() => {
    if (!open || holders) return;
    let cancelled = false;
    findHolders(run, runnerId, runnerName)
      .then(({ holders: found, errors }) => {
        if (cancelled) return;
        setHolders(found);
        setLookupErrors(errors);
        setHolderId(found[0]?.id ?? null);
        setPlan(found[0]?.plan ?? null);
        setTarget(found[0]?.plan.target ?? null);
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : "lookup failed"));
    return () => { cancelled = true; };
  }, [open, holders, run, runnerId, runnerName]);

  // The marked weak views (set in the splat viewer) live on the runner holding the run; the viewer's list and this one stay in step.
  useEffect(() => {
    if (!open || !holder) return;
    let cancelled = false;
    setAnchors(rid === arid ? holder.plan.anchors ?? [] : []);
    listAnchors(run, arid).then((list) => !cancelled && setAnchors(list)).catch(() => undefined);
    const off = onAnchors(run, (list) => !cancelled && setAnchors(list));
    return () => { cancelled = true; off(); };
  }, [open, holder, run, rid, arid]);

  const dropAnchor = async (a: Anchor) => {
    try {
      const left = await removeAnchor(run, arid, a.id);
      setAnchors(left);
      announceAnchors(run, left);
    } catch (e) {
      setError(e instanceof Error ? e.message : "could not remove the marked view");
    }
  };

  const rearm = async (a: Anchor) => {
    try {
      const next = await rearmAnchor(run, arid, a.id);
      setAnchors(next);
      announceAnchors(run, next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "could not re-arm the marked view");
    }
  };

  const refresh = useCallback(async (next: FidelityLevers) => {
    if (!holder) return;
    setError(null);
    try {
      const p = await getPlan(run, rid, next);
      setPlan(p);
      const base = p?.base;
      // The trade-off beside the levers: the same views and steps at the finished renders' resolution and samples.
      if (base && (next.resolution !== base.resolution || next.samples !== base.samples)) {
        setKeepPlan(await getPlan(run, rid, { ...next, resolution: base.resolution, samples: base.samples }));
      } else {
        setKeepPlan(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "plan failed");
    }
  }, [holder, rid, run]);

  const choose = (key: LeverKey, value: number) => {
    if (!target) return;
    const next = { ...target, [key]: value };
    setTarget(next);
    setMessage(null);
    void refresh(next);
  };

  const pickHolder = (h: Holder) => {
    setHolderId(h.id);
    setPlan(h.plan);
    setKeepPlan(null);
    setTarget(h.plan.target ?? null);
    setMessage(null);
  };

  const start = async () => {
    if (!target || !plan?.eligible) return;
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(runnerPath("api/jobs", rid), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(jobBody(run, target, anchors)),
        cache: "no-store",
      });
      const body = await response.json().catch(() => null) as { jobs?: { id: string }[]; deduped?: boolean; error?: string } | null;
      if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
      const id = body?.jobs?.[0]?.id;
      setMessage({ ok: true, text: `${body?.deduped ? "Already queued" : "Queued"} on ${holder?.name}${id ? ` as job ${id}` : ""}. It runs when the runner's GPU queue is free; the finished splat keeps serving until the upgrade succeeds.` });
    } catch (e) {
      setMessage({ ok: false, text: `Could not queue: ${e instanceof Error ? e.message : "failed"}` });
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const base = plan?.base;
  const est = plan?.estimate;
  const lines = est ? estimateLines(est) : null;
  const last = plan ? attemptLine(plan) : null;
  const kept = plan ? rendersLine(plan) : null;
  const report = plan ? anchorReportLines(plan) : [];

  return (
    <>
      <button type="button" className={buttonClassName ?? styles.trigger} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        INCREASE FIDELITY
      </button>
      {open && (
        <div className={styles.backdrop} onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className={styles.dialog} role="dialog" aria-modal="true" aria-label={`Increase splat fidelity of ${run}`}>
            <div className={styles.head}>
              <b>INCREASE FIDELITY</b>
              <small title={run}>{run}</small>
              <button type="button" className={styles.btn} onClick={() => setOpen(false)} aria-label="Close">CLOSE</button>
            </div>
            <div className={styles.body}>
              {!holders && !error && <div className={styles.muted}>Looking for the runner that holds this run's splat…</div>}
              {holders && holders.length === 0 && (
                <div className={styles.bad}>No registered runner holds this run{lookupErrors.length ? ` (${lookupErrors.join("; ")})` : ""}. The upgrade runs where the splat's model and renders are.</div>
              )}
              {holders && holders.length > 1 && (
                <div className={styles.row}>
                  <span className={styles.label}>RUNNER</span>
                  {holders.map((h) => (
                    <button type="button" key={h.id} className={`${styles.btn} ${h.id === holder?.id ? styles.on : ""}`} aria-pressed={h.id === holder?.id} onClick={() => pickHolder(h)}>
                      {h.name}{h.plan.eligible ? "" : " (no finished splat)"}
                    </button>
                  ))}
                </div>
              )}
              {plan && base && (
                <div className={styles.now}>
                  <span className={styles.label}>NOW</span>
                  <span>{base.views} views · {fmtLever("steps", base.steps)} steps · {base.resolution} px · {base.samples} spp</span>
                  <span>quality {base.quality ?? "?"}</span>
                  <span>on {holder?.name}</span>
                  {plan.upgrade?.state === "done" && plan.upgrade.from ? <span>upgraded from {plan.upgrade.from.views} × {fmtLever("steps", plan.upgrade.from.steps ?? 0)}</span> : null}
                </div>
              )}
              {plan && !base && <div className={styles.bad}>{plan.reason ?? "This run has no finished splat to upgrade."}</div>}
              {kept && <div className={kept.kept ? styles.good : styles.notice}>{kept.text}</div>}
              {last && <div className={plan?.attempt?.state === "failed" || plan?.attempt?.state === "rejected" ? styles.bad : styles.notice}>{last}</div>}
              {plan && base && (
                <div className={styles.anchors} data-testid="fidelity-anchors">
                  <span className={styles.label}>WEAK VIEWS</span>
                  {anchors.length > 0 && anchors.every(isApplied) && (
                    <span className={styles.muted}>All marked views were used by the last upgrade and are not planned again. RE-ARM one to give it cameras in this upgrade.</span>
                  )}
                  {anchors.length === 0 ? (
                    <span className={styles.muted}>None marked. To improve one angle (say the back of the subject), close this, orbit to it in the splat view and press MARK WEAK VIEW; this upgrade then adds cameras around it.</span>
                  ) : (
                    <ol className={styles.anchorList}>
                      {anchors.map((a, i) => (
                        <li key={a.id}>
                          <span><b>{i + 1}</b> {a.note || "no note"} <small>({anchorDistance(a).toFixed(1)} from its target{isApplied(a) ? " · applied, not planned again" : ""})</small></span>
                          {isApplied(a) && <button type="button" className={styles.btn} onClick={() => void rearm(a)} title="Plan cameras around this view again in this upgrade">RE-ARM</button>}
                          <button type="button" className={styles.btn} onClick={() => void dropAnchor(a)} title="Forget this marked view">REMOVE</button>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}
              {report.length > 0 && (
                <div className={styles.good} data-testid="fidelity-anchor-report">
                  <b>LAST UPGRADE, MARKED VIEWS (held-out render of each, before → after)</b>
                  {report.map((line) => <div key={line}>{line}</div>)}
                </div>
              )}
              {plan && base && target && plan.levers && (
                <div className={styles.levers}>
                  {LEVER_KEYS.map((key) => {
                    const changed = rerenders(key, target[key], base);
                    const cost = key === "resolution" || key === "samples";
                    return (
                      <div className={styles.lever} key={key}>
                        <span className={styles.label}>{LEVER_LABEL[key]}</span>
                        <div className={styles.choices}>
                          {plan.levers![key].map((value) => (
                            <button type="button" key={value} className={`${styles.btn} ${target[key] === value ? styles.on : ""}`} aria-pressed={target[key] === value} onClick={() => choose(key, value)}>
                              {fmtLever(key, value)}{value === base[key] ? " · NOW" : ""}
                            </button>
                          ))}
                        </div>
                        <span className={changed ? styles.costWarn : styles.costOk}>
                          {cost
                            ? changed ? "re-renders ALL views at this setting" : "keeps the finished renders"
                            : key === "views" ? (target.views <= base.views ? "no new views" : base.renders_kept ? `+${target.views - base.views} views, only those render` : `+${target.views - base.views} views (the finished ones render again too)`)
                              : `continues training from ${fmtLever("steps", base.steps)}`}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
              {est && lines && (
                <div className={est.rerender_reason ? styles.estWarn : styles.est}>
                  <b>{lines.renders}</b>
                  <span>{lines.time}</span>
                  {lines.anchors && rid === arid && anchors.some((a) => !isApplied(a)) ? <span>{lines.anchors}</span> : null}
                  {lines.error ? <span>{lines.error}</span> : null}
                  {est.rerender_reason ? <span>{est.rerender_reason}.</span> : null}
                  {keepPlan?.estimate ? (
                    <span>At {base?.resolution} px / {base?.samples} spp instead: {estimateLines(keepPlan.estimate).renders.toLowerCase()}, total {fmtMinutes(keepPlan.estimate.minutes.total)}.</span>
                  ) : null}
                  <span>Kept renders afterwards ≈ {est.disk_gb.toFixed(2)} GB on the runner's work disk.</span>
                </div>
              )}
              {plan && plan.base && !plan.eligible && plan.reason ? <div className={styles.bad}>{plan.reason}</div> : null}
              {error && <div className={styles.bad}>{error}</div>}
              {message && <div className={message.ok ? styles.good : styles.bad} role="status">{message.text}</div>}
              <div className={styles.actions}>
                <button type="button" className={`${styles.btn} ${styles.primary}`} disabled={busy || !plan?.eligible || !target} onClick={() => void start()}>
                  {busy ? "QUEUEING…" : `START UPGRADE${holder ? ` ON ${holder.name.toUpperCase()}` : ""}`}
                </button>
                <span className={styles.muted}>The finished splat stays in the viewer and the vote until the upgrade succeeds; a failed or worse upgrade changes nothing.</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
