# User intent: render a standardized 360° camera-orbit video for a run in an
# isolated background Blender and publish renders/orbit.webm + orbit-video.json
# atomically, so a failed regeneration can never clobber a known-good orbit and
# temporary frames can never leak into the deploy (they live outside renders/).

from __future__ import annotations

import json
import math
import os
import shutil
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path

from .blender.orbit_math import validate_orbit_settings
from .capture import CaptureSettings, count_frames, encode_mp4, encode_webm, verify_output


BLENDER_SCRIPT = Path(__file__).with_name("blender") / "orbit_video_bpy.py"

WORK_DIRNAME = ".orbit-work"
VIDEO_REL = "renders/orbit.webm"
REPORT_NAME = "orbit-video.json"


@dataclass(frozen=True)
class OrbitVideoResult:
    """Outcome of one orbit render. `status` is the contract Task 3 attaches to
    metrics.json: ``ok`` | ``failed`` | ``disabled`` | ``not_needed``."""

    status: str
    run_id: str
    video: str | None = None          # "renders/orbit.webm" when published
    report: Path | None = None        # path to orbit-video.json (audit artifact)
    frames_rendered: int = 0
    frames_expected: int = 0
    fps: int = 0
    resolution: int = 0
    samples: int = 0
    camera: str | None = None         # "model-seeded" | "fallback"
    error: str | None = None
    duration_s: float | None = None

    @property
    def ok(self) -> bool:
        return self.status == "ok"

    def to_metrics(self) -> dict:
        """Nested payload for metrics.json (Task 3). The published shape is
        intentionally minimal per status so failures carry only the error."""
        if self.status == "ok":
            return {
                "status": "ok",
                "video": self.video,
                "frames_rendered": self.frames_rendered,
                "frames_expected": self.frames_expected,
                "fps": self.fps,
                "resolution": self.resolution,
                "samples": self.samples,
                "camera": self.camera,
                "report": REPORT_NAME,
            }
        if self.status == "not_needed":
            return {"status": "not_needed", "report": REPORT_NAME}
        if self.status == "disabled":
            return {"status": "disabled"}
        return {"status": "failed", "error": self.error}


def _fail(run_id: str, error: str, started: float | None = None) -> OrbitVideoResult:
    return OrbitVideoResult(
        status="failed", run_id=run_id, error=error,
        duration_s=None if started is None else round(time.monotonic() - started, 3))


def _cleanup(work: Path, video_tmp: Path) -> None:
    """Remove every new temporary output. Never touches published artifacts."""
    video_tmp.unlink(missing_ok=True)
    shutil.rmtree(work, ignore_errors=True)


