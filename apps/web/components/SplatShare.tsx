"use client";
// User intent: a "DOWNLOAD HTML" action beside every run's splat (Eval Lab run view, /dev/splats inspector and compare):
// one click packs the splat into a single self-contained Blender-Bench page on the console that holds the run, shows
// that it is working (and what it is doing), then saves the file. A repeat click is instant (the console caches it).
import { useCallback, useEffect, useRef, useState } from "react";
import { runnerPath } from "@/lib/evalWorkspace";
import {
  pickHolder,
  shareButton,
  shareFileUrl,
  shareLine,
  shareStatusPath,
  type SharePhase,
  type ShareStatus,
} from "@/lib/splatShare";
import styles from "./SplatShare.module.css";

const POLL_MS = 1500;
const MAX_POLL_FAILURES = 4;

type Holder = { id: string | null; name: string; status: ShareStatus };

async function readStatus(run: string, runnerId: string | null, init?: RequestInit): Promise<{ status: ShareStatus | null; error?: string; http: number }> {
  const response = await fetch(runnerPath(shareStatusPath(run), runnerId), { cache: "no-store", ...init });
  const body = (await response.json().catch(() => null)) as (ShareStatus & { error?: string }) | null;
  if (!response.ok) return { status: null, error: body?.error ?? `HTTP ${response.status}`, http: response.status };
  return { status: body, http: response.status };
}

/** Runners holding this run: the given one, else every registered runner (else the active one) asked in parallel. */
async function findHolders(run: string, runnerId: string | null | undefined, runnerName?: string): Promise<{ holders: Holder[]; errors: string[] }> {
  if (runnerId !== undefined) {
    const { status, error, http } = await readStatus(run, runnerId);
    if (status) return { holders: [{ id: runnerId, name: runnerName ?? runnerId ?? "runner", status }], errors: [] };
    return { holders: [], errors: http === 404 ? [] : [error ?? "unreachable"] };
  }
  const reg = (await fetch("/api/dev/runner-connection", { cache: "no-store" }).then((r) => r.json()).catch(() => null)) as
    | { runners?: { id: string; name: string }[] }
    | null;
  const targets: { id: string | null; name: string }[] = reg?.runners?.length ? reg.runners : [{ id: null, name: "this runner" }];
  const errors: string[] = [];
  const found = await Promise.all(
    targets.map(async (t) => {
      try {
        const { status, error, http } = await readStatus(run, t.id);
        if (status) return { id: t.id, name: t.name, status } as Holder;
        if (http !== 404) errors.push(`${t.name}: ${error}`);
      } catch (e) {
        errors.push(`${t.name}: ${e instanceof Error ? e.message : "unreachable"}`);
      }
      return null;
    }),
  );
  return { holders: found.filter((h): h is Holder => h !== null), errors };
}

function saveFile(url: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = "";
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export default function SplatShare({ run, runnerId, runnerName, buttonClassName, label }: {
  run: string;
  /** The runner holding the run (Eval Lab knows it; null = the active one); omitted = ask every registered runner. */
  runnerId?: string | null;
  runnerName?: string;
  buttonClassName?: string;
  /** Replaces the idle button label (`DOWNLOAD HTML`) where the page already has a row of download buttons to sit among. */
  label?: string;
}) {
  const [phase, setPhase] = useState<SharePhase>("idle");
  const [status, setStatus] = useState<ShareStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [holder, setHolder] = useState<Holder | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const fail = useCallback((text: string) => {
    if (!alive.current) return;
    setError(text);
    setPhase("error");
  }, []);

  const finish = useCallback((rid: string | null, done: ShareStatus) => {
    if (!alive.current) return;
    setStatus(done);
    setPhase("ready");
    saveFile(shareFileUrl(run, rid));
  }, [run]);

  const poll = useCallback(async (rid: string | null) => {
    let failures = 0;
    while (alive.current) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      if (!alive.current) return;
      try {
        const { status: s, error: e } = await readStatus(run, rid);
        if (!s) throw new Error(e ?? "no answer");
        failures = 0;
        setStatus(s);
        if (s.state === "ready") return finish(rid, s);
        if (s.state === "failed") return fail(s.error ?? "Packing failed.");
        if (s.state === "unavailable") return fail(`No downloadable splat: ${s.reason ?? "not finished"}.`);
        if (s.state === "none") return fail("The runner lost the packing job (it may have restarted). Click again to retry.");
      } catch (e) {
        failures += 1;
        if (failures >= MAX_POLL_FAILURES) return fail(`Lost the runner while packing: ${e instanceof Error ? e.message : "no answer"}. Click again to resume.`);
      }
    }
  }, [run, fail, finish]);

  const start = async () => {
    setError(null);
    setStatus(null);
    try {
      let target = holder;
      if (!target) {
        setPhase("finding");
        const { holders, errors } = await findHolders(run, runnerId, runnerName);
        const found = pickHolder(holders);
        if (!found) return fail(`No registered runner holds this run${errors.length ? ` (${errors.join("; ")})` : ""}.`);
        if (found.status.state === "unavailable") {
          setStatus(found.status); // the line says why; nothing to pack, so no holder is remembered
          setHolder(null);
          setPhase("idle");
          return;
        }
        target = found;
        setHolder(found);
      }
      setPhase("starting");
      const response = await fetch(runnerPath(shareStatusPath(run), target.id), { method: "POST", cache: "no-store" });
      const body = (await response.json().catch(() => null)) as (ShareStatus & { error?: string }) | null;
      if (!response.ok || !body) return fail(body?.error ?? `HTTP ${response.status}`);
      setStatus(body);
      if (body.state === "ready") return finish(target.id, body);
      setPhase("packing");
      await poll(target.id);
    } catch (e) {
      fail(e instanceof Error ? e.message : "request failed");
    }
  };

  const button = shareButton(phase);
  const line = shareLine(phase, status, error, holder?.name ?? runnerName);
  const rid = holder?.id ?? runnerId ?? null;
  return (
    <span className={styles.wrap}>
      <button type="button" className={buttonClassName ?? styles.trigger} disabled={button.disabled} title={button.title} onClick={() => void start()}>
        {label && button.label === "DOWNLOAD HTML" ? label : button.label}
      </button>
      {phase === "ready" && status?.state === "ready" && (
        <a className={buttonClassName ?? styles.trigger} href={shareFileUrl(run, rid)} download style={{ textDecoration: "none" }} title="Save the page again">
          SAVE AGAIN
        </a>
      )}
      {line && (
        <span className={`${styles.note} ${styles[line.tone]}`} role={line.tone === "bad" ? "alert" : "status"} aria-live="polite">
          {line.text}
        </span>
      )}
    </span>
  );
}
