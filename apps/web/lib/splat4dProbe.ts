// User intent: the pure half of the per-run "4D probe" (Splat4dProbe): what the runner's GET /api/splat4d-probe/<run>
// says, how its result reads in a few lines (pass/fail, ms per step, VRAM, PSNR), and the job it queues, so the
// component stays a thin view. The probe is S0 of the 4D-splat plan: does the trainer run on that runner's GPU at all.

export type ProbeFailure = { stage: string; kind: string; error: string };

export type ProbeSummary = {
  /** blocked = the probe could not start (the CUDA toolkit / MSVC build tools need a one-time administrator install). */
  verdict: "pass" | "fail" | "no-motion" | "blocked";
  reasons?: string[];
  ms_per_step?: number | null;
  ms_per_step_source?: "ftgs-bench" | "train-wall" | null;
  vram_peak_mb?: number | null;
  vram_total_mb?: number | null;
  psnr_test?: number | null;
  psnr_blank?: number | null;
  psnr_margin_db?: number;
  n_gaussians?: number | null;
  projected_30k_steps_h?: number | null;
  gpu?: string | null;
  failure?: ProbeFailure | null;
  finished_at?: string;
};

export type ProbeJob = {
  id: string;
  status: string; // pending | running | done | error | cancelled ...
  position?: number | null;
  blocked_reason?: string | null;
  error?: string | null;
  progress?: { stage?: string | null; pct?: number } | null;
};

export type ProbeTool = { status: string; installed?: string | null; on_demand?: boolean; why?: string } | null;

export type ProbePrereqs = { ok: boolean; missing: string[]; command: string };
export type Estimate = { download_gb: string; disk_gb: number; minutes: string; installs: string };

export type ProbeInfo = {
  run_id: string;
  eligible: boolean;
  reason?: string | null;
  /** What would refuse a queued probe on this runner (a 409), already named with its fix. */
  missing?: string[];
  tool?: ProbeTool;
  tool_note?: Estimate | null;
  /** The administrator-only part (CUDA toolkit, MSVC build tools); null once the venv is installed or when unknown. */
  prereqs?: ProbePrereqs | null;
  prereqs_note?: Estimate | null;
  job?: ProbeJob | null;
  status?: { stage?: string; failed_stage?: string; error?: string; updated_at?: string } | null;
  summary?: ProbeSummary | null;
  defaults?: Record<string, number | string | boolean>;
};

export type Tone = "good" | "bad" | "notice" | "muted";

/** force = run it again although the last result is up to date (a finished probe otherwise answers "up to date"). */
export function jobBody(run: string, force = false): { type: string; subject: { runs: string[] }; params: Record<string, boolean>; origin: string } {
  return { type: "splat-4d-probe", subject: { runs: [run] }, params: force ? { force: true } : {}, origin: "probe-4d" };
}

export const fmtMs = (v: number | null | undefined): string | null => (v == null || !Number.isFinite(v) ? null : v >= 100 ? v.toFixed(0) : v.toFixed(1));
export const fmtDb = (v: number | null | undefined): string | null => (v == null || !Number.isFinite(v) ? null : v.toFixed(1));
/** MiB shown as GB with one decimal: 5120 -> "5.0". */
export const fmtGb = (mb: number | null | undefined): string | null => (mb == null || !Number.isFinite(mb) ? null : (mb / 1024).toFixed(1));

export function isActive(job: ProbeJob | null | undefined): boolean {
  return !!job && (job.status === "pending" || job.status === "running");
}

function numbers(s: ProbeSummary): string {
  const bits: string[] = [];
  const ms = fmtMs(s.ms_per_step);
  const gb = fmtGb(s.vram_peak_mb);
  const db = fmtDb(s.psnr_test);
  if (ms) bits.push(ms + " ms/step");
  if (gb) bits.push(gb + " GB VRAM");
  if (db) bits.push("PSNR " + db + " dB");
  return bits.join(" · ");
}

