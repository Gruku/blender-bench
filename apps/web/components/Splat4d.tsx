"use client";
// User intent: one "4D splat" action per run in the Eval Lab run detail: queue the runner's splat-4d job (the real 4D
// splat of a moving run), follow it (stage, %, time left) and judge the result by eye - the 4D splat next to Blender's
// ground truth from cameras it never trained on, with the scores and the worst frames one click away.
import { useCallback, useEffect, useRef, useState } from "react";
import { proxyArtifact, runnerPath } from "@/lib/evalWorkspace";
import { failureText, installNote, isActive, prereqsNote } from "@/lib/splat4dProbe";
import { budgetLine, fmtDuration, frameTime, headline4d, jobBody4d, KIND_LABEL, scoreLines, trainLine, videoChoices, worstFrames,
  type Full4dInfo, type Kind } from "@/lib/splat4d";
import styles from "./Splat4dProbe.module.css";

const POLL_MS = 5000;

async function getInfo(run: string, runnerId: string | null): Promise<Full4dInfo | null> {
  const response = await fetch(runnerPath("api/splat4d/" + encodeURIComponent(run), runnerId), { cache: "no-store" });
  if (response.status === 404) return null; // the run is not on that runner (or the runner predates the 4D job)
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error((body as { error?: string } | null)?.error ?? "HTTP " + response.status);
  return body as Full4dInfo;
}

