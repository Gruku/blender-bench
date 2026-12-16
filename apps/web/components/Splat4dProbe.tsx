"use client";
// User intent: one "4D probe" action per run in the Eval Lab run detail (S0 of the 4D-splat plan): queue the runner's
// splat-4d-probe job, say before the first run what it will install, and show the result (pass/fail, ms per step,
// VRAM, PSNR) beside the button so nobody opens a file to learn whether the trainer works on that runner's GPU.
import { useCallback, useEffect, useState } from "react";
import { runnerPath } from "@/lib/evalWorkspace";
import { failureText, headline, installNote, isActive, jobBody, prereqsNote, resultLines, type ProbeInfo } from "@/lib/splat4dProbe";
import styles from "./Splat4dProbe.module.css";

const POLL_MS = 5000;

async function getInfo(run: string, runnerId: string | null): Promise<ProbeInfo | null> {
  const response = await fetch(runnerPath("api/splat4d-probe/" + encodeURIComponent(run), runnerId), { cache: "no-store" });
  if (response.status === 404) return null; // the run is not on that runner
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error((body as { error?: string } | null)?.error ?? "HTTP " + response.status);
  return body as ProbeInfo;
}

export default function Splat4dProbe({ run, runnerId, buttonClassName }: { run: string; runnerId?: string | null; buttonClassName?: string }) {
  const rid = runnerId ?? null;
  const [info, setInfo] = useState<ProbeInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      setInfo(await getInfo(run, rid));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "runner unreachable");
    }
  }, [run, rid]);

  useEffect(() => { void refresh(); }, [refresh]);
  // A queued or running probe is followed live; an idle one is not polled.
  const active = isActive(info?.job);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, refresh]);

  async function start() {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(runnerPath("api/jobs", rid), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(jobBody(run, !!info?.summary && info.summary.verdict !== "blocked")) });
      const body = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(body?.error ?? "HTTP " + response.status);
      setMessage({ ok: true, text: "Probe queued on the runner." });
      await refresh();
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : "could not queue the probe" });
    } finally {
      setBusy(false);
    }
  }

  if (!info && !error) return null; // not asked yet, or the run is not on that runner
  const line = headline(info);
  const prereqs = prereqsNote(info);
  const note = prereqs ? null : installNote(info);
  const summary = info?.summary ?? null;
  const failure = failureText(summary);
  const canStart = !!info?.eligible && !busy && !active && !(info.missing?.length) && !prereqs;
  return (
    <span className={styles.wrap}>
      <button type="button" className={buttonClassName} onClick={() => setOpen(true)} title="Check that the 4D splat trainer runs on this runner's GPU: renders a few frames, trains briefly, reports speed, VRAM and PSNR.">4D PROBE</button>
      {line && <button type="button" className={styles.line + " " + (styles[line.tone] ?? "")} onClick={() => setOpen(true)}>{line.text}</button>}
      {open && (
        <div className={styles.backdrop} onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className={styles.dialog} role="dialog" aria-label="4D splat probe">
            <div className={styles.head}>
              <b>4D PROBE</b>
              <small>{run}</small>
              <button type="button" className={styles.btn} onClick={() => setOpen(false)}>CLOSE</button>
            </div>
            <div className={styles.body}>
              <div>Renders a few frames of this run's motion from 16 cameras, trains the 4D splat trainer for 2000 steps and reports whether it works on this runner's GPU. It only adds a splat4d/probe folder (numbers and logs) to the run.</div>
              {error && <div className={styles.box + " " + styles.bad}>{error}</div>}
              {info && !info.eligible && <div className={styles.box + " " + styles.bad}>{info.reason ?? "This run cannot be probed."}</div>}
              {info?.missing?.length ? <div className={styles.box + " " + styles.bad}>The runner cannot start it yet: {info.missing.join("; ")}</div> : null}
              {prereqs && (
                <div className={styles.box + " " + styles.bad}>
                  {prereqs.text}
                  <pre className={styles.err}>{prereqs.command}</pre>
                </div>
              )}
              {note && <div className={styles.box + " " + styles.notice}>{note}</div>}
              {line && <div className={styles.box + " " + (styles[line.tone] ?? "")}>{line.text}</div>}
              {summary && summary.verdict !== "no-motion" && (
                <ul className={styles.lines}>{resultLines(summary).map((l) => <li key={l}>{l}</li>)}</ul>
              )}
              {failure && <pre className={styles.err}>{failure}</pre>}
              {message && <div className={styles.box + " " + (message.ok ? styles.good : styles.bad)} role="status">{message.text}</div>}
              <div className={styles.actions}>
                <button type="button" className={styles.btn + " " + styles.primary} disabled={!canStart} onClick={() => void start()}>
                  {busy ? "QUEUEING..." : active ? "PROBE IN PROGRESS" : summary ? "RUN THE PROBE AGAIN" : "RUN THE PROBE"}
                </button>
                <button type="button" className={styles.btn} onClick={() => void refresh()}>REFRESH</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </span>
  );
}
