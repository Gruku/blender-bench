// User intent: dev-only splat inspector data. Turns a run's splat/views.json (training cameras) and
// splat_bench/<variant>/bench.json into the small, typed shape the /dev/splats/<run> page draws, so the page has no JSON-guessing.
import fs from "node:fs";
import path from "node:path";

export type Vec3 = [number, number, number];

export interface InspectCamera {
  name: string;
  component: string;
  /** Position in glTF/three space (Y-up). */
  pos: Vec3;
  /** Unit forward direction in glTF/three space. */
  fwd: Vec3;
  hfov_deg: number;
  pitch_deg: number | null;
}
export interface ComponentStat {
  component: string;
  count: number;
  pitch_min: number | null;
  pitch_mean: number | null;
  pitch_max: number | null;
}
export interface PlanStats {
  importance_covered: number | null;
  lookup_frac: number | null;
  context_frac: number | null;
  outside_reach_frac: number | null;
}
export interface BenchComponent {
  component: string;
  n: number | null;
  psnr: number | null;
  psnr_masked: number | null;
  ssim: number | null;
  psnr_min: number | null;
}
export interface BenchVariant {
  variant: string;
  planner: string | null;
  n_train: number | null;
  n_probe: number | null;
  v_weighted_psnr: number | null;
  worst_decile_psnr: number | null;
  gap_db: number | null;
  floater_mass_frac: number | null;
  /** "unpruned" when the variant pruned: the scores are of the model that was NOT pruned. */
  scores_model: string | null;
  /** This variant's own plan (splat_bench/<variant>/views.json), empty when the file is missing. */
  cameras: InspectCamera[];
  camera_components: ComponentStat[];
  frame: { center: Vec3 | null; radius: number | null } | null;
  pruned: { count: number | null; mass_frac: number | null } | null;
  components: BenchComponent[];
  has_contact: boolean;
  /** Cycles samples of the training views, splat count and GPU minutes per stage (bench.json). */
  samples: number | null;
  splats: number | null;
  gpu_minutes: { render: number | null; train: number | null };
  /** splat_bench/<variant>/lod/lod-meta.json exists: the variant can be viewed as a real splat. */
  has_lod?: boolean;
}
export interface InspectorData {
  run: string;
  views_found: boolean;
  total: number;
  components: ComponentStat[];
  /** Fraction of cameras (context excluded) with a pitch above LOOK_UP_DEG. */
  lookup_frac: number | null;
  cameras: InspectCamera[];
  frame: { center: Vec3 | null; radius: number | null };
  plan: PlanStats | null;
  bench: BenchVariant[];
  suites: SuiteReport[];
}

/** A camera looking more than this far above the horizon counts as a look-up view. */
export const LOOK_UP_DEG = 5; // same rule as the planner: a view looks up above +5 deg

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const isVec3 = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));
/** Blender Z-up to glTF Y-up (the same mapping heroCameraDerive uses). */
const toY = (v: Vec3): Vec3 => [v[0], v[2], -v[1]];

export function shapeCameras(views: unknown): InspectCamera[] {
  const list = (views as { views?: unknown } | null)?.views;
  if (!Array.isArray(list)) return [];
  const out: InspectCamera[] = [];
  for (const raw of list) {
    const v = raw as Record<string, unknown> | null;
    const m = v?.matrix_world;
    if (!v || !Array.isArray(m) || m.length < 3 || !m.slice(0, 3).every((r) => Array.isArray(r) && r.length >= 4)) continue;
    const row = m as number[][];
    const pos: Vec3 = [row[0][3], row[1][3], row[2][3]];
    // Camera looks down its local -Z: forward is the negated third column of the rotation.
    const fwd: Vec3 = [-row[0][2], -row[1][2], -row[2][2]];
    if (![...pos, ...fwd].every((n) => typeof n === "number" && Number.isFinite(n))) continue;
    const len = Math.hypot(...fwd) || 1;
    const component = typeof v.component === "string" ? v.component : typeof v.kind === "string" ? v.kind : "unknown";
    out.push({
      name: typeof v.name === "string" ? v.name : String(out.length),
      component,
      pos: toY(pos),
      fwd: toY([fwd[0] / len, fwd[1] / len, fwd[2] / len]),
      hfov_deg: num(v.hfov_deg) ?? 60,
      pitch_deg: num(v.pitch_deg) ?? (Math.asin(Math.max(-1, Math.min(1, fwd[2] / len))) * 180) / Math.PI,
    });
  }
  return out;
}

