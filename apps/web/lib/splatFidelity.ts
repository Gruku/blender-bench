// User intent: the pure half of the per-run "Increase fidelity" action (SplatFidelity): what the runner's plan says
// (GET /api/splat-upgrade/<run>), how a lever choice reads, and the job it queues, so the panel stays a thin view.

import { anchorResultLine, jobAnchors, type Anchor, type AnchorResult } from "./splatAnchors";

export type FidelityLevers = { views: number; steps: number; resolution: number; samples: number };
export const LEVER_KEYS = ["views", "steps", "resolution", "samples"] as const;
export type LeverKey = (typeof LEVER_KEYS)[number];

export type FidelityEstimate = {
  views_total: number;
  render_views: number;
  reuse_views: number;
  new_views: number;
  rerender_all: boolean;
  rerender_reason: string | null;
  /** probe: the error-driven share's scoring (low-res Cycles probes vs the splat), when it is on. */
  minutes: { render: number; train: number; lod: number; total: number; probe?: number };
  known: { render: boolean; train: boolean };
  disk_gb: number;
  /** Error-driven share (harness splat_upgrade.estimate): of the new views, `views` go where the finished splat is
   * weakest, scored on `probes` views. Absent from runners older than the error-driven planner. */
  error?: { frac: number; views: number; probes: number; gpu_minutes: number; minutes: number };
  /** Operator-marked weak views (harness splat_upgrade.anchor_estimate): of the new views, `views` go around the marked
   * ones (`per_anchor` each), planned before the error-driven and coverage shares. Absent from older runners. */
  anchors?: { anchors: number; views: number; per_anchor?: number[]; frac?: number };
  /** Minutes to render the finished set's views again at their own setting (when its renders are gone). */
  base_rerender_minutes?: number;
};

export type FidelityRenders = {
  kept: boolean;
  work_dir: boolean;
  reason: string | null;
  /** Retention tiers (harness splat.KeepPolicy): nothing expires up to soft_gb; above it sets unused for
   * soft_hours go; hard_gb is never exceeded. */
  soft_gb: number;
  hard_gb: number;
  soft_hours: number;
  used_gb: number | null;
  sets: number | null;
};

export type FidelityAttempt = {
  state?: string;
  stage?: string;
  failed_stage?: string;
  error?: string;
  reason?: string;
  views?: number;
  steps?: number;
  resolution?: number;
  samples?: number;
  updated_at?: string;
};

export type FidelityPlan = {
  run_id: string;
  eligible: boolean;
  reason?: string | null;
  base?: FidelityLevers & { quality?: string | null; splats?: number | null; n_rendered: number; upgraded: boolean; renders_kept: boolean };
  defaults?: FidelityLevers;
  target?: FidelityLevers;
  levers?: Record<LeverKey, number[]>;
  estimate?: FidelityEstimate;
  renders?: FidelityRenders;
  attempt?: FidelityAttempt | null;
  upgrade?: (FidelityAttempt & { from?: Partial<FidelityLevers>; anchors?: AnchorResult[] }) | null;
  /** The run's saved marked weak views (runs/<id>/splat/anchors.json), what Increase fidelity would send along. */
  anchors?: Anchor[];
  growth_steps?: number;
};

export const LEVER_LABEL: Record<LeverKey, string> = { views: "VIEWS", steps: "STEPS", resolution: "RESOLUTION", samples: "SAMPLES" };

/** 60000 -> "60k", 1536 -> "1536 px", 64 -> "64 spp", 600 -> "600". */
export function fmtLever(key: LeverKey, value: number): string {
  if (key === "steps") return value % 1000 === 0 ? `${value / 1000}k` : String(value);
  if (key === "resolution") return `${value} px`;
  if (key === "samples") return `${value} spp`;
  return String(value);
}

