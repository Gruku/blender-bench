"use client";
// User intent: one small notice in Eval Lab when the dev PC's own console runs older code than the checkout, so the
// operator restarts it from the station instead of chasing a failing run list or a refused splat job (2026-11-30).
import { useEffect, useState } from "react";
import { staleLocalConsoleNotice, type ConsoleNotice, type ProbedRunner } from "@/lib/consoleCode";
import styles from "./LocalConsoleStaleNotice.module.css";

const CHECK_EVERY_MS = 60_000;

export default function LocalConsoleStaleNotice() {
  const [notice, setNotice] = useState<ConsoleNotice | null>(null);

  useEffect(() => {
    let alive = true;
    async function check() {
      try {
        const response = await fetch("/api/dev/runner-connection?health=local", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
        if (!response.ok) return;
        const body = await response.json() as { runners?: ProbedRunner[] };
        if (alive) setNotice(staleLocalConsoleNotice(body.runners ?? []));
      } catch { /* advisory: a failed check says nothing */ }
    }
    void check();
    const timer = window.setInterval(() => void check(), CHECK_EVERY_MS);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  if (!notice) return null;
  return (
    <div className={styles.notice} role="status">
      <b>{notice.headline}</b>
      <span>{notice.reason}. {notice.restart}</span>
      {notice.files.length > 0 && <code>{notice.files.join(", ")}</code>}
    </div>
  );
}
