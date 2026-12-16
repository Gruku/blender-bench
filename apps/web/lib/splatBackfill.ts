// User intent: Eval Lab can switch "passive splatting" on or off for each runner and says in one line what it is doing
// (making X / waiting and why / N left / skipped). The runner's console owns the rule (console/splat_backfill.py);
// this is its remote control, reached through the same runner proxy as every other console setting.
import { apiError, runnerPath } from "./evalWorkspace";
import { DEV_WRITE_HEADERS } from "./devWriteHeader";

/** Rough GPU time of one splat job at today's default (400 views x 40k steps), for the MAKE SPLATS and passive-splatting confirms. */
export const SPLAT_JOB_MINUTES = 40;
export const fmtHours = (minutes: number) => (minutes < 90 ? `${Math.round(minutes)} min` : `${(minutes / 60).toFixed(1)} h`);

export type BackfillStatus = {
  enabled: boolean;
  /** off | making | waiting | done */
  state: "off" | "making" | "waiting" | "done";
  making: { job_id: string; run_id: string | null; state: "pending" | "running" } | null;
  /** Switched off while a backfill splat is queued or running: that one still finishes. */
  finishing_after_off: boolean;
  reason: string | null;
  next_run: string | null;
  remaining: number | null;
  done_this_session: number;
  done: string[];
  skipped: { run_id: string; reason: string; at?: string }[];
  skipped_count: number;
};

export type BackfillLine = { text: string; tone: "off" | "busy" | "wait" | "done" };

const shortRun = (id: string) => (id.length > 48 ? `${id.slice(0, 45)}...` : id);

/** The one status line a runner row shows. */
export function describeBackfill(s: BackfillStatus): BackfillLine {
  const left = s.remaining === null ? "" : ` ${s.remaining} left.`;
  const skipped = s.skipped_count ? ` ${s.skipped_count} skipped.` : "";
  const done = s.done_this_session ? ` ${s.done_this_session} made this session.` : "";
  if (s.making) {
    const run = s.making.run_id ? shortRun(s.making.run_id) : "a run";
    const what = s.making.state === "running" ? `Making the splat of ${run}.` : `Splat of ${run} is queued, waiting its turn.`;
    if (s.finishing_after_off) return { text: `${what} Passive splatting is off: this one finishes, then it stops.${done}`, tone: "busy" };
    return { text: `${what}${left}${done}${skipped}`, tone: "busy" };
  }
  if (!s.enabled) {
    return { text: s.remaining ? `Off. ${s.remaining} run${s.remaining === 1 ? "" : "s"} could get a splat.${done}${skipped}` : `Off.${done}${skipped}`, tone: "off" };
  }
  if (s.state === "done") return { text: `Idle. ${s.reason ?? "Nothing left to make"}.${done}${skipped}`, tone: "done" };
  return { text: `Idle, ${s.reason ? s.reason.replace(/^./, (c) => c.toLowerCase()) : "looking for the next run"}.${left}${done}${skipped}`, tone: "wait" };
}

export function isBackfillStatus(value: unknown): value is BackfillStatus {
  const v = value as Partial<BackfillStatus> | null;
  return !!v && typeof v === "object" && typeof v.enabled === "boolean" && typeof v.state === "string" && Array.isArray(v.skipped);
}

async function call(runnerId: string | null | undefined, init?: RequestInit, fetchImpl: typeof fetch = fetch): Promise<BackfillStatus> {
  const response = await fetchImpl(runnerPath("api/splat-backfill", runnerId), { cache: "no-store", signal: AbortSignal.timeout(20_000), ...init });
  const body = await response.json().catch(() => null);
  if (response.status === 404) throw new Error("This runner's console does not have passive splatting yet: update it from the station (Publish to runners).");
  if (!response.ok) throw new Error(apiError(body, `Request failed (${response.status})`));
  if (!isBackfillStatus(body)) throw new Error("This runner answered with something that is not a passive-splatting status");
  return body;
}

export const readBackfill = (runnerId: string | null | undefined, fetchImpl?: typeof fetch) => call(runnerId, undefined, fetchImpl);

export function writeBackfill(runnerId: string | null | undefined, patch: { enabled?: boolean; clear_skipped?: boolean }, fetchImpl?: typeof fetch): Promise<BackfillStatus> {
  return call(runnerId, { method: "POST", headers: { ...DEV_WRITE_HEADERS, "content-type": "application/json" }, body: JSON.stringify(patch) }, fetchImpl);
}
