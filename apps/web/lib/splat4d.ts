// User intent: the pure half of the per-run "4D splat" block (Splat4d): what the runner's GET /api/splat4d/<run> says,
// how a running job reads (stage, %, ETA), how the finished 4D splat scores against Blender (held-out orbit, the run's own
// camera, random held-out cameras, each next to a blank-image baseline) and where its worst frames are, so the operator
// can queue it, follow it and judge the result by eye without opening a file.
import { fmtDb, type ProbeFailure, type ProbeInfo, type ProbeJob, type Tone } from "./splat4dProbe";

export type Kind = "orbit" | "hero" | "heldout";
export type KindScores = Partial<Record<Kind, number | null>>;

export type Full4dSummary = {
  verdict: "done" | "fail" | "no-motion" | "blocked";
  reasons?: string[];
  warnings?: string[];
  psnr?: KindScores;
  psnr_blank?: KindScores;
  videos?: Partial<Record<"orbit" | "hero", string>>;
  frames?: number[] | null;
  fps?: number | null;
  train?: { iterations?: number; iteration_reached?: number | null; capped?: boolean; train_s?: number | null;
    ms_per_step?: number | null; vram_peak_mb?: number | null; n_gaussians?: number | null };
  web?: { ok?: boolean | null; file?: string | null; bytes?: number | null; count?: number | null };
  background?: { ok?: boolean | null; psnr?: number | null; splats?: number | null; skipped?: boolean | null };
  gpu_hours?: number | null;
  failure?: ProbeFailure | null;
  finished_at?: string;
};

export type StageState = { name: string; state: "done" | "running" | "pending" | "failed" };
export type Full4dProgress = {
  stage?: string | null;
  pct?: number;
  eta_s?: number | null;
  stages?: StageState[];
  images?: { done: number; total: number } | null;
  train?: { step: number; total: number; spent_s?: number; cap_s?: number } | null;
};
export type Full4dJob = Omit<ProbeJob, "progress"> & { progress?: Full4dProgress | null };
export type FrameRow = { frame: number; timestamp?: number | null } & KindScores;
export type Budget = { images: number; render_h: number; train_h: number; background_h: number; eval_video_export_h: number;
  total_h: number; step_ms_assumed?: number; train_cap_h?: number };

export type Full4dInfo = Omit<ProbeInfo, "summary" | "job"> & {
  summary?: Full4dSummary | null;
  job?: Full4dJob | null;
  files?: Partial<Record<"orbit_video" | "orbit_poster" | "hero_video" | "hero_poster" | "sog" | "sog_meta", string>>;
  frames?: FrameRow[] | null;
  probe?: { verdict?: string | null; ms_per_step?: number | null; vram_peak_mb?: number | null; psnr_test?: number | null } | null;
  budget?: Budget | null;
  n_frames?: number | null;
};

export const KIND_LABEL: Record<Kind, string> = { orbit: "held-out orbit", hero: "the run's own camera", heldout: "random held-out cameras" };

/** force = make it again although the result is up to date (a finished job otherwise answers "up to date"). */
export function jobBody4d(run: string, force = false) {
  return { type: "splat-4d", subject: { runs: [run] }, params: force ? { force: true } : {}, origin: "splat-4d" };
}

export function fmtDuration(s: number | null | undefined): string | null {
  if (s == null || !Number.isFinite(s) || s < 0) return null;
  const m = Math.round(s / 60);
  if (m < 60) return m + " min";
  const h = Math.floor(m / 60);
  return h + " h" + (m % 60 ? " " + (m % 60) + " min" : "");
}

/** The one line beside the button. Null = nothing yet. */
export function headline4d(info: Full4dInfo | null): { tone: Tone; text: string } | null {
  if (!info) return null;
  const job = info.job;
  if (job && job.status === "running") {
    const p = job.progress;
    const pct = p?.pct != null ? " " + Math.round(p.pct * 100) + "%" : "";
    const eta = fmtDuration(p?.eta_s);
    return { tone: "notice", text: "4D SPLAT RUNNING: " + (p?.stage ?? "starting") + pct + (eta ? " · about " + eta + " left" : "") };
  }
  if (job && job.status === "pending") {
    return { tone: "notice", text: "4D SPLAT QUEUED" + (job.position != null ? " (position " + job.position + ")" : "") + (job.blocked_reason ? " - " + job.blocked_reason : "") };
  }
  const s = info.summary;
  if (s) {
    if (s.verdict === "blocked") return { tone: "bad", text: "4D SPLAT BLOCKED - needs a one-time administrator setup on the runner" };
    if (s.verdict === "no-motion") return { tone: "muted", text: "4D SPLAT: nothing moves in this run" };
    if (s.verdict === "fail") return { tone: "bad", text: "4D SPLAT FAILED - " + (s.failure ? s.failure.stage + ": " + s.failure.kind : s.reasons?.[0] ?? "see the dialog") };
    const db = fmtDb(s.psnr?.orbit);
    const blank = fmtDb(s.psnr_blank?.orbit);
    return { tone: s.warnings?.length ? "notice" : "good", text: "4D SPLAT READY" + (db ? " - held-out orbit " + db + " dB" + (blank ? " (blank " + blank + ")" : "") : "") };
  }
  const st = info.status;
  if (job?.status === "error" || st?.stage === "failed") {
    return { tone: "bad", text: "4D SPLAT JOB FAILED" + (st?.failed_stage ? " at " + st.failed_stage : "") + ": " + (st?.error ?? job?.error ?? "see the runner log") };
  }
  return null;
}

