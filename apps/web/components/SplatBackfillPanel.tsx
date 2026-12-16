"use client";

// User intent: next to MAKE SPLATS, one clearly labelled switch per runner for "passive splatting" (when that runner is
// idle it makes the missing splats one by one), with a status line that says what it is doing and why not.
import { useCallback, useEffect, useState } from "react";
import { SPLAT_JOB_MINUTES, describeBackfill, fmtHours, readBackfill, writeBackfill, type BackfillStatus } from "@/lib/splatBackfill";
import type { SplatFeedRunner, SplatFeedStatus } from "@/lib/splatFeederShared";
import { DEV_WRITE_HEADERS } from "@/lib/devWriteHeader";
import styles from "./EvalWorkspace.module.css";

const POLL_MS = 10_000;

export type BackfillRunner = { id: string; label: string; remote?: boolean };

/** The one line beside TAKE THIS PC'S RUNS. */
export function describeFeed(f: SplatFeedRunner, label: string): string {
  const runs = (n: number) => `${n} run${n === 1 ? "" : "s"}`;
  const sent = f.sent ? ` ${f.sent} sent.` : "";
  if (!f.enabled) return f.left ? `${runs(f.left)} on this PC have no splat and are not on a runner.` : "Nothing on this PC is left to send.";
  if (f.state === "sending") return `Sending ${f.sending} to ${label}. ${runs(f.left)} left to send.${sent}`;
  if (f.state === "done") return `All sent; new runs follow by themselves.${sent}`;
  return `${f.note ? `Waiting: ${f.note}.` : "Waiting for the next pass (within a minute)."} ${runs(f.left)} left to send.${sent}`;
}

/** Switch and status for sending the runs that live only on this PC to one remote runner. */
function FeedControl({ runner, passiveOn }: { runner: BackfillRunner; passiveOn: boolean }) {
  const [feed, setFeed] = useState<SplatFeedRunner | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const read = useCallback(async (init?: RequestInit) => {
    const response = await fetch(init ? "/api/dev/splat-feed" : `/api/dev/splat-feed?runner_id=${encodeURIComponent(runner.id)}`, { cache: "no-store", signal: AbortSignal.timeout(20_000), ...init });
    const body = (await response.json().catch(() => null)) as (Partial<SplatFeedStatus> & { error?: string }) | null;
    const row = body?.runners?.find((r) => r.runner_id === runner.id);
    if (!response.ok || !row) throw new Error(body?.error ?? `HTTP ${response.status}`);
    return row;
  }, [runner.id]);

  useEffect(() => {
    let live = true;
    const load = () => read()
      .then((row) => { if (live) { setFeed(row); setError(null); } })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : "unreachable"); });
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => { live = false; clearInterval(timer); };
  }, [read]);

  async function toggle() {
    if (!feed) return;
    if (!feed.enabled && !window.confirm(
      `Send this PC's runs to ${runner.label}?\n\n` +
      `${feed.left} finished run${feed.left === 1 ? "" : "s"} without a splat (about ${fmtHours(feed.left * SPLAT_JOB_MINUTES)} of GPU time) will be uploaded over the LAN, one at a time, and new ones as they appear. ` +
      `${runner.label}'s passive splatting makes them when it is idle; this PC then leaves them to it. Turning this off stops uploads; runs already sent stay there.`,
    )) return;
    setBusy(true);
    try {
      setFeed(await read({ method: "POST", headers: { ...DEV_WRITE_HEADERS, "content-type": "application/json" }, body: JSON.stringify({ runner_id: runner.id, enabled: !feed.enabled }) }));
      setError(null);
    } catch (e) { setError(e instanceof Error ? e.message : "could not change it"); }
    finally { setBusy(false); }
  }

  return <div className={styles.backfillFeed} data-testid={`feed-${runner.id}`}>
    <button
      type="button" className={`bl-btn${feed?.enabled ? " hot" : ""}`} aria-pressed={!!feed?.enabled}
      disabled={busy || !feed}
      title={feed?.enabled ? "Stop uploading; runs already sent stay on the runner" : "Upload this PC's runs that lack a splat, for this runner's passive splatting"}
      onClick={() => void toggle()}
    >TAKE THIS PC&apos;S RUNS: {feed ? (feed.enabled ? "ON" : "OFF") : "..."}</button>
    <span className={styles.backfillLine} role="status">
      {error ? <>Not available: {error}</> : feed ? describeFeed(feed, runner.label) : "Loading..."}
      {feed?.enabled && !passiveOn ? " Passive splatting is off there: turn it on above." : ""}
    </span>
  </div>;
}

