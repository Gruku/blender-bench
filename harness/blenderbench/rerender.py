import json
import os
import shutil
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

from .blender.launcher import run_rerender_subprocess
from .glb_optimize import invalidate_companions
from .capture import SWEEP_FRAMES, _capture_plan, collect_result, export_collection_for
from .outputs import outputs_for
from .task_variants import resolve_task

RERENDER_EXEC = Path(__file__).resolve().parent / "blender" / "rerender_exec.py"


@dataclass(frozen=True)
class RerenderResult:
    ok: bool
    run_id: str
    error: str | None = None


CAPTURE_TIMEOUT_ERROR = "capture timed out"  # protocol.py's capture-watchdog error


def _clear_capture_timeout(metrics: dict, capture_metrics: dict) -> None:
    """Promote a run whose ONLY failure was the capture watchdog to ok.

    The model finished and the scene was saved; just the capture outlived its
    allowance. A validated rerender is that capture, so the run is complete.
    Any other error (provider death, tool hang) keeps its status.
    """
    errors = metrics.get("errors") or []
    if (metrics.get("status") == "hang" and errors
            and all(e == CAPTURE_TIMEOUT_ERROR for e in errors)):
        metrics["status"] = "ok"
        metrics["errors"] = []
        capture_metrics["recovered_from"] = CAPTURE_TIMEOUT_ERROR


def _install_capture(run_path: Path, stage: Path, metrics: dict | None,
                     capture_metrics: dict, blender_version: str | None,
                     glb: bool = True) -> None:
    """Atomically-ish install a validated staged capture with rollback.

    `glb` False (a task that asks for no GLB, outputs.outputs_for): the capture wrote none, and an
    existing scene.glb (and its companions) is left alone, never deleted by a rerender; removing old
    scene GLBs is a separate, user-confirmed step (splat-first-008)."""
    backup = stage / "backup"
    backup.mkdir()
    names = ("renders", "scene.glb", "lighting.json") if glb else ("renders", "lighting.json")
    moved_old = []
    installed = []
    metrics_tmp = run_path / "metrics.json.rerender-tmp"
    try:
        for name in names:
            target = run_path / name
            if target.exists():
                os.replace(target, backup / name)
                moved_old.append(name)
        for name in names:
            source = stage / name
            if source.exists():
                os.replace(source, run_path / name)
                installed.append(name)

        if glb:
            invalidate_companions(run_path)  # scene.glb changed: web/proxy companions are stale
        capture_metrics["rerendered_at"] = datetime.now(timezone.utc).isoformat()
        capture_metrics["source_scene"] = "scene.blend"
        if metrics is None:
            return  # caller (protocol crash recovery) writes metrics itself
        _clear_capture_timeout(metrics, capture_metrics)
        metrics["capture"] = capture_metrics
        if blender_version:
            metrics["blender_version"] = blender_version
        metrics_tmp.write_text(
            json.dumps(metrics, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(metrics_tmp, run_path / "metrics.json")
    except Exception:
        metrics_tmp.unlink(missing_ok=True)
        for name in installed:
            target = run_path / name
            if target.is_dir():
                shutil.rmtree(target)
            else:
                target.unlink(missing_ok=True)
        for name in moved_old:
            os.replace(backup / name, run_path / name)
        raise


def rerender_run(run_path: Path, config, timeout_s: float = 3600) -> RerenderResult:
    run_path = run_path.resolve()
    metrics_path = run_path / "metrics.json"
    blend_path = run_path / "scene.blend"
    if not metrics_path.is_file():
        return RerenderResult(False, run_path.name, "metrics.json missing")
    if not blend_path.is_file():
        return RerenderResult(False, run_path.name, "scene.blend missing")

    try:
        metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
        task_id = str(metrics["task"])
        task = resolve_task(config.tasks_root, task_id)
    except Exception as exc:
        return RerenderResult(False, run_path.name,
                              "run metadata/task unreadable: %s" % exc)

    result, _captured = capture_headless(run_path, config, task, timeout_s,
                                         metrics=metrics)
    return result


def export_collection_for_run(task, metrics: dict | None) -> str | None:
    """The export collection for re-capturing a run: a rerender reproduces how the run was
    asked. It applies when the run was captured with it (capture.glb_export recorded) or
    ran the task's current prompt; an older run (a v1 from before the Export paragraph)
    keeps its whole-scene GLB and gets no glb_export record to be flagged by. No metrics
    (crash recovery of the run in progress) means the current prompt."""
    collection = export_collection_for(task)
    if collection is None or metrics is None:
        return collection
    capture = metrics.get("capture")
    if isinstance(capture, dict) and isinstance(capture.get("glb_export"), dict):
        return collection
    recorded = metrics.get("prompt_version") or "v1"
    return collection if recorded == getattr(task, "prompt_version", "v1") else None


def capture_headless(run_path: Path, config, task, timeout_s: float = 3600,
                     metrics: dict | None = None):
    """Capture run_path/scene.blend headlessly and install renders/glb/lighting.

    Returns (RerenderResult, CaptureResult | None). With `metrics` the run's
    metrics.json is rewritten too; without it the caller owns metrics.
    """
    run_path = Path(run_path).resolve()
    blend_path = run_path / "scene.blend"
    stage = Path(tempfile.mkdtemp(
        prefix=".%s-rerender-" % run_path.name, dir=run_path.parent))
    log_path = stage / "rerender.log"
    success = False
    try:
        is_geonodes, video_mode, anim_fps, anim_frames, sweep_params = (
            _capture_plan(config.capture, task)
        )
        execution = run_rerender_subprocess(
            config.blender_exe, RERENDER_EXEC, blend_path, stage,
            config.capture, timeout_s, log_path,
            video_mode=video_mode, anim_frames=anim_frames, anim_fps=anim_fps,
            geonodes_mode=is_geonodes, sweep_params=sweep_params,
            sweep_frames=SWEEP_FRAMES if is_geonodes else 0,
            export_collection=export_collection_for_run(task, metrics),
            export_glb=outputs_for(task).glb,
        )
        if execution.launch_error:
            return RerenderResult(False, run_path.name,
                                  "Blender launch failed: " + execution.launch_error), None
        if execution.timed_out:
            return RerenderResult(False, run_path.name, "Blender timed out"), None
        if execution.returncode != 0:
            return RerenderResult(
                False, run_path.name,
                "Blender exited %s (see rerender.failed.log)" % execution.returncode), None

        staged_run = SimpleNamespace(path=stage)
        captured = collect_result(
            staged_run, config.capture, task=task)
        if not captured.ok:
            return RerenderResult(
                False, run_path.name,
                captured.error or "staged capture validation failed"), None

        if log_path.exists():
            shutil.copy2(log_path, run_path / "rerender.log")
        _install_capture(
            run_path, stage, metrics, captured.to_metrics(),
            captured.blender_version, glb=outputs_for(task).glb)
        success = True
        return RerenderResult(True, run_path.name), captured
    except Exception as exc:
        return RerenderResult(False, run_path.name, "rerender failed: %s" % exc), None
    finally:
        if log_path.exists() and not success:
            try:
                shutil.copy2(log_path, run_path / "rerender.failed.log")
            except OSError:
                pass
        shutil.rmtree(stage, ignore_errors=True)
