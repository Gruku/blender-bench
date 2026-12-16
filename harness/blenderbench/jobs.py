"""User intent: ONE registry of the heavy post-steps (rerender, bakes, orbit video, ...) so the same
function runs as `bench <cmd>` or as a queued runner job, on any runner. The console's job_types.py
derives from this; new job types are added here only.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, replace as dataclass_replace
from pathlib import Path
from contextvars import ContextVar
from typing import Any, Callable

from . import splat_anchors
from .config import load_config

DEFAULT_CONFIG = Path(__file__).resolve().parents[1] / "config.toml"
_config_path_var: ContextVar[Path | None] = ContextVar("bench_job_config", default=None)


def _config():
    """Config for the running job: the caller's config_path, else the console's
    BENCH_REPO_ROOT checkout (so a runner and the CLI agree), else the package default."""
    path = _config_path_var.get()
    if path is None:
        root = os.environ.get("BENCH_REPO_ROOT")
        path = Path(root) / "harness" / "config.toml" if root else DEFAULT_CONFIG
    return load_config(path)


@dataclass(frozen=True)
class ParamSpec:
    type: type  # bool | int | float | str
    default: Any = None  # None = optional, unset by default
    choices: tuple | None = None
    min: float | None = None
    max: float | None = None
    check: Callable[[Any], Any] | None = None  # validates / normalises the value; raises ValueError (lists, objects)


Progress = Callable[[str], None]


def _noop(_msg: str) -> None:
    pass


@dataclass(frozen=True)
class JobSpec:
    name: str
    job_class: str  # post | maintenance
    lane: str  # blender | cpu
    requires: tuple[str, ...]  # tool names only, checked by capabilities.missing_for (rw-006)
    params: dict[str, ParamSpec]
    run: Callable[[Path, dict, Progress], dict]  # (run_dir, params, progress) -> result; raises on failure
    description: str = ""
    only_ok_runs: bool = False  # subject {"runs": "all"} picks status-ok runs only


def _type_ok(value: Any, want: type) -> bool:
    if want is bool:
        return type(value) is bool
    if type(value) is bool:
        return False
    if want is float:
        return isinstance(value, (int, float))
    return isinstance(value, want)


def normalize_params(spec: JobSpec, params: dict) -> dict:
    """Validate against the declared params and fill defaults; ValueError on bad input."""
    unknown = sorted(set(params) - set(spec.params))
    if unknown:
        raise ValueError(f"unknown params for {spec.name}: {', '.join(unknown)} "
                         f"(allowed: {', '.join(spec.params) or 'none'})")
    out = {}
    for name, ps in spec.params.items():
        value = params.get(name, ps.default)
        if value is None and ps.default is None:
            out[name] = None
            continue
        if not _type_ok(value, ps.type):
            raise ValueError(f"param '{name}' for {spec.name} must be {ps.type.__name__}")
        if ps.type is float:
            value = float(value)
        if ps.check is not None:
            try:
                value = ps.check(value)
            except ValueError as exc:
                raise ValueError(f"param '{name}' for {spec.name}: {exc}") from exc
        if (ps.min is not None and value < ps.min) or (ps.max is not None and value > ps.max):
            raise ValueError(f"param '{name}' for {spec.name} must be between {ps.min:g} and {ps.max:g}")
        if ps.choices and value not in ps.choices:
            raise ValueError(f"param '{name}' for {spec.name} must be one of: "
                             + ", ".join(map(str, ps.choices)))
        out[name] = value
    return out


# --- shared helpers ---------------------------------------------------------

def load_run_metrics(run_path: Path) -> tuple[dict | None, str | None]:
    """Read a run's metrics.json. Returns (metrics, error); metrics is None with a clear error."""
    path = run_path / "metrics.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None, "metrics.json missing"
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        return None, f"metrics.json unreadable: {exc}"
    if not isinstance(data, dict):
        return None, "metrics.json is not a JSON object"
    return data, None


def resolve_final_frame(config, metrics: dict | None) -> tuple[int | None, str | None]:
    """(final_frame, warning). Animation tasks render at their end state; an unresolvable task
    warns and falls back to the saved frame rather than failing."""
    from .task_variants import resolve_task
    if not metrics:
        return None, "metrics.json unreadable; rendering at the saved frame"
    task_id = metrics.get("task")
    if not task_id:
        return None, "run has no task id; rendering at the saved frame"
    try:
        task = resolve_task(config.tasks_root, str(task_id))
    except Exception as exc:
        return None, f"task {task_id!r} not resolvable ({exc}); rendering at the saved frame"
    return (task.anim_frames if task.has_animation else None), None