/** The one line beside the button: queued / running / the verdict with its numbers / a failed job. Null = nothing yet. */
export function headline(info: ProbeInfo | null): { tone: Tone; text: string } | null {
  if (!info) return null;
  const job = info.job;
  if (job && job.status === "running") {
    const pct = job.progress?.pct;
    return { tone: "notice", text: "PROBE RUNNING: " + (job.progress?.stage ?? "starting") + (pct != null ? " " + Math.round(pct * 100) + "%" : "") };
  }
  if (job && job.status === "pending") {
    return { tone: "notice", text: "PROBE QUEUED" + (job.position != null ? " (position " + job.position + ")" : "") + (job.blocked_reason ? " - " + job.blocked_reason : "") };
  }
  const s = info.summary;
  if (s) {
    if (s.verdict === "blocked") return { tone: "bad", text: "4D PROBE BLOCKED - needs a one-time administrator setup on the runner" };
    if (s.verdict === "no-motion") return { tone: "muted", text: "4D PROBE: nothing moves in this run, so there is no 4D layer to probe" };
    const n = numbers(s);
    if (s.verdict === "pass") return { tone: "good", text: "4D PROBE PASS" + (n ? " - " + n : "") };
    const why = s.failure ? s.failure.stage + ": " + s.failure.kind : (s.reasons?.[0] ?? "see the dialog");
    return { tone: "bad", text: "4D PROBE FAIL - " + why };
  }
  const st = info.status;
  if (job?.status === "error" || st?.stage === "failed") {
    return { tone: "bad", text: "PROBE JOB FAILED" + (st?.failed_stage ? " at " + st.failed_stage : "") + ": " + (st?.error ?? job?.error ?? "see the runner log") };
  }
  return null;
}

/** The few lines of a finished probe: the numbers S0's pass rule reads, then why it failed when it did. */
export function resultLines(s: ProbeSummary): string[] {
  if (s.verdict === "blocked") return ["The probe did not run: " + (s.reasons?.[0] ?? "the build tools are missing")];
  const lines: string[] = [];
  const ms = fmtMs(s.ms_per_step);
  lines.push(ms ? ms + " ms per step" + (s.ms_per_step_source === "train-wall" ? " (the training time; the bench gave none)" : "") : "ms per step: unknown");
  const gb = fmtGb(s.vram_peak_mb);
  lines.push(gb ? "peak VRAM " + gb + " GB" + (s.vram_total_mb ? " of " + fmtGb(s.vram_total_mb) + " GB" : "") : "peak VRAM: unknown");
  const psnr = fmtDb(s.psnr_test);
  const blank = fmtDb(s.psnr_blank);
  lines.push(psnr ? "test PSNR " + psnr + " dB" + (blank ? "; a blank image scores " + blank + " dB, the rule wants +" + (s.psnr_margin_db ?? 3) + " dB" : "") : "test PSNR: unknown");
  if (s.projected_30k_steps_h) lines.push("30k steps would take about " + s.projected_30k_steps_h.toFixed(1) + " h at this probe's size (the real run is bigger)");
  if (s.verdict === "fail") for (const r of s.reasons ?? []) lines.push("FAIL: " + r);
  return lines;
}

/** The compiler / trainer error of a failed probe, cut to a readable length. */
export function failureText(s: { failure?: ProbeFailure | null; [key: string]: unknown } | null | undefined, maxLines = 12): string | null {
  const err = s?.failure?.error;
  if (!err) return null;
  const lines = err.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length <= maxLines) return lines.join("\n");
  return [...lines.slice(0, maxLines), "... (" + (lines.length - maxLines) + " more lines in splat4d/probe/summary.json)"].join("\n");
}

/** The one-time administrator setup, when the runner lacks the CUDA toolkit or the MSVC build tools; null otherwise. */
export function prereqsNote(info: Pick<ProbeInfo, "prereqs" | "prereqs_note"> | null): { text: string; command: string } | null {
  const p = info?.prereqs;
  if (!p || p.ok) return null;
  const n = info?.prereqs_note;
  const size = n ? " (about " + n.download_gb + " GB to download, " + n.disk_gb + " GB of disk, " + n.minutes + " min)" : "";
  return {
    text: "This runner needs a one-time administrator setup before the 4D trainer can run: " + p.missing.join("; ") + size +
      ". Someone at the runner PC opens PowerShell with Run as administrator and runs the command below, once. The runner never installs these by itself.",
    command: p.command,
  };
}

/** What the first run will install (no administrator needed), or null when ftgs is there or the runner did not say. */
export function installNote(info: Pick<ProbeInfo, "tool" | "tool_note"> | null): string | null {
  if (!info?.tool || info.tool.status !== "missing") return null;
  const n = info.tool_note;
  if (!n) return "The first run installs the 4D trainer's Python side on this runner (several GB).";
  return "The first run installs the 4D trainer on this runner (" + n.installs + "): about " + n.download_gb + " GB to download, " + n.disk_gb + " GB of disk, " + n.minutes + " min, before the probe itself starts. It is not interrupted by queued evals.";
}