function RunnerRow({ runner, only }: { runner: BackfillRunner; only: boolean }) {
  const [status, setStatus] = useState<BackfillStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showSkipped, setShowSkipped] = useState(false);

  useEffect(() => {
    let live = true;
    const load = () => readBackfill(runner.id)
      .then((s) => { if (live) { setStatus(s); setError(null); } })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : "unreachable"); });
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => { live = false; clearInterval(timer); };
  }, [runner.id]);

  const change = useCallback(async (patch: { enabled?: boolean; clear_skipped?: boolean }) => {
    setBusy(true);
    try { setStatus(await writeBackfill(runner.id, patch)); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : "could not change it"); }
    finally { setBusy(false); }
  }, [runner.id]);

  function toggle() {
    if (!status) return;
    if (!status.enabled) {
      const n = status.remaining ?? 0;
      const ok = window.confirm(
        `Turn on passive splatting on ${runner.label}?\n\n` +
        `Whenever that runner has nothing else queued or running, it makes the next missing splat: ${n} run${n === 1 ? "" : "s"}, about ${fmtHours(n * SPLAT_JOB_MINUTES)} of GPU time in total, one at a time. ` +
        "Anything you queue goes first (an eval stops a running splat, which resumes later). Quiet hours still apply. Turn it off any time: a splat already running finishes.",
      );
      if (!ok) return;
    }
    void change({ enabled: !status.enabled });
  }

  const line = status ? describeBackfill(status) : null;
  return <div className={styles.backfillRow} data-testid={`backfill-${runner.id}`}>
    <button
      type="button" className={`bl-btn${status?.enabled ? " hot" : ""}`} aria-pressed={!!status?.enabled}
      disabled={busy || !status}
      title={status?.enabled ? "Stop queuing new splats; one already running finishes" : "When this runner is idle, make the missing splats one by one"}
      onClick={toggle}
    >{only ? "" : `${runner.label.toUpperCase()}: `}PASSIVE SPLATTING: {status ? (status.enabled ? "ON" : "OFF") : "..."}</button>
    <span className={styles.backfillLine} data-tone={line?.tone ?? "off"} role="status">
      {error ? <>Not available: {error}</> : line ? line.text : "Loading..."}
    </span>
    {status && status.skipped_count > 0 && <>
      <button type="button" className={styles.linkBtn} aria-expanded={showSkipped} onClick={() => setShowSkipped(!showSkipped)}>
        {showSkipped ? "HIDE" : "SHOW"} {status.skipped_count} SKIPPED
      </button>
      <button type="button" className={styles.linkBtn} disabled={busy} title="Try the skipped runs again" onClick={() => void change({ clear_skipped: true })}>TRY THEM AGAIN</button>
    </>}
    {runner.remote && <FeedControl runner={runner} passiveOn={!!status?.enabled} />}
    {showSkipped && status && <ul className={styles.backfillSkipped}>
      {status.skipped.map((s) => <li key={s.run_id}><code>{s.run_id}</code> {s.reason}{s.at ? ` (${s.at.slice(0, 10)})` : ""}</li>)}
    </ul>}
  </div>;
}

export function SplatBackfillPanel({ runners }: { runners: BackfillRunner[] }) {
  if (!runners.length) return null;
  return <section className={styles.backfill} aria-label="Passive splatting">
    {runners.map((runner) => <RunnerRow key={runner.id} runner={runner} only={runners.length === 1} />)}
  </section>;
}