def patch_orbit_metrics(run_path: Path, metrics: dict, result) -> str | None:
    """Set metrics['capture']['orbit'] (tmp + os.replace) so web/console, which gate on
    capture.orbit.video, find it. Returns an error string on failure, else None."""
    capture = metrics.get("capture")
    if not isinstance(capture, dict):
        capture = {}
        metrics["capture"] = capture
    capture["orbit"] = result.to_metrics()
    tmp = run_path / "metrics.json.orbit-tmp"
    try:
        tmp.write_text(json.dumps(metrics, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, run_path / "metrics.json")
    except OSError as exc:
        tmp.unlink(missing_ok=True)
        return f"could not update metrics.json: {exc}"
    return None


def _record_capture(run_dir: Path, key: str, payload: dict) -> None:
    from .protocol import patch_capture_metrics
    patch_capture_metrics(run_dir, key, payload)


def owns_metrics(run_dir: Path) -> bool:
    """False when run sync pulled this run from a runner (runs/.sync/<id>.json exists): its
    metrics.json belongs to that runner, and a local edit would make the next sync a conflict.
    Jobs then leave metrics.json alone; their own report file (material-preview.json,
    glb_optimize.json, orbit-video.json) carries the result."""
    return not (run_dir.parent / ".sync" / f"{run_dir.name}.json").is_file()


# --- job functions ----------------------------------------------------------

def rerender(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from .rerender import rerender_run
    had_orbit = (run_dir / "renders" / "orbit.webm").is_file()
    progress(f"rerendering {run_dir.name}")
    result = rerender_run(run_dir, _config(), timeout_s=params["timeout"])  # invalidates companions
    if not result.ok:
        raise RuntimeError(result.error or "rerender failed")
    return {"run_id": result.run_id, "orbit_dropped": had_orbit}


def glb_skip_reason(run_dir: Path, config) -> str | None:
    """Why the GLB jobs (optimize-glb, and the legacy by-hand material-preview bake) skip this run: its task asks for no
    GLB (outputs.outputs_for), so it is judged on its splat. None = the run is a GLB task or unknown."""
    from .outputs import outputs_for_run
    outputs = outputs_for_run(run_dir, config.tasks_root)
    if outputs is not None and not outputs.glb:
        return "task asks for no GLB (judged on its splat)"
    return None


def material_preview(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from .material_preview import generate_material_preview
    config = _config()
    record = bool(params.get("record_metrics")) and owns_metrics(run_dir)
    reason = glb_skip_reason(run_dir, config)
    if reason:
        if record:
            _record_capture(run_dir, "material_preview", {"status": "skipped", "reason": reason})
        return {"status": "skipped", "reason": reason}
    progress(f"baking material preview: {run_dir.name}")
    try:
        result = generate_material_preview(
            run_dir, config.blender_exe, resolution=params["resolution"],
            timeout_s=params["timeout"])  # invalidates companions
    except Exception as exc:
        if record:
            _record_capture(run_dir, "material_preview",
                            {"status": "failed", "error": f"{type(exc).__name__}: {exc}"})
        raise
    if record:
        # The capture.material_preview record of a bake run with record_metrics (legacy; no
        # eval chains one any more).
        payload = {"status": result.status}
        if result.output is not None:
            payload["glb"] = result.output.name
        if result.report is not None:
            payload["report"] = result.report.name
        if result.error:
            payload["error"] = result.error
        _record_capture(run_dir, "material_preview", payload)
    if not result.ok:
        raise RuntimeError(result.error or "material-preview failed")
    return {"status": result.status,
            "output": str(result.output) if result.output else None,
            "report": str(result.report) if result.report else None,
            **({"metrics": "not recorded: run synced from a runner"}
               if params.get("record_metrics") and not record else {})}


def orbit_video(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from .orbit_video import render_orbit_video
    config = _config()
    metrics, metrics_error = load_run_metrics(run_dir)
    overrides = {f"orbit_{k}": params[k]
                 for k in ("frames", "fps", "resolution", "samples", "margin")
                 if params.get(k) is not None}
    settings = dataclass_replace(config.capture, **overrides)
    mode = params["neutral_lighting"]
    neutral = (mode == "on") if mode != "auto" else (metrics or {}).get("mode") == "3d"
    final_frame, warning = resolve_final_frame(config, metrics)
    if warning:
        progress(f"warning: {warning}")
    progress(f"rendering orbit video: {run_dir.name}")
    owned = owns_metrics(run_dir)
    record_failure = bool(params.get("record_metrics")) and owned
    try:
        result = render_orbit_video(run_dir, config.blender_exe, settings,
                                    neutral_lighting=neutral, final_frame=final_frame,
                                    timeout_s=params["timeout"])
    except Exception as exc:
        if record_failure:
            _record_orbit_failure(run_dir, metrics,
                                  {"status": "failed", "error": f"{type(exc).__name__}: {exc}"})
        raise
    out = {"status": result.status, "warning": warning}
    if result.status == "disabled":
        return out
    if result.status not in ("ok", "not_needed"):
        if record_failure:  # as the inline step records it (protocol._orbit_metrics)
            _record_orbit_failure(run_dir, metrics, result.to_metrics())
        raise RuntimeError(result.error or "orbit-video failed")
    if metrics is None:
        raise RuntimeError(f"orbit rendered but {metrics_error}; metrics.json not updated")
    if params.get("record_metrics") and not owned:
        out["metrics"] = "not recorded: run synced from a runner"
        return out
    patch_error = patch_orbit_metrics(run_dir, metrics, result)
    if patch_error is not None:
        raise RuntimeError(patch_error)
    out.update(video=str(result.video) if getattr(result, "video", None) else None,
               frames=getattr(result, "frames_rendered", None),
               camera=getattr(result, "camera", None),
               report=str(result.report) if getattr(result, "report", None) else None)
    return out


def camera_sidecar(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from .camera_sidecar_backfill import backfill_run
    progress(f"camera sidecar: {run_dir.name}")
    result = backfill_run(run_dir, _config().blender_exe, force=params["force"])
    if result.status == "failed":
        raise RuntimeError(result.detail or "camera-sidecar failed")
    return {"status": result.status, "source": result.source, "detail": result.detail}


def _record_orbit_failure(run_dir: Path, metrics: dict | None, payload: dict) -> None:
    """Record a failed orbit, unless an earlier good orbit is on record and still on disk
    (a failed re-render leaves that video in place, so it stays the truth)."""
    previous = ((metrics or {}).get("capture") or {}).get("orbit") or {}
    video = previous.get("video")
    if previous.get("status") == "ok" and video and (run_dir / video).is_file():
        return
    _record_capture(run_dir, "orbit", payload)


def strip_transcript(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from .artifacts import strip_transcript as _strip
    progress(f"stripping transcript: {run_dir.name}")
    try:
        before, after = _strip(run_dir)
    except (OSError, ValueError) as exc:
        raise RuntimeError(f"{type(exc).__name__}: {exc}") from exc
    return {"bytes_before": before, "bytes_after": after}


def optimize_glb(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from . import glb_optimize, protocol
    reason = glb_skip_reason(run_dir, _config())
    if reason:
        return {"status": "no-glb", "reason": reason}  # counted as "without GLBs" by bench optimize-glb
    progress(f"optimizing GLBs: {run_dir.name}")
    if params["record_metrics"] and owns_metrics(run_dir):
        # Queued runner job: record the outcome on the run's home machine, same record the
        # post-eval hook writes, so metrics.json capture.glb_optimize agrees.
        payload = protocol._glb_optimize_metrics(
            run_dir, lambda r: glb_optimize.optimize_run_safe(r, force=params["force"]))
        protocol._patch_glb_optimize_metrics(run_dir, payload)
    else:
        # CLI / dev-PC path, or a run synced from a runner: never touch metrics.json (run
        # sync would see a local edit and block runner-side updates). glb_optimize.json,
        # a derived file sync ignores, holds the result.
        result = glb_optimize.optimize_run_safe(run_dir, force=params["force"])
        payload = {"status": result.status}
        if result.outputs:
            payload["outputs"] = result.outputs
        if result.error:
            payload["error"] = result.error
    if payload["status"] == "failed":
        raise RuntimeError(payload.get("error") or "optimize-glb failed")
    return payload


def _sweeping_kept_renders(run_dir: Path, config, progress: Progress, fn):
    """Run a splat-family job between two kept-render sweeps (the retention tiers' 72 h rule needs time to pass, so
    every such job sweeps at its start and end; the console also sweeps hourly). The job's own run is never swept."""
    from .splat import sweep_work_root

    def sweep(when):
        try:
            gone = sweep_work_root(config, protect_runs={run_dir.name})
            if gone:
                progress(f"kept renders swept at job {when}: {', '.join(gone)}")
        except Exception as exc:  # noqa: BLE001 - housekeeping never fails the job
            progress(f"warning: kept-render sweep at job {when} failed: {exc}")

    sweep("start")
    try:
        return fn()
    finally:
        sweep("end")


def splat(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from .splat import run_splat
    config = _config()
    return _sweeping_kept_renders(run_dir, config, progress, lambda: run_splat(run_dir, params, config, progress))


def splat_upgrade(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from .splat_upgrade import run_splat_upgrade
    config = _config()
    return _sweeping_kept_renders(run_dir, config, progress,
                                  lambda: run_splat_upgrade(run_dir, params, config, progress))


def splat_bench(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from .splat_bench import run_splat_bench
    config = _config()
    return _sweeping_kept_renders(run_dir, config, progress, lambda: run_splat_bench(run_dir, params, config, progress))


def splat_4d_probe(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from .splat4d_probe import run_splat_4d_probe
    config = _config()
    return _sweeping_kept_renders(run_dir, config, progress,
                                  lambda: run_splat_4d_probe(run_dir, params, config, progress))


def splat_4d(run_dir: Path, params: dict, progress: Progress = _noop) -> dict:
    from .splat4d import run_splat_4d
    config = _config()
    return _sweeping_kept_renders(run_dir, config, progress, lambda: run_splat_4d(run_dir, params, config, progress))


JOBS: dict[str, JobSpec] = {s.name: s for s in [
    JobSpec("rerender", "post", "blender", ("blender",),
            {"timeout": ParamSpec(float, 3600.0, min=10, max=14400)}, rerender,
            "re-capture a saved scene.blend (renders, GLB) without model calls"),
    JobSpec("material-preview", "post", "blender", ("blender",),
            {"resolution": ParamSpec(int, 1024), "timeout": ParamSpec(float, 3600.0, min=10, max=14400),
             "record_metrics": ParamSpec(bool, False)},
            material_preview, "LEGACY (by hand only, never chained): bake unsupported materials into scene.preview.glb"),
    JobSpec("orbit-video", "post", "blender", ("blender",),
            {"frames": ParamSpec(int), "fps": ParamSpec(int), "resolution": ParamSpec(int),
             "samples": ParamSpec(int), "margin": ParamSpec(float),
             "timeout": ParamSpec(float, min=10, max=14400),
             "neutral_lighting": ParamSpec(str, "auto", ("auto", "on", "off")),
             "record_metrics": ParamSpec(bool, False)},
            orbit_video, "render renders/orbit.webm"),
    JobSpec("camera-sidecar", "maintenance", "blender", ("blender",),
            {"force": ParamSpec(bool, False)}, camera_sidecar,
            "backfill renders/camera.json (exact hero camera)"),
    JobSpec("strip-transcript", "maintenance", "cpu", (),
            {}, strip_transcript, "pull inline transcript images into sidecars"),
    JobSpec("optimize-glb", "post", "cpu", ("node", "glb-optimize"),
            {"force": ParamSpec(bool, False), "record_metrics": ParamSpec(bool, False)},
            optimize_glb,
            "build web-optimized scene.web.glb / proxy companions"),
    # Maintenance on the blender lane: idle-only, one GPU job at a time, and preempted (killed,
    # requeued) by a queued eval; the stages make the requeue resume where it stopped.
    JobSpec("splat", "maintenance", "blender", ("blender", "brush", "node", "splat-transform"),
            # Unset (None) = the default in config.toml [splat] (SplatSettings), read when the job runs.
            {"steps": ParamSpec(int, None, min=1000, max=60000),
             "views": ParamSpec(int, None, min=20, max=1000),
             "resolution": ParamSpec(int, None, min=256, max=2048),
             "hero_budget": ParamSpec(float, None, min=0.0, max=0.9),
             "force": ParamSpec(bool, False),
             "planner": ParamSpec(str, None, ("coverage", "importance")),
             "samples": ParamSpec(int, None, min=1, max=4096),
             "growth_grad_threshold": ParamSpec(float, None, min=0.0),
             "growth_select_fraction": ParamSpec(float, None, min=0.0, max=1.0),
             "growth_stop_iter": ParamSpec(int, None, min=0)},
            splat, "Gaussian-splat preview: sky-free views, Brush, streamed SOG LOD (runs/<id>/splat/)",
            only_ok_runs=True),
    # The in-place upgrade of a finished splat (ruling 2026-11-29): adds views and continues training; the finished
    # splat keeps serving until the upgrade is promoted. Unset = config.toml [splat] upgrade_views / upgrade_steps.
    JobSpec("splat-upgrade", "maintenance", "blender", ("blender", "brush", "node", "splat-transform"),
            {"views": ParamSpec(int, None, min=21, max=1000),
             "steps": ParamSpec(int, None, min=2000, max=200_000),
             # Raising either re-renders every view at the new setting (the finished renders no longer match).
             "resolution": ParamSpec(int, None, min=256, max=2048),
             "samples": ParamSpec(int, None, min=1, max=4096),
             "growth_steps": ParamSpec(int, None, min=0, max=100_000),
             # share of the added views picked where the finished splat is weakest (0 = coverage only)
             "error_frac": ParamSpec(float, None, min=0, max=1),
             "error_probes": ParamSpec(int, None, min=0, max=256),
             "error_probe_minutes": ParamSpec(float, None, min=0, max=60),
             # operator-marked weak views (splat_anchors; Blender world) the planner covers as focus regions, and
             # their share of the added views / most views per anchor (None = config.toml [splat] upgrade_anchor_*)
             "anchors": ParamSpec(list, None, check=splat_anchors.sanitize_list),
             "anchor_frac": ParamSpec(float, None, min=0, max=1),
             "anchor_views": ParamSpec(int, None, min=1, max=400),
             "force": ParamSpec(bool, False)},
            splat_upgrade, "increase a finished splat's fidelity in place: more views (only the new ones render), "
            "training continued from its model, optionally a higher resolution / more samples (all views re-render)",
            only_ok_runs=True),
    # Phase-1 measurement of the splat camera planners (scene-loading-012): one planner variant per job,
    # scored on probe views drawn from the viewer distribution; never touches runs/<id>/splat/.
    JobSpec("splat-bench", "maintenance", "blender", ("blender", "brush", "node", "splat-transform"),
            {"variant": ParamSpec(str, None),
             "planner": ParamSpec(str, "coverage", ("coverage", "importance")),
             "planner_opts": ParamSpec(str, ""),
             "views": ParamSpec(int, 200, min=20, max=1000),
             "steps": ParamSpec(int, 15000, min=1000, max=60000),
             "resolution": ParamSpec(int, 1024, min=256, max=2048),
             "probes": ParamSpec(int, 50, min=5, max=200),
             "probe_res": ParamSpec(int, 512, min=128, max=2048),
             "probe_samples": ParamSpec(int, 32, min=1, max=1024),
             "probe_seed": ParamSpec(int, 4242),
             "force": ParamSpec(bool, False),
             # variant knobs (scene-loading-016); unset = today's pipeline
             "samples": ParamSpec(int, None, min=1, max=4096),
             "denoise": ParamSpec(bool, None),
             "hires_frac": ParamSpec(float, None, min=0.0, max=1.0),
             "hires_res": ParamSpec(int, None, min=512, max=4096),
             "volumes": ParamSpec(bool, None),
             "lpips_weight": ParamSpec(float, None, min=0.0, max=10.0),
             "max_splats": ParamSpec(int, None, min=10000, max=10_000_000),
             "growth_grad_threshold": ParamSpec(float, None, min=0.0, max=1.0),
             "growth_select_fraction": ParamSpec(float, None, min=0.0, max=1.0),
             "growth_stop_iter": ParamSpec(int, None, min=0, max=200_000),
             "refine_every": ParamSpec(str, None),
             "w_hero_nb": ParamSpec(float, None, min=0.0, max=1.0),
             "w_idle": ParamSpec(float, None, min=0.0, max=1.0),
             "hero_cap": ParamSpec(float, None, min=0.05, max=1.0),
             "prune": ParamSpec(bool, None),
             "prune_min_opacity": ParamSpec(float, None, min=0.0, max=1.0)},
            splat_bench, "benchmark one splat camera planner on V-drawn probe views (runs/<id>/splat_bench/<variant>/)",
            only_ok_runs=True),
    # S0 of the 4D-splat plan (docs/design/2026-11-30-splat-4d-video.md): does openftgs train on this runner's GPU? The
    # "ftgs" tool is opt-in and installs itself on the first run (several GB), so it is not a hard requirement here:
    # capabilities treats a missing on-demand tool as installable. Writes runs/<id>/splat4d/probe/ only.
    JobSpec("splat-4d-probe", "maintenance", "blender", ("blender", "ftgs"),
            {"frames": ParamSpec(str, "mid:12"),
             "cams": ParamSpec(int, 16, min=4, max=64),
             "heldout": ParamSpec(int, 1, min=0, max=4),
             "res": ParamSpec(int, 512, min=64, max=2048),
             "samples": ParamSpec(int, 16, min=1, max=256),
             "iterations": ParamSpec(int, 2000, min=100, max=30000),
             "per_frame": ParamSpec(int, 2000, min=100, max=20000),
             "bg": ParamSpec(str, "0,0.6,0"),
             "psnr_margin_db": ParamSpec(float, 3.0, min=0.0, max=30.0),
             "force": ParamSpec(bool, False),
             "reinstall": ParamSpec(bool, False),
             "cpu": ParamSpec(bool, False)},
            splat_4d_probe, "probe whether the 4D-splat trainer runs on this GPU: render a small multi-view video of the "
            "movers, train 2000 iterations, report ms/step, VRAM and test PSNR (runs/<id>/splat4d/probe/)",
            only_ok_runs=True),
    # E1 + E2 of the 4D-splat plan: the full 4D splat of a moving run (multi-view video of the movers, openftgs training
    # capped at max_train_hours, held-out PSNR per frame + side-by-side MP4s, SOG v3 web export, static background
    # splat). Defaults sized to ~4-5 GPU-h on an 8 GB 4060 Laptop (splat4d.default_budget). Writes runs/<id>/splat4d/.
    JobSpec("splat-4d", "maintenance", "blender", ("blender", "ftgs", "brush", "node", "splat-transform"),
            {"frames": ParamSpec(str, ""),
             "cams": ParamSpec(int, 32, min=4, max=64),
             "heldout": ParamSpec(int, 2, min=0, max=8),
             "res": ParamSpec(int, 1024, min=128, max=2048),
             "samples": ParamSpec(int, 32, min=1, max=512),
             "per_frame": ParamSpec(int, 3000, min=100, max=20000),
             "iterations": ParamSpec(int, 25000, min=100, max=100000),
             "n_max": ParamSpec(int, 600000, min=10000, max=3000000),
             "bg": ParamSpec(str, "0,0.6,0"),
             "min_gain_db": ParamSpec(float, 3.0, min=0.0, max=30.0),
             "lambda_reg": ParamSpec(float, 0.0, min=0.0, max=1.0),
             "max_train_hours": ParamSpec(float, 2.5, min=0.05, max=24.0),
             "checkpoint_every": ParamSpec(int, 1000, min=50, max=10000),
             "background": ParamSpec(bool, True),
             "bg_views": ParamSpec(int, None, min=20, max=1000),
             "bg_steps": ParamSpec(int, None, min=500, max=100000),
             "video_height": ParamSpec(int, 720, min=128, max=2048),
             "keep_work": ParamSpec(bool, False),
             "force": ParamSpec(bool, False),
             "reinstall": ParamSpec(bool, False),
             "cpu": ParamSpec(bool, False)},
            splat_4d, "4D splat of a moving run: multi-view video of the movers, openftgs training, held-out PSNR per "
            "frame + side-by-side MP4s, SOG v3 web export and a static background splat (runs/<id>/splat4d/)",
            only_ok_runs=True),
]}


def run_job(name: str, run_dir: Path, params: dict | None = None,
            progress: Progress | None = None, config_path: Path | str | None = None) -> dict:
    """Validate params, run the job on one run dir, return its result dict (raises on failure).
    config_path picks the harness config (the CLI's --config); None = console/default."""
    spec = JOBS.get(name)
    if spec is None:
        raise KeyError(f"unknown job type: {name}")
    token = _config_path_var.set(Path(config_path) if config_path else None)
    try:
        return spec.run(Path(run_dir), normalize_params(spec, params or {}), progress or _noop)
    finally:
        _config_path_var.reset(token)