/** "≈ 35 min", "≈ 1 h 05 min", "< 1 min". */
export function fmtMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return "< 1 min";
  if (minutes < 1) return "< 1 min";
  const m = Math.round(minutes);
  if (m < 60) return `≈ ${m} min`;
  return `≈ ${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

export function planQuery(levers: Partial<FidelityLevers>): string {
  const q = new URLSearchParams();
  for (const key of LEVER_KEYS) if (levers[key] != null) q.set(key, String(levers[key]));
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** Does this lever's choice invalidate the finished renders (resolution, samples)? */
export function rerenders(key: LeverKey, value: number, base: FidelityLevers): boolean {
  return (key === "resolution" || key === "samples") && value !== base[key];
}

/** The levers that changed, as the queued splat-upgrade job's params; the marked weak views ride along when there are any
 * (a snapshot: what the operator saw in the dialog is what the planner gets). */
export function jobParams(target: FidelityLevers, anchors: readonly Anchor[] = []): Record<string, unknown> {
  const params: Record<string, unknown> = { views: target.views, steps: target.steps, resolution: target.resolution, samples: target.samples };
  if (anchors.length > 0) params.anchors = jobAnchors(anchors);
  return params;
}

export function jobBody(run: string, target: FidelityLevers, anchors: readonly Anchor[] = []) {
  return { type: "splat-upgrade", subject: { runs: [run] }, params: jobParams(target, anchors), origin: "increase-fidelity" };
}

/** What the last finished upgrade did for the marked views: one line each (before / after PSNR at the marked pose). */
export function anchorReportLines(plan: FidelityPlan): string[] {
  return (plan.upgrade?.anchors ?? []).map((r, i) => anchorResultLine(r, i));
}

/** One line on what the last attempt did, or null. */
export function attemptLine(plan: FidelityPlan): string | null {
  const a = plan.attempt;
  if (!a?.state) return null;
  const what = `${a.views ?? "?"} views · ${a.steps != null ? fmtLever("steps", a.steps) : "?"} steps · ${a.resolution ?? "?"} px · ${a.samples ?? "?"} spp`;
  if (a.state === "failed") return `Last upgrade (${what}) FAILED${a.failed_stage ? ` at ${a.failed_stage}` : ""}: ${a.error ?? "no detail"}. The finished splat was not touched.`;
  if (a.state === "rejected") return `Last upgrade (${what}) was REJECTED: ${a.reason ?? "worse than the finished splat"}.`;
  if (a.state === "running" || a.state === "promoting") return `An upgrade (${what}) is ${a.state}${a.stage && a.state === "running" ? ` (${a.stage})` : ""} since ${a.updated_at ?? "?"}.`;
  return null;
}

/** "Renders 222 new views, reuses 444" or the re-render warning; then the stage minutes. */
export function estimateLines(est: FidelityEstimate): { renders: string; time: string; error: string | null; anchors: string | null } {
  const renders = est.rerender_all || est.reuse_views === 0
    ? `Renders all ${est.render_views} views`
    : `Renders ${est.render_views} new views, reuses ${est.reuse_views} finished renders`;
  const unknown = !est.known.render || !est.known.train ? " (no timing recorded for part of it)" : "";
  const probe = est.minutes.probe ? ` · scoring ${fmtMinutes(est.minutes.probe)}` : "";
  const time = `${probe ? probe.slice(3) + " · " : ""}render ${fmtMinutes(est.minutes.render)} · train ${fmtMinutes(est.minutes.train)} · LOD ${fmtMinutes(est.minutes.lod)} · total ${fmtMinutes(est.minutes.total)}${unknown}`;
  const e = est.error;
  const error = e && e.views > 0
    ? `${e.views} of the ${est.new_views} new views go where the finished splat looks worst${e.probes > 0 ? ` (scored on ${e.probes} quick test renders first)` : " (judged from the splat itself, no test renders)"}; the rest fill coverage gaps.`
    : null;
  const a = est.anchors;
  const anchors = a && a.anchors > 0
    ? `${a.views} of the ${est.new_views} new views go around your ${a.anchors} marked weak view${a.anchors === 1 ? "" : "s"} (${a.per_anchor?.length ? a.per_anchor.join(" + ") + " cameras" : "a cluster each"}), taken before the other shares.`
    : null;
  return { renders, time, error, anchors };
}

/** Whether the finished renders are still kept, and what their absence costs an upgrade. */
export function rendersLine(plan: FidelityPlan): { kept: boolean; text: string } | null {
  const r = plan.renders;
  const base = plan.base;
  if (!r || !base) return null;
  const budget = r.used_gb != null
    ? ` (this runner keeps ${r.used_gb.toFixed(1)} GB of renders; up to ${r.soft_gb} GB nothing expires, above it sets unused for ${r.soft_hours} h go, never over ${r.hard_gb} GB)`
    : "";
  if (r.kept) return { kept: true, text: `Renders kept${budget}: an upgrade renders only the new views.` };
  const why = r.reason && /limit|disk/.test(r.reason) ? `Renders were dropped for disk space (${r.reason})` : `Renders not kept${r.reason ? ` (${r.reason})` : ""}`;
  const mins = plan.estimate?.base_rerender_minutes;
  return {
    kept: false,
    text: `${why}: an upgrade re-renders the ${base.views} base views (${base.n_rendered} renders with the held-out ones)${mins != null ? `, ${fmtMinutes(mins)}` : ""}.`,
  };
}