def render_orbit_video(
    run_path: Path,
    blender_exe: Path,
    settings: CaptureSettings,
    *,
    neutral_lighting: bool = False,
    final_frame: int | None = None,
    timeout_s: float | None = None,
) -> OrbitVideoResult:
    """Render + publish ``renders/orbit.webm`` for one run.

    Launches ``blender --factory-startup --background scene.blend --python
    orbit_video_bpy.py`` against a run-local ``.orbit-work`` scratch directory,
    validates a clean exit / ``ok`` report / exactly ``orbit_frames`` non-empty
    PNGs, encodes VP9 via the shared :func:`encode_webm`, and only then atomically
    replaces the published video and report. Any earlier failure leaves an
    existing known-good orbit untouched and remains retryable through the CLI.
    """

    run_path = run_path.resolve()
    run_id = run_path.name
    started = time.monotonic()

    if not settings.orbit_enabled:
        return OrbitVideoResult(status="disabled", run_id=run_id)

    # Fail fast on bad config before spending a Blender launch.
    try:
        validate_orbit_settings(settings)
    except ValueError as exc:
        return _fail(run_id, str(exc), started)

    # A CLI/Task-3 --timeout override bypasses validate_orbit_settings (which
    # only checks settings.orbit_timeout_s), so validate the resolved timeout
    # here — before any filesystem work or subprocess launch.
    timeout = float(timeout_s) if timeout_s is not None else float(settings.orbit_timeout_s)
    if not math.isfinite(timeout) or timeout <= 0:
        return _fail(run_id, f"timeout must be positive (got {timeout!r})", started)

    scene = run_path / "scene.blend"
    renders = run_path / "renders"
    work = run_path / WORK_DIRNAME
    report = run_path / REPORT_NAME
    report_tmp = work / "orbit-video.tmp.json"
    video = run_path / VIDEO_REL
    video_tmp = renders / "orbit.tmp.webm"

    if not scene.is_file():
        return _fail(run_id, "scene.blend missing", started)
    if not blender_exe.is_file():
        return _fail(run_id, f"Blender not found: {blender_exe}", started)

    # Fresh scratch dir (removes any stale frames/report from a prior attempt).
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True, exist_ok=True)
    renders.mkdir(parents=True, exist_ok=True)
    video_tmp.unlink(missing_ok=True)

    fps = settings.orbit_fps

    command = [
        str(blender_exe),
        "--factory-startup",
        "--background",
        str(scene),
        "--python",
        str(BLENDER_SCRIPT),
        "--",
        "--work-dir", str(work),
        "--report", str(report_tmp),
        "--frames", str(settings.orbit_frames),
        "--resolution", str(settings.orbit_resolution),
        "--samples", str(settings.orbit_samples),
        "--margin", repr(float(settings.orbit_margin)),
        "--engine", settings.engine,
        "--device", settings.device,
        "--compute-backend", settings.compute_backend,
    ]
    if neutral_lighting:
        command.append("--neutral-lighting")
    if final_frame is not None:
        command += ["--final-frame", str(int(final_frame))]

    try:
        completed = subprocess.run(
            command, capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        _cleanup(work, video_tmp)
        return _fail(run_id, f"Blender timed out after {timeout:g}s", started)
    except OSError as exc:
        _cleanup(work, video_tmp)
        return _fail(run_id, f"Blender launch failed: {exc}", started)

    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "unknown Blender error").strip()
        _cleanup(work, video_tmp)
        return _fail(run_id, detail[-1200:], started)

    try:
        payload = json.loads(report_tmp.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        _cleanup(work, video_tmp)
        return _fail(run_id, f"orbit report unreadable: {exc}", started)

    status = payload.get("status")
    duration = round(time.monotonic() - started, 3)

    # No renderable geometry: publish the audit report, nothing to encode.
    if status == "not_needed":
        payload["video"] = None
        payload["fps"] = fps
        payload["duration_s"] = duration
        report_tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        try:
            os.replace(report_tmp, report)
        except OSError as exc:
            _cleanup(work, video_tmp)
            return _fail(run_id, f"orbit report publish failed: {exc}", started)
        _cleanup(work, video_tmp)
        return OrbitVideoResult(
            status="not_needed", run_id=run_id, report=report,
            frames_expected=settings.orbit_frames, fps=fps,
            resolution=settings.orbit_resolution, samples=settings.orbit_samples,
            duration_s=duration)

    if status != "ok":
        _cleanup(work, video_tmp)
        return _fail(run_id, f"orbit report status is {status!r}", started)

    rendered = count_frames(work)
    if rendered != settings.orbit_frames:
        _cleanup(work, video_tmp)
        return _fail(
            run_id,
            f"rendered {rendered}/{settings.orbit_frames} orbit frames", started)

    enc_err = encode_webm(work, video_tmp, fps)
    # A failed encode keeps the frames in .orbit-work so it stays recoverable
    # (the next render attempt clears them); only verified success removes them.
    if enc_err:
        video_tmp.unlink(missing_ok=True)
        return _fail(run_id, enc_err, started)
    if verify_output(video_tmp, "orbit.webm") is not None:
        video_tmp.unlink(missing_ok=True)
        return _fail(run_id, "orbit.webm missing or empty", started)

    camera = payload.get("camera")
    payload["video"] = VIDEO_REL
    payload["fps"] = fps
    payload["frames_rendered"] = rendered
    payload["frames_expected"] = settings.orbit_frames
    payload["duration_s"] = duration
    report_tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    # Atomic publish: the video + report only appear once both are validated. A
    # replace failure (e.g. locked file on Windows) becomes a normal failed
    # result with temps cleaned, never an uncaught traceback out of the wrapper.
    try:
        (renders / "orbit.mp4").unlink(missing_ok=True)  # the twin goes with the webm it matched; remade below
        os.replace(video_tmp, video)
        os.replace(report_tmp, report)
    except OSError as exc:
        _cleanup(work, video_tmp)
        return _fail(run_id, f"orbit publish failed: {exc}", started)
    # The .mp4 twin, from the same frames; best-effort, and a stale twin is dropped rather than left beside a new webm.
    mp4 = renders / "orbit.mp4"
    if encode_mp4(work, mp4, fps):
        mp4.unlink(missing_ok=True)
    _cleanup(work, video_tmp)

    return OrbitVideoResult(
        status="ok", run_id=run_id, video=VIDEO_REL, report=report,
        frames_rendered=rendered, frames_expected=settings.orbit_frames,
        fps=fps, resolution=settings.orbit_resolution,
        samples=settings.orbit_samples, camera=camera, duration_s=duration)
