"use client";

// User intent: show the background run sync where operators look at results (RESULTS and RUNS):
// per runner LAN/hub, why, what is downloading, what is queued, errors and conflicts — so a quiet
// sync never reads as a hang and a stuck one explains itself.
import { useEffect, useRef, useState } from "react";
import { startPoll } from "@/lib/poll";
import type { RunSyncStatus } from "@/lib/runSyncTypes";
import styles from "./EvalWorkspace.module.css";

const POLL_MS = 3_000;

const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** Tolerant of junk: the poll must never break the panel it sits in. */
function parseStatus(value: unknown): RunSyncStatus | null {
  const body = value as Partial<RunSyncStatus> | null;
  if (!body || typeof body !== "object" || !Array.isArray(body.runners)) return null;
  return body as RunSyncStatus;
}

export function SyncStrip({ onSynced }: { onSynced?: () => void }) {
  const [status, setStatus] = useState<RunSyncStatus | null>(null);
  const syncedTotal = useRef<number | null>(null);
  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;

  useEffect(() => {
    let stopped = false;
    const poll = async () => {
      try {
        const response = await fetch("/api/dev/run-sync", { cache: "no-store" });
        if (!response.ok) return;
        const next = parseStatus(await response.json());
        if (stopped || !next) return;
        setStatus(next);
        const total = next.runners.reduce((sum, runner) => sum + (runner.synced ?? 0), 0);
        if (syncedTotal.current !== null && total > syncedTotal.current) onSyncedRef.current?.();
        syncedTotal.current = total;
      } catch {
        // offline dev server: keep the last strip
      }
    };
    const stop = startPoll(poll, POLL_MS);
    return () => {
      stopped = true;
      stop();
    };
  }, []);

  if (!status || status.engine === "off") return null;
  if (status.engine === "standby") {
    return <div className={`${styles.syncStrip} ${styles.syncWarn}`}>SYNC STANDBY — another dev server holds the sync lock for this runs/ folder.</div>;
  }
  if (!status.runners.length) return null;

  const bad = status.runners.some((runner) => runner.last_error);
  const warn = status.runners.some((runner) => runner.conflicts > 0 || (runner.via !== "lan" && runner.why));
  return (
    <div className={`${styles.syncStrip} ${bad ? styles.syncBad : warn ? styles.syncWarn : ""}`} aria-label="Run sync status">
      {status.runners.map((runner) => (
        <div key={runner.id} className={styles.syncRow}>
          <b>SYNC · {runner.name}</b>
          {runner.via && <span className={styles.syncVia}>{runner.via.toUpperCase()}</span>}
          {runner.current
            ? <span>{runner.current.run_id} · {mb(runner.current.bytes_done)} / {mb(runner.current.bytes_total)}</span>
            : <span>{runner.queue ? `${runner.queue} queued` : "up to date"}</span>}
          {runner.current && runner.queue > 1 && <span>{runner.queue - 1} more queued</span>}
          {runner.why && <small>{runner.why}</small>}
          {runner.conflicts > 0 && <span>{runner.conflicts} conflict{runner.conflicts === 1 ? "" : "s"} (changed on both sides; not overwritten)</span>}
          {runner.last_error && <span>{runner.last_error}</span>}
        </div>
      ))}
    </div>
  );
}