export function componentStats(cams: InspectCamera[]): ComponentStat[] {
  const by = new Map<string, number[]>();
  for (const c of cams) {
    const a = by.get(c.component) ?? [];
    if (c.pitch_deg != null) a.push(c.pitch_deg);
    by.set(c.component, a);
  }
  const counts = new Map<string, number>();
  for (const c of cams) counts.set(c.component, (counts.get(c.component) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([component, count]) => {
      const p = by.get(component) ?? [];
      return {
        component,
        count,
        pitch_min: p.length ? Math.min(...p) : null,
        pitch_mean: p.length ? p.reduce((s, x) => s + x, 0) / p.length : null,
        pitch_max: p.length ? Math.max(...p) : null,
      };
    });
}

export function lookupFraction(cams: InspectCamera[]): number | null {
  const real = cams.filter((c) => c.component !== "context" && c.pitch_deg != null);
  if (!real.length) return null;
  return real.filter((c) => (c.pitch_deg as number) > LOOK_UP_DEG).length / real.length;
}

export function shapePlan(views: unknown): PlanStats | null {
  const p = (views as { plan?: unknown } | null)?.plan as Record<string, unknown> | undefined;
  if (!p || typeof p !== "object") return null;
  return {
    importance_covered: num(p.importance_covered),
    lookup_frac: num(p.lookup_frac),
    context_frac: num(p.context_frac),
    outside_reach_frac: num(p.outside_reach_frac ?? p.outside_frac),
  };
}

/** One suite row per variant, from runs/_reports/splat_bench_<suite>.json (splat_suite.aggregate). */
export interface SuiteVariantRow {
  variant: string;
  runs_done: number | null;
  runs_total: number | null;
  scores_model: string | null;
  v_weighted_psnr: number | null;
  v_weighted_ssim: number | null;
  worst_decile_psnr: number | null;
  floater_mass: number | null;
  outside_reach_frac: number | null;
  hero_anchored_frac: number | null;
  delta_psnr: number | null;
  /** Set when the quality delta vs baseline is not measured (a pruned variant's scores are of the unpruned model). */
  quality_delta: string | null;
  gpu_minutes: number | null;
}
export interface SuiteReport {
  suite: string;
  generated_at: string | null;
  n_runs: number;
  variants: SuiteVariantRow[];
}

export function shapeSuite(raw: unknown): SuiteReport | null {
  const r = raw as Record<string, any> | null;
  if (!r || typeof r !== "object" || typeof r.variants !== "object" || r.variants === null) return null;
  const variants: SuiteVariantRow[] = Object.entries(r.variants as Record<string, any>).map(([variant, d]) => {
    const mean = (d?.mean ?? {}) as Record<string, unknown>;
    const gpu = (d?.gpu_minutes_total ?? {}) as Record<string, unknown>;
    const mins = Object.values(gpu).filter((x): x is number => typeof x === "number");
    return {
      variant,
      runs_done: num(d?.runs_done),
      runs_total: num(d?.runs_total),
      scores_model: typeof d?.scores_model === "string" ? d.scores_model : null,
      v_weighted_psnr: num(mean.v_weighted_psnr),
      v_weighted_ssim: num(mean.v_weighted_ssim),
      worst_decile_psnr: num(mean.worst_decile_psnr),
      floater_mass: num(mean.floater_mass),
      outside_reach_frac: num(mean.outside_reach_frac),
      hero_anchored_frac: num(mean.hero_anchored_frac),
      delta_psnr: num(d?.vs_baseline?.delta_mean?.v_weighted_psnr),
      quality_delta: typeof d?.vs_baseline?.quality_delta === "string" ? d.vs_baseline.quality_delta : null,
      gpu_minutes: mins.length ? mins.reduce((s, x) => s + x, 0) : null,
    };
  });
  return {
    suite: typeof r.suite === "string" ? r.suite : "custom",
    generated_at: typeof r.generated_at === "string" ? r.generated_at : null,
    n_runs: Array.isArray(r.runs) ? r.runs.length : 0,
    variants,
  };
}

export function loadSuiteReports(runsDir: string): SuiteReport[] {
  const dir = path.join(runsDir, "_reports");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: SuiteReport[] = [];
  for (const n of names.sort()) {
    if (!/^splat_bench_[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(n)) continue;
    const s = shapeSuite(readJson(path.join(dir, n)));
    if (s) out.push(s);
  }
  return out;
}

function shapeFrame(views: unknown): { center: Vec3 | null; radius: number | null } {
  const v = views as Record<string, unknown>;
  return { center: isVec3(v.center) ? toY(v.center) : null, radius: num(v.radius) };
}

export function shapeBench(variant: string, raw: unknown, hasContact: boolean, views: unknown = null): BenchVariant | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, any>;
  const scores = (b.scores ?? {}) as Record<string, any>;
  const per = (scores.per_component ?? {}) as Record<string, Record<string, unknown>>;
  const components: BenchComponent[] = Object.entries(per).map(([component, s]) => ({
    component,
    n: num(s?.n),
    psnr: num(s?.psnr),
    psnr_masked: num(s?.psnr_masked),
    ssim: num(s?.ssim),
    psnr_min: num(s?.psnr_min),
  }));
  return {
    variant: typeof b.variant === "string" ? b.variant : variant,
    planner: typeof b.planner === "string" ? b.planner : null,
    n_train: num(b.n_train),
    n_probe: num(b.n_probe),
    v_weighted_psnr: num(scores.v_weighted_psnr),
    worst_decile_psnr: num(scores.worst_decile_psnr),
    gap_db: num(scores.heldout_legacy?.gap_db),
    floater_mass_frac: num(b.floaters?.mass_frac),
    scores_model: typeof b.prune?.scores_model === "string" ? b.prune.scores_model : null,
    cameras: shapeCameras(views),
    camera_components: componentStats(shapeCameras(views)),
    frame: views && typeof views === "object" ? shapeFrame(views) : null,
    pruned: b.prune && typeof b.prune === "object" ? { count: num(b.prune.pruned), mass_frac: num(b.prune.pruned_mass_frac) } : null,
    components,
    has_contact: hasContact,
    samples: num(b.knobs?.samples),
    splats: num(b.splats),
    gpu_minutes: { render: num(b.gpu_minutes?.render), train: num(b.gpu_minutes?.train) },
  };
}

/** Run ids and variant names are path segments: no separators, no dots-only names. */
export const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function loadInspectorData(runsDir: string, run: string): InspectorData | null {
  if (!SAFE_SEGMENT.test(run) || run.includes("..")) return null;
  const runDir = path.join(runsDir, run);
  if (!fs.existsSync(runDir)) return null;
  const views = readJson(path.join(runDir, "splat", "views.json"));
  const cameras = shapeCameras(views);
  const v = (views ?? {}) as Record<string, unknown>;
  const bench: BenchVariant[] = [];
  const benchDir = path.join(runDir, "splat_bench");
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(benchDir, { withFileTypes: true });
  } catch {
    /* no bench */
  }
  for (const e of entries) {
    if (!e.isDirectory() || !SAFE_SEGMENT.test(e.name)) continue;
    const shaped = shapeBench(e.name, readJson(path.join(benchDir, e.name, "bench.json")), fs.existsSync(path.join(benchDir, e.name, "contact.png")),
      readJson(path.join(benchDir, e.name, "views.json")));
    if (shaped) bench.push({ ...shaped, has_lod: fs.existsSync(path.join(benchDir, e.name, "lod", "lod-meta.json")) });
  }
  bench.sort((a, b) => a.variant.localeCompare(b.variant));
  return {
    run,
    views_found: cameras.length > 0,
    total: cameras.length,
    components: componentStats(cameras),
    lookup_frac: lookupFraction(cameras),
    cameras,
    frame: shapeFrame(v),
    plan: shapePlan(views),
    bench,
    suites: loadSuiteReports(runsDir),
  };
}

export function contactPath(runsDir: string, run: string, variant: string): string | null {
  if (!SAFE_SEGMENT.test(run) || !SAFE_SEGMENT.test(variant) || run.includes("..") || variant.includes("..")) return null;
  const f = path.join(runsDir, run, "splat_bench", variant, "contact.png");
  return fs.existsSync(f) ? f : null;
}
