"use client";

// User intent: the operator sees and edits a runner's quiet hours (local-time windows when GPU jobs do not
// start) from Eval Lab, a dev tool only; the runner's console owns the rule, this is its remote control.
import { useCallback, useEffect, useState } from "react";
import { apiError, runnerPath } from "@/lib/evalWorkspace";
import { DEV_WRITE_HEADERS } from "@/lib/devWriteHeader";
import styles from "./EvalWorkspace.module.css";

type Win = { start: string; end: string };
export type QuietHoursStatus = {
  windows: Win[]; active: boolean; active_until: string | null; now: string; timezone: string | null;
};

export function describeQuiet(s: QuietHoursStatus): string {
  const zone = s.timezone ? ` (${s.timezone})` : "";
  if (s.active) return `QUIET NOW until ${s.active_until?.slice(11, 16) ?? "?"}${zone}: splat and Blender render jobs wait.`;
  if (!s.windows.length) return "No quiet hours set: GPU jobs start any time.";
  return `Not in a quiet window now. Windows use the runner's local time${zone}.`;
}

export function QuietHoursPanel({ runnerId }: { runnerId?: string | null }) {
  const [status, setStatus] = useState<QuietHoursStatus | null>(null);
  const [draft, setDraft] = useState<Win[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  const call = useCallback(async (init?: RequestInit): Promise<QuietHoursStatus> => {
    const response = await fetch(runnerPath("api/quiet-hours", runnerId), { cache: "no-store", ...init });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(apiError(body, `Request failed (${response.status})`));
    return body as QuietHoursStatus;
  }, [runnerId]);

  useEffect(() => {
    let live = true;
    call().then((s) => { if (live) { setStatus(s); setDraft(s.windows); } })
      .catch((e) => { if (live) setMsg(e instanceof Error ? e.message : "Quiet hours unavailable"); });
    return () => { live = false; };
  }, [call]);

  async function save() {
    try {
      const s = await call({ method: "PUT", headers: { ...DEV_WRITE_HEADERS, "content-type": "application/json" }, body: JSON.stringify({ windows: draft }) });
      setStatus(s); setDraft(s.windows); setMsg("Saved.");
    } catch (e) { setMsg(e instanceof Error ? e.message : "Could not save"); }
  }
  const edit = (i: number, key: keyof Win, value: string) => setDraft(draft.map((w, j) => (j === i ? { ...w, [key]: value } : w)));

  return <section className={styles.quietHours} aria-label="Quiet hours">
    <b>QUIET HOURS</b>
    <span>{status ? describeQuiet(status) : "Loading..."}</span>
    {draft.map((w, i) => <div key={i} className={styles.quietRow}>
      <input type="time" aria-label={`Window ${i + 1} start`} value={w.start} onChange={(e) => edit(i, "start", e.target.value)} />
      <span>to</span>
      <input type="time" aria-label={`Window ${i + 1} end`} value={w.end} onChange={(e) => edit(i, "end", e.target.value)} />
      <button className="bl-btn" onClick={() => setDraft(draft.filter((_, j) => j !== i))}>REMOVE</button>
    </div>)}
    <div className={styles.quietRow}>
      <button className="bl-btn" onClick={() => setDraft([...draft, { start: "22:00", end: "07:00" }])}>ADD WINDOW</button>
      <button className="bl-btn hot" onClick={() => void save()}>SAVE</button>
      {msg && <small>{msg}</small>}
    </div>
  </section>;
}