/** What the defaults cost on this runner, in one sentence. */
export function budgetLine(b: Budget | null | undefined, nFrames?: number | null): string | null {
  if (!b) return null;
  const cap = b.train_cap_h != null ? "training up to " + b.train_cap_h + " h" : "training " + b.train_h + " h";
  return "About " + b.total_h.toFixed(1) + " GPU-hours on this runner" + (nFrames ? " for " + nFrames + " frames" : "") +
    ": rendering " + b.render_h.toFixed(1) + " h (" + b.images + " images), " + cap + ", the static background " +
    b.background_h.toFixed(1) + " h, eval and export " + b.eval_video_export_h.toFixed(2) + " h. It gives way to evals and resumes where it stopped.";
}

/** "PSNR vs Blender" lines per camera kind, each with its blank-image baseline (higher is better). */
export function scoreLines(s: Full4dSummary): string[] {
  const out: string[] = [];
  for (const k of ["orbit", "hero", "heldout"] as Kind[]) {
    const db = fmtDb(s.psnr?.[k]);
    if (!db) continue;
    const blank = fmtDb(s.psnr_blank?.[k]);
    out.push(KIND_LABEL[k] + ": " + db + " dB" + (blank ? " (an empty frame scores " + blank + ")" : ""));
  }
  return out;
}

/** Model facts in one line: Gaussians, steps (capped?), training time, ms/step, VRAM. */
export function trainLine(s: Full4dSummary): string | null {
  const t = s.train;
  if (!t) return null;
  const bits: string[] = [];
  if (t.n_gaussians) bits.push(t.n_gaussians.toLocaleString("en-US") + " Gaussians");
  if (t.iteration_reached) bits.push(t.iteration_reached.toLocaleString("en-US") + (t.iterations && t.iteration_reached < t.iterations ? " of " + t.iterations.toLocaleString("en-US") : "") + " steps" + (t.capped ? " (time cap)" : ""));
  const d = fmtDuration(t.train_s);
  if (d) bits.push(d + " training");
  if (t.ms_per_step) bits.push(Math.round(t.ms_per_step) + " ms/step");
  if (t.vram_peak_mb) bits.push((t.vram_peak_mb / 1024).toFixed(1) + " GB VRAM");
  if (s.gpu_hours != null) bits.push(s.gpu_hours.toFixed(1) + " GPU-h in all");
  return bits.length ? bits.join(" · ") : null;
}

/** The n frames that score lowest for one camera kind (where to look first). */
export function worstFrames(rows: FrameRow[] | null | undefined, kind: Kind, n = 3): { frame: number; psnr: number }[] {
  return (rows ?? [])
    .map((r) => ({ frame: r.frame, psnr: r[kind] }))
    .filter((r): r is { frame: number; psnr: number } => typeof r.psnr === "number" && Number.isFinite(r.psnr))
    .sort((a, b) => a.psnr - b.psnr)
    .slice(0, n);
}

/** Where a frame sits in the side-by-side video (one video frame per scene frame, in order), mid-frame. */
export function frameTime(frame: number, rows: FrameRow[] | null | undefined, fps: number | null | undefined): number | null {
  const frames = (rows ?? []).map((r) => r.frame).sort((a, b) => a - b);
  const i = frames.indexOf(frame);
  if (i < 0 || !fps || fps <= 0) return null;
  return (i + 0.5) / fps;
}

export type VideoChoice = { key: "orbit" | "hero"; label: string; title: string; src: string; poster: string | null };

/** The side-by-side videos the runner holds, the held-out orbit first. */
export function videoChoices(files: Full4dInfo["files"] | null | undefined): VideoChoice[] {
  const out: VideoChoice[] = [];
  if (files?.orbit_video) out.push({ key: "orbit", label: "HELD-OUT ORBIT", title: "Circles the movers once over the clip; no training camera sat on this path.", src: files.orbit_video, poster: files.orbit_poster ?? null });
  if (files?.hero_video) out.push({ key: "hero", label: "RUN CAMERA", title: "The run's own camera at every frame (movers only, on the training background).", src: files.hero_video, poster: files.hero_poster ?? null });
  return out;
}