/** viewOnly (the Eval Lab action row): the 4D spike is concluded, so no queue button there; a compact "4D" entry shows only when the run already has a 4D result (or a job still running) and opens this panel to look at it. */
export default function Splat4d({ run, runnerId, buttonClassName, viewOnly }: { run: string; runnerId?: string | null; buttonClassName?: string; viewOnly?: boolean }) {
  const rid = runnerId ?? null;
  const [info, setInfo] = useState<Full4dInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [view, setView] = useState<"orbit" | "hero">("orbit");
  const videoRef = useRef<HTMLVideoElement>(null);

  const refresh = useCallback(async () => {
    try {
      setInfo(await getInfo(run, rid));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "runner unreachable");
    }
  }, [run, rid]);

  useEffect(() => { void refresh(); }, [refresh]);
  const active = isActive(info?.job);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, refresh]);

  async function start(force: boolean) {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(runnerPath("api/jobs", rid), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(jobBody4d(run, force)) });
      const body = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(body?.error ?? "HTTP " + response.status);
      setMessage({ ok: true, text: "4D splat queued on the runner. It gives way to evals and picks up where it stopped." });
      await refresh();
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : "could not queue the 4D splat" });
    } finally {
      setBusy(false);
    }
  }

  function seek(frame: number) {
    const t = frameTime(frame, info?.frames, info?.summary?.fps ?? null);
    const v = videoRef.current;
    if (v && t != null) { v.pause(); v.currentTime = t; }
  }

  if (!info && !error) return null;
  if (viewOnly && !info?.summary && !isActive(info?.job)) return null;
  const line = headline4d(info);
  const prereqs = prereqsNote(info);
  const note = prereqs ? null : installNote(info);
  const summary = info?.summary ?? null;
  const failure = failureText(summary);
  const done = summary?.verdict === "done";
  // a failed model with its eval video (it lost to an empty frame) is still shown, so the operator sees why
  const watchable = done || (summary?.verdict === "fail" && !!summary.videos?.orbit);
  const choices = videoChoices(info?.files);
  const shown = choices.find((c) => c.key === view) ?? choices[0] ?? null;
  const kind: Kind = shown?.key ?? "orbit";
  const worst = worstFrames(info?.frames, kind);
  const progress = info?.job?.status === "running" ? info.job.progress : null;
  const canStart = !!info?.eligible && !busy && !active && !(info.missing?.length) && !prereqs;
  const budget = budgetLine(info?.budget, info?.n_frames);
  const probe = info?.probe;
  return (
    <span className={styles.wrap}>
      <button type="button" className={buttonClassName} onClick={() => setOpen(true)} title="Make a 4D (moving) Gaussian splat of this run on the runner and compare it with Blender frame by frame.">{viewOnly ? "4D" : "4D SPLAT"}</button>
      {line && !viewOnly && <button type="button" className={styles.line + " " + (styles[line.tone] ?? "")} onClick={() => setOpen(true)}>{line.text}</button>}
      {open && (
        <div className={styles.backdrop} onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className={styles.dialog + " " + styles.wide} role="dialog" aria-label="4D splat">
            <div className={styles.head}>
              <b>4D SPLAT</b>
              <small>{run}</small>
              <button type="button" className={styles.btn} onClick={() => setOpen(false)}>CLOSE</button>
            </div>
            <div className={styles.body}>
              {line && <div className={styles.box + " " + (styles[line.tone] ?? "")} role="status">{line.text}</div>}
              {error && <div className={styles.box + " " + styles.bad}>{error}</div>}

              {summary && watchable && shown && (
                <section className={styles.result} aria-label="4D splat next to Blender">
                  {choices.length > 1 && (
                    <div className={styles.seg} role="group" aria-label="Which held-out camera">
                      {choices.map((c) => (
                        <button key={c.key} type="button" title={c.title} aria-pressed={c.key === shown.key}
                          className={styles.segBtn + (c.key === shown.key ? " " + styles.segOn : "")} onClick={() => setView(c.key)}>{c.label}</button>
                      ))}
                    </div>
                  )}
                  <video key={shown.src} ref={videoRef} className={styles.video} src={proxyArtifact(shown.src, rid) ?? undefined}
                    poster={shown.poster ? proxyArtifact(shown.poster, rid) ?? undefined : undefined} controls loop muted autoPlay playsInline />
                  <div className={styles.caption}>Left: Blender. Right: the 4D splat from {KIND_LABEL[kind]}. Both on the training background colour.</div>
                  {worst.length > 0 && (
                    <div className={styles.actions}>
                      <span>Weakest frames here:</span>
                      {worst.map((w) => (
                        <button key={w.frame} type="button" className={styles.btn} title={"Pause the video on frame " + w.frame} onClick={() => seek(w.frame)}>
                          FRAME {w.frame} · {w.psnr.toFixed(1)} dB
                        </button>
                      ))}
                    </div>
                  )}
                  <ul className={styles.lines}>
                    {scoreLines(summary).map((l) => <li key={l}>PSNR vs Blender, {l}</li>)}
                    {trainLine(summary) && <li>{trainLine(summary)}</li>}
                    <li>Web export: {summary.web?.ok ? "fg.sog, " + ((summary.web.bytes ?? 0) / 1e6).toFixed(1) + " MB (" + (summary.web.count ?? 0).toLocaleString("en-US") + " Gaussians)" : "not made"}</li>
                    <li>Static background: {summary.background?.skipped ? "skipped" : summary.background?.ok == null ? "not made" : summary.background.ok ? "made" + (summary.background.splats ? ", " + summary.background.splats.toLocaleString("en-US") + " splats" : "") + (summary.background.psnr ? ", held-out " + summary.background.psnr.toFixed(1) + " dB" : "") : "failed"}</li>
                  </ul>
                  {summary.warnings?.length ? <div className={styles.box + " " + styles.notice}>{summary.warnings.join(" | ")}</div> : null}
                  <div className={styles.actions}>
                    {choices.map((c) => <a key={c.key} className={styles.btn} href={proxyArtifact(c.src, rid) ?? "#"} download={run + "-4d-" + c.key + ".mp4"}>DOWNLOAD {c.label} MP4</a>)}
                    {info?.files?.sog && <a className={styles.btn} href={proxyArtifact(info.files.sog, rid) ?? "#"} download={run + "-4d.sog"}>DOWNLOAD FG.SOG</a>}
                  </div>
                </section>
              )}

              {progress && (
                <section className={styles.box + " " + styles.notice} aria-label="Progress">
                  <div className={styles.stages}>
                    {(progress.stages ?? []).map((s) => <span key={s.name} className={styles.stage + " " + (styles["st_" + s.state] ?? "")}>{s.name}</span>)}
                  </div>
                  <div>
                    {progress.images ? "Rendered " + progress.images.done + " of " + progress.images.total + " images. " : ""}
                    {progress.train ? "Training step " + progress.train.step.toLocaleString("en-US") + " of " + progress.train.total.toLocaleString("en-US") +
                      (progress.train.cap_s ? " (stops at " + fmtDuration(progress.train.cap_s) + " of training at the latest)" : "") + ". " : ""}
                    {fmtDuration(progress.eta_s) ? "About " + fmtDuration(progress.eta_s) + " left in all." : ""}
                  </div>
                </section>
              )}

              {!viewOnly && !done && !progress && (
                <div>Renders this run's moving objects from 32 cameras that turn around them at every frame, trains a 4D splat (openftgs) on that video, then checks it against Blender from cameras it never saw and makes a side-by-side video. It also splats the still scene behind them. Results go in the run's splat4d folder.</div>
              )}
              {!done && budget && <div className={styles.muted}>{budget}</div>}
              {probe?.verdict && <div className={styles.muted}>4D probe on this run: {probe.verdict.toUpperCase()}{probe.ms_per_step ? ", " + Math.round(probe.ms_per_step) + " ms/step at 512 px" : ""}.</div>}
              {info && !info.eligible && <div className={styles.box + " " + styles.bad}>{info.reason ?? "This run cannot be made into a 4D splat."}</div>}
              {info?.missing?.length ? <div className={styles.box + " " + styles.bad}>The runner cannot start it yet: {info.missing.join("; ")}</div> : null}
              {prereqs && (
                <div className={styles.box + " " + styles.bad}>
                  {prereqs.text}
                  <pre className={styles.err}>{prereqs.command}</pre>
                </div>
              )}
              {note && <div className={styles.box + " " + styles.notice}>{note}</div>}
              {failure && <pre className={styles.err}>{failure}</pre>}
              {message && <div className={styles.box + " " + (message.ok ? styles.good : styles.bad)} role="status">{message.text}</div>}
              <div className={styles.actions}>
                {!viewOnly && <button type="button" className={styles.btn + " " + styles.primary} disabled={!canStart} onClick={() => void start(summary?.verdict === "done")}>
                  {busy ? "QUEUEING..." : active ? "4D SPLAT IN PROGRESS" : summary ? "MAKE IT AGAIN" : "MAKE THE 4D SPLAT"}
                </button>}
                <button type="button" className={styles.btn} onClick={() => void refresh()}>REFRESH</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </span>
  );
}
