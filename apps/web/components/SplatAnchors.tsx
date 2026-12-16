"use client";
// User intent: in the splat viewer the operator orbits to the part that looks worst (the corgi's back), marks that view in
// one click, and the next Increase fidelity plans extra cameras around it. This is the control: MARK WEAK VIEW saves the
// current camera on the runner that holds the run, and the list below it goes to or removes each mark.
import { useCallback, useEffect, useState } from "react";
import {
  addAnchor, anchorDistance, anchorFromShot, announceAnchors, canMark, isApplied, listAnchors, MAX_ANCHORS, navFromAnchor, onAnchors,
  rearmAnchor, removeAnchor, type Anchor, type CameraShot,
} from "@/lib/splatAnchors";
import type { NavState } from "@/lib/splatNav";
import styles from "./SplatAnchors.module.css";

export default function SplatAnchors({ run, runnerId, getShot, goTo }: {
  run: string;
  /** The runner holding the run (null = the console this page talks to). */
  runnerId: string | null;
  getShot: () => CameraShot | null;
  goTo: (nav: NavState) => void;
}) {
  const [anchors, setAnchors] = useState<Anchor[] | null>(null);
  const [note, setNote] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setAnchors(null);
    listAnchors(run, runnerId)
      .then((list) => !cancelled && setAnchors(list))
      .catch((e) => {
        if (cancelled) return;
        setAnchors([]);
        setMessage({ ok: false, text: `Marked views unavailable: ${e instanceof Error ? e.message : "failed"}` });
      });
    const off = onAnchors(run, (list) => !cancelled && setAnchors(list));
    return () => { cancelled = true; off(); };
  }, [run, runnerId]);

  const list = anchors ?? [];
  const mark = useCallback(async () => {
    const shot = getShot();
    if (!shot) { setMessage({ ok: false, text: "The view is not ready yet." }); return; }
    setBusy(true);
    setMessage(null);
    try {
      const saved = await addAnchor(run, runnerId, anchorFromShot(shot, note));
      setAnchors(saved);
      announceAnchors(run, saved);
      setNote("");
      setOpen(true);
      setMessage({ ok: true, text: `Saved as weak view ${saved.length}. Increase fidelity will add cameras around it.` });
    } catch (e) {
      setMessage({ ok: false, text: `Could not save: ${e instanceof Error ? e.message : "failed"}` });
    } finally {
      setBusy(false);
    }
  }, [getShot, note, run, runnerId]);

  const rearm = async (a: Anchor) => {
    setBusy(true);
    setMessage(null);
    try {
      const next = await rearmAnchor(run, runnerId, a.id);
      setAnchors(next);
      announceAnchors(run, next);
      setMessage({ ok: true, text: "Armed again: the next Increase fidelity plans cameras for it." });
    } catch (e) {
      setMessage({ ok: false, text: `Could not re-arm: ${e instanceof Error ? e.message : "failed"}` });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (a: Anchor) => {
    setBusy(true);
    setMessage(null);
    try {
      const left = await removeAnchor(run, runnerId, a.id);
      setAnchors(left);
      announceAnchors(run, left);
      setMessage({ ok: true, text: "Removed." });
    } catch (e) {
      setMessage({ ok: false, text: `Could not remove: ${e instanceof Error ? e.message : "failed"}` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.panel} data-testid="splat-anchors" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      {open && list.length > 0 && (
        <ol className={styles.list} aria-label="Marked weak views">
          {list.map((a, i) => (
            <li key={a.id} className={styles.item}>
              <span className={styles.name} title={a.note || undefined}>
                <b>{i + 1}</b> {a.note || "no note"} <small>{anchorDistance(a).toFixed(1)} away{isApplied(a) ? " · applied" : ""}</small>
              </span>
              {isApplied(a) && (
                <button type="button" className="viewer-setting bl-btn" disabled={busy} onClick={() => void rearm(a)} title="An upgrade already added cameras for this view. Plan cameras for it again in the next one.">RE-ARM</button>
              )}
              <button type="button" className="viewer-setting bl-btn" onClick={() => goTo(navFromAnchor(a))} title="Fly the camera to this marked view">GO TO</button>
              <button type="button" className="viewer-setting bl-btn" disabled={busy} onClick={() => void remove(a)} title="Forget this marked view">REMOVE</button>
            </li>
          ))}
        </ol>
      )}
      {message && <div className={message.ok ? styles.good : styles.bad} role="status">{message.text}</div>}
      <div className={styles.bar}>
        <button type="button" className="viewer-setting bl-btn hot" disabled={busy || anchors === null || !canMark(list)} onClick={() => void mark()}
          title="Save this exact camera as a view that looks weak. The next Increase fidelity renders extra cameras around it.">
          MARK WEAK VIEW
        </button>
        <input className={styles.note} value={note} maxLength={200} placeholder="note (optional): back looks blurry" aria-label="Note for the marked view"
          onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") void mark(); }} />
        <button type="button" className={`viewer-setting bl-btn${open ? " on" : ""}`} aria-pressed={open} disabled={list.length === 0} onClick={() => setOpen((o) => !o)}
          title="Show the marked views">
          {list.filter((a) => !isApplied(a)).length} MARKED{list.some(isApplied) ? ` · ${list.filter(isApplied).length} APPLIED` : ""}{list.length >= MAX_ANCHORS ? " (FULL)" : ""}
        </button>
      </div>
    </div>
  );
}
