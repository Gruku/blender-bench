# User intent: tasks can declare optional skill-specific `views:` (ortho, wireframe, uv_layout,
# audit, material_closeup, lineup) that run after normal capture, best-effort, so human voters can judge
# production work. A failing view records its error and never fails or changes the run.

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
from pathlib import Path

from .capture import CaptureSettings, verify_output

VIEW_NAMES = ("ortho", "wireframe", "uv_layout", "audit", "material_closeup", "lineup")
VIEWS_SCRIPT = Path(__file__).with_name("blender") / "views_bpy.py"
VIEWS_RESOLUTION = 1024
VIEWS_TIMEOUT_S = 900


def _blender_cmd(blender_exe: Path, blend: Path, report: Path, renders: Path | None,
                 views: list[str], settings: CaptureSettings) -> list[str]:
    cmd = [str(blender_exe), "--factory-startup", "--background", str(blend),
           "--python", str(VIEWS_SCRIPT), "--",
           "--report", str(report), "--views", ",".join(views),
           "--resolution", str(VIEWS_RESOLUTION), "--samples", str(settings.samples),
           "--engine", settings.engine, "--device", settings.device,
           "--compute-backend", settings.compute_backend]
    if renders is not None:
        cmd += ["--renders-dir", str(renders)]
    return cmd


def _run_blender(cmd: list[str], report: Path, timeout_s: float) -> tuple[dict | None, str | None]:
    try:
        done = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s, check=False)
    except subprocess.TimeoutExpired:
        return None, f"Blender timed out after {timeout_s:g}s"
    except OSError as exc:
        return None, f"Blender launch failed: {exc}"
    if not report.exists():
        detail = (done.stderr or done.stdout or "no report written").strip()
        return None, f"views report missing (exit {done.returncode}): {detail[-600:]}"
    try:
        return json.loads(report.read_text(encoding="utf-8")), None
    except (OSError, json.JSONDecodeError) as exc:
        return None, f"views report unreadable: {exc}"


def _verify_images(run_path: Path, payload: dict) -> dict:
    """Downgrade an ok view to failed when a claimed image is missing/empty."""
    if payload.get("status") != "ok":
        return payload
    claimed: list[str] = []
    imgs = payload.get("images")
    if isinstance(imgs, dict):
        claimed += list(imgs.values())
    elif isinstance(imgs, list):
        claimed += [i.get("image") for i in imgs if isinstance(i, dict)]
    if payload.get("image"):
        claimed.append(payload["image"])
    for rel in claimed:
        if not isinstance(rel, str) or verify_output(run_path / rel, rel):
            return {"status": "failed", "error": f"image missing or empty: {rel}"}
    return payload


def render_views(run_path: Path, blender_exe: Path, settings: CaptureSettings,
                 views: list[str] | tuple[str, ...], *, start_blend: Path | None = None,
                 timeout_s: float = VIEWS_TIMEOUT_S) -> dict:
    """Run the requested views against run_path/scene.blend. Returns the payload for
    metrics.capture.views: {"requested": [...], "<view>": {...}}. Never raises."""
    views = [v for v in views if v in VIEW_NAMES]
    out: dict = {"requested": list(views)}
    scene = run_path / "scene.blend"
    renders = run_path / "renders" / "views"  # subdir: web frame lists only read renders/*.png
    if not views:
        return out
    if not scene.is_file() or not Path(blender_exe).is_file():
        err = "scene.blend missing" if not scene.is_file() else f"Blender not found: {blender_exe}"
        return {**out, **{v: {"status": "failed", "error": err} for v in views}}
    renders.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="bb-views-", dir=run_path))
    try:
        report, err = _run_blender(
            _blender_cmd(blender_exe, scene, work / "views.json", renders, views, settings),
            work / "views.json", timeout_s)
        if report is None:
            return {**out, **{v: {"status": "failed", "error": err} for v in views}}
        got = report.get("views", {})
        for v in views:
            out[v] = _verify_images(run_path, got.get(v) or {
                "status": "failed", "error": "view produced no result"})
        if "audit" in views and out["audit"].get("status") == "ok":
            audit = {"after": out["audit"].pop("scene"), "before": None}
            if start_blend is not None:
                if Path(start_blend).is_file():
                    b_rep, b_err = _run_blender(
                        _blender_cmd(blender_exe, Path(start_blend), work / "before.json",
                                     None, ["audit"], settings),
                        work / "before.json", timeout_s)
                    entry = (b_rep or {}).get("views", {}).get("audit") or {}
                    if entry.get("status") == "ok":
                        audit["before"] = entry["scene"]
                    else:
                        audit["before_error"] = b_err or entry.get("error", "audit failed")
                else:
                    audit["before_error"] = f"start_blend not found: {start_blend}"
            out["audit"].update(audit)
    except Exception as exc:  # best-effort contract: nothing escapes
        return {**out, **{v: {"status": "failed", "error": f"{type(exc).__name__}: {exc}"}
                          for v in views if v not in out}}
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return out


def views_metrics(run_path: Path, config, task) -> dict | None:
    """Non-fatal wrapper the run drivers call: None when the task declares no views."""
    views = list(getattr(task, "views", ()) or ())
    if not views:
        return None
    start = (config.tasks_root / task.start_blend) if getattr(task, "start_blend", None) else None
    if getattr(task, "depends_on", None):
        # Chained task: the "before" scene is the run's copy of its upstream result.
        start = next(iter(sorted((run_path / "start").glob("*.blend"))), None)
    try:
        return render_views(run_path, config.blender_exe, config.capture, views, start_blend=start)
    except Exception as exc:
        return {"requested": views, **{v: {"status": "failed", "error": str(exc)} for v in views}}
