"use client";

// User intent: show, on every Eval Lab tab, each remote runner's content-sync state and code drift
// against master, and offer PUBLISH (the click is the go-ahead; nothing publishes automatically).
import { useEffect, useRef, useState } from "react";
import type { FleetStatus, Relation, RunnerFleetStatus } from "@/lib/contentSyncTypes";
import { DEV_WRITE_HEADERS } from "@/lib/devWriteHeader";
import { startPoll } from "@/lib/poll";
import styles from "./EvalWorkspace.module.css";

const POLL_MS = 3_000;
const PUBLISH_POLL_MS = 2_000;

type PublishStatus = {
  state: "idle" | "running" | "stopping" | "succeeded" | "failed";
  dry_run: boolean;
  exit_code: number | null;
  log_tail: string[];
  preflight: { ok: boolean; reasons: string[] };
};

const short = (rev: string | null | undefined, n = 7) => (rev ? rev.slice(0, n) : "?");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Tolerant of junk: the poll must never break the workspace it sits in. */
export function parseFleet(value: unknown): FleetStatus | null {
  const b = value as Partial<FleetStatus> | null;
  if (!b || typeof b !== "object" || !Array.isArray(b.runners) || typeof b.engine !== "string") return null;
  return b as FleetStatus;
}
function parsePublish(value: unknown): PublishStatus | null {
  const b = value as Partial<PublishStatus> | null;
  if (!b || typeof b !== "object" || typeof b.state !== "string" || !b.preflight || !Array.isArray(b.preflight.reasons)) return null;
  return { ...(b as PublishStatus), log_tail: Array.isArray(b.log_tail) ? b.log_tail : [] };
}

export function relationText(rel: Relation, rev: string | null, extra = ""): string {
  const pkg = rev ? `package ${short(rev)} · ` : "";
  switch (rel.kind) {
    case "current": return `${pkg}current${rel.non_code_behind ? ` (${plural(rel.non_code_behind, "non-code commit")} behind)` : ""}${extra}`;
    case "behind": return `${pkg}${plural(rel.commits, "code commit")} behind master${rel.areas.length ? ` (${rel.areas.join(", ")})` : ""}${extra}`;
    case "ahead": return `${pkg}ahead of master by ${rel.commits} (published from a branch)${extra}`;
    case "diverged": return `${pkg}diverged (${rel.behind} behind, ${rel.ahead} ahead)${extra}`;
    case "unknown_revision": return `${pkg}unknown revision${extra}`;
    default: return `unknown: runner predates revision reporting; PUBLISH fixes this${extra}`;
  }
}

export function contentText(r: RunnerFleetStatus, nowMs: number): string {
  const c = r.content;
  switch (c.state) {
    case "in_sync": {
      const last = c.last_result && (c.last_result.written.length || c.last_result.deleted.length)
        ? ` · last push ${c.last_result.written.length} written, ${c.last_result.deleted.length} deleted` : "";
      return `✓ IN SYNC · ${short(c.local_hash, 8)} · ${c.files ?? "?"} files${last}`;
    }
    case "stale": {
      const d = c.diff;
      if (!d) return "STALE · local edits pending";
      const parts = [d.changed.length && `${d.changed.length} changed`, d.added.length && `${d.added.length} added`, d.removed.length && `${d.removed.length} removed`].filter(Boolean);
      const names = [...d.changed, ...d.added, ...d.removed].slice(0, 2).join(", ");
      return `STALE · ${parts.join(", ") || `${d.total} files`}${names ? ` · ${names}${d.total > 2 ? ", …" : ""}` : ""}`;
    }
    case "syncing": return "SYNCING…";
    case "failed": {
      const secs = c.next_retry_iso ? Math.max(0, Math.round((Date.parse(c.next_retry_iso) - nowMs) / 1000)) : null;
      return `FAILED · ${c.last_error ?? "error"}${secs !== null ? ` · retry ${secs}s` : ""}`;
    }
    case "offline": return "OFFLINE · syncs on reconnect";
    default: return "UNKNOWN";
  }
}

export function codeText(r: RunnerFleetStatus): string {
  return relationText(r.code.relation, r.code.package_revision, r.code.package_dirty ? " · dirty build" : "");
}

export function updateText(r: RunnerFleetStatus): string {
  const q = r.code.queue;
  switch (r.code.update) {
    case "pending": return "update pending · applies on next check";
    case "waiting_idle": return `update waiting for idle queue (${q?.running ?? 0} running, ${q?.pending ?? 0} pending)`;
    case "applying": return "update applying…";
    case "console_down": return "console down";
    case "none": return "no update pending";
    default: return "—";
  }
}

const versionGt = (a: string, b: string) => {
  const pa = a.split(".").map(Number); const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};

export function RunnerFleetStrip({ onContentSynced, onStatus }: { onContentSynced?: () => void; onStatus?: (s: FleetStatus | null) => void }) {
  const [fleet, setFleet] = useState<FleetStatus | null>(null);
  const [publish, setPublish] = useState<PublishStatus | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const total = useRef<number | null>(null);
  const cb = useRef(onContentSynced);
  cb.current = onContentSynced;
  const statusCb = useRef(onStatus);
  statusCb.current = onStatus;

  useEffect(() => {
    let stopped = false;
    const poll = async () => {
      try {
        const res = await fetch("/api/dev/runner-content-sync", { cache: "no-store" });
        if (!res.ok) return;
        const next = parseFleet(await res.json());
        if (stopped || !next) return;
        setFleet(next);
        setNowMs(Date.now());
        statusCb.current?.(next);
        if (typeof next.content_synced_total === "number") {
          if (total.current !== null && next.content_synced_total !== total.current) cb.current?.();
          total.current = next.content_synced_total;
        }
      } catch { /* offline dev server: keep the last strip */ }
    };
    const stop = startPoll(poll, POLL_MS);
    return () => { stopped = true; stop(); };
  }, []);

  const running = publish?.state === "running" || publish?.state === "stopping";
  // Only poll publish status while the strip is actually showing runners.
  const visible = !!fleet && fleet.engine !== "off" && fleet.runners.length > 0;
  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    const poll = async () => {
      try {
        const res = await fetch("/api/dev/runner-publish", { cache: "no-store" });
        if (!res.ok) return;
        const next = parsePublish(await res.json());
        if (!stopped && next) setPublish(next);
      } catch { /* keep the last status */ }
    };
    const stop = startPoll(poll, running ? PUBLISH_POLL_MS : POLL_MS);
    return () => { stopped = true; stop(); };
  }, [running, visible]);

  const start = async (dryRun: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/dev/runner-publish", {
        method: "POST", headers: { ...DEV_WRITE_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ dry_run: dryRun }), cache: "no-store",
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setMessage(body.error || `publish refused (${res.status})`);
      else { setShowLog(true); const next = parsePublish({ ...body, preflight: publish?.preflight ?? { ok: true, reasons: [] } }); if (next) setPublish(next); }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "publish request failed");
    } finally {
      setBusy(false);
    }
  };

  const retry = async (id: string) => {
    try {
      await fetch(`/api/dev/runner-content-sync?bench_runner=${encodeURIComponent(id)}`, { method: "POST", headers: DEV_WRITE_HEADERS, cache: "no-store" });
    } catch { /* the next poll shows the failure */ }
  };

  if (fleet && fleet.engine !== "running" && fleet.engine_why) {
    return <div className={`${styles.fleetStrip} ${styles.fleetNote}`} aria-label="Runner fleet status">Runner content sync {fleet.engine}: {fleet.engine_why}</div>;
  }
  if (!fleet || fleet.engine === "off" || !fleet.runners.length) return null;

  const hub = fleet.hub;
  const confirmPublish = () => {
    const rel = hub?.relation;
    const behind = rel && (rel.kind === "behind" || rel.kind === "diverged") ? `${rel.kind === "behind" ? rel.commits : rel.behind} code commit(s) behind (${rel.areas.join(", ") || "no code areas"})` : "hub revision unknown or not behind";
    const full = !!(fleet.master.cargo_version && hub?.version && versionGt(fleet.master.cargo_version, hub.version));
    const ok = window.confirm(
      `Publish the runner package for master ${short(fleet.master.revision)} to all runners?\n\n${behind}\nThis ships a ${full ? `FULL RELEASE (exe ${fleet.master.cargo_version})` : "package-only update"}. Runners apply it when their queue is idle.`,
    );
    if (ok) void start(false);
  };

  const reasons = publish?.preflight.reasons ?? [];
  const canPublish = !!hub && hub.publish_available && !!publish?.preflight.ok && !running && !busy;
  const canDry = !!publish?.preflight && !running && !busy;
  const bad = fleet.runners.some((r) => r.content.state === "failed");

  return (
    <div className={`${styles.fleetStrip} ${bad ? styles.fleetStripBad : ""}`} aria-label="Runner fleet status">
      {fleet.runners.map((r) => (
        <div key={r.id} className={styles.fleetRow} data-runner={r.id}>
          <b title={r.name}>{r.name}</b>
          <span title={r.content.last_error ?? ""}>
            {contentText(r, nowMs)}
            {r.content.state === "failed" && <button className={styles.fleetBtn} onClick={() => void retry(r.id)}>RETRY</button>}
          </span>
          <span title={codeText(r)}>{codeText(r)}</span>
          <span>{updateText(r)}</span>
          <span>exe {r.code.agent_version ?? "?"}</span>
        </div>
      ))}
      {hub && (
        <div className={`${styles.fleetRow} ${styles.fleetHub}`}>
          <b>HUB</b>
          <span title={reasons.join("; ")}>
            {relationText(hub.relation, hub.package_revision)} · master {short(fleet.master.revision)}
          </span>
          <span className={styles.fleetActions}>
            <button className="bl-btn" disabled={!canPublish} onClick={confirmPublish}>PUBLISH</button>
            <button className="bl-btn" disabled={!canDry} onClick={() => void start(true)}>DRY RUN</button>
            {publish && publish.state !== "idle" && <button className="bl-btn" onClick={() => setShowLog((v) => !v)}>{showLog ? "HIDE LOG" : "LOG"}</button>}
          </span>
          <span title={reasons.join("; ")}>{running ? (publish?.state === "stopping" ? "stopping…" : "publishing…") : message ?? (hub.latest_error ? hub.latest_error : !canPublish && reasons.length ? reasons[0] : hub.publish_available ? "" : "hub is current")}</span>
          <span title={hub.cargo_bump_warning ?? ""}>exe {hub.version ?? "?"}{hub.cargo_bump_warning ? ` · ${hub.cargo_bump_warning}` : ""}</span>
        </div>
      )}
      {showLog && publish && <pre className={styles.fleetLog} aria-label="Publish log">{publish.log_tail.join("\n") || "(no output yet)"}</pre>}
    </div>
  );
}
