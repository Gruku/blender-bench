import asyncio
import json
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

from .blender.capture_source import bundle_capture_source
from .blender.control import RunCancelled
from .outputs import EXPORT_COLLECTION, outputs_for  # noqa: F401 - EXPORT_COLLECTION re-exported

# capture.glb_note when the task asks for no GLB (outputs.outputs_for(task).glb is False).
GLB_NOT_EXPORTED_NOTE = "not exported: this task is judged on its splat, not a GLB"


@dataclass(frozen=True)
class CaptureSettings:
    engine: str = "CYCLES"
    resolution: int = 1536
    samples: int = 64
    device: str = "GPU"
    compute_backend: str = "AUTO"
    turntable_frames: int = 4
    # Safety cap on video-mode frames: Blender renders at most this many, so a
    # runaway anim_frames can't blow up render time / disk. Clamp is recorded.
    video_max_frames: int = 480
    # Animation playback (renders/animation.webm) renders at its own widescreen
    # preview quality, not the hero's: it is judged on camera and timing, and a
    # hero-quality frame (~15 s) made a 192-frame film outrun the capture budget.
    video_width: int = 1024
    video_height: int = 576
    video_samples: int = 32
    # Capture-timeout allowance added per expected animation frame.
    video_frame_timeout_s: int = 15
    # 360° camera-orbit video (renders/orbit.webm). Flat keys under [capture] so
    # they flow through the existing capture config. Defaults are a 4s loop
    # (60 frames @ 15fps). Validation lives in blender.orbit_math.
    orbit_enabled: bool = True
    orbit_frames: int = 60
    orbit_fps: int = 15
    orbit_resolution: int = 768
    orbit_samples: int = 16
    orbit_margin: float = 1.20
    orbit_timeout_s: int = 600

    @classmethod
    def from_raw(cls, raw: dict) -> "CaptureSettings":
        return cls(
            engine=str(raw.get("engine", "CYCLES")),
            resolution=int(raw.get("resolution", 1536)),
            samples=int(raw.get("samples", 64)),
            device=str(raw.get("device", "GPU")).upper(),
            compute_backend=str(raw.get("compute_backend", "AUTO")).upper(),
            turntable_frames=int(raw.get("turntable_frames", 4)),
            video_max_frames=int(raw.get("video_max_frames", 480)),
            video_width=int(raw.get("video_width", 1024)),
            video_height=int(raw.get("video_height", 576)),
            video_samples=int(raw.get("video_samples", 32)),
            video_frame_timeout_s=int(raw.get("video_frame_timeout_s", 15)),
            orbit_enabled=bool(raw.get("orbit_enabled", True)),
            orbit_frames=int(raw.get("orbit_frames", 60)),
            orbit_fps=int(raw.get("orbit_fps", 15)),
            orbit_resolution=int(raw.get("orbit_resolution", 768)),
            orbit_samples=int(raw.get("orbit_samples", 16)),
            orbit_margin=float(raw.get("orbit_margin", 1.20)),
            orbit_timeout_s=int(raw.get("orbit_timeout_s", 600)),
        )


# Geonodes parameter-sweep constants (shared with capture_bpy via the header).
SWEEP_FRAMES = 48
SWEEP_FPS = 24
MAX_SWEEP_PARAMS = 2


def slug_param(name: str) -> str:
    """Filesystem-safe slug for a param name; must match capture_bpy's _slug."""
    s = "".join(c.lower() if c.isalnum() else "_" for c in name)
    while "__" in s:
        s = s.replace("__", "_")
    return s.strip("_") or "param"


def verify_output(path: Path, label: str) -> str | None:
    """Return an error string if `path` is missing or zero-byte, else None."""
    if not path.exists() or path.stat().st_size == 0:
        return f"{label} missing or empty: {path}"
    return None


# Near-uniform (blank/black/clipped) hero detection. Blender computes the raw
# luminance statistics; the threshold remains pure Python and unit-testable.
HERO_BLANK_STDDEV = 0.01
HERO_BLANK_RANGE = 0.02


def hero_is_blank(stats: dict | None) -> bool:
    """Return whether luminance stats indicate a near-uniform hero frame."""
    if not stats:
        return False
    try:
        stddev = float(stats["stddev"])
        spread = float(stats["max"]) - float(stats["min"])
    except (KeyError, TypeError, ValueError):
        return False
    return stddev < HERO_BLANK_STDDEV and spread < HERO_BLANK_RANGE


def run_hero_is_blank(run_dir: Path) -> bool:
    """A finished run whose capture recorded a blank hero (renders/capture_result.json hero_stats).
    False when the sidecar is missing or unreadable: unknown is not blank."""
    try:
        data = json.loads((Path(run_dir) / "renders" / "capture_result.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(data, dict) and hero_is_blank(data.get("hero_stats"))


def run_motion_verdict(run_dir: Path) -> str | None:
    """The capture's motion verdict for a finished video run (renders/capture_result.json, blender/motion_probe.py):
    "no-motion" or "camera-only" when the probe was sure nothing in the scene moved, else None (moving, a still
    task, or unknown: unknown never refuses anything)."""
    try:
        data = json.loads((Path(run_dir) / "renders" / "capture_result.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    if data.get("camera_only") is True:
        return "camera-only"
    if data.get("no_motion") is True:
        return "no-motion"
    return None


# What a task's runs output (video / GLB / splat) is decided in ONE place: outputs.outputs_for.
# EXPORT_COLLECTION is re-exported from there for existing importers.


def export_collection_for(task) -> str | None:
    """The collection scene.glb is exported from for `task`: EXPORT_COLLECTION for deliverable: glb,
    None otherwise. None does NOT mean "whole scene" any more: whether a GLB is exported at all is
    outputs_for(task).glb (a scene task exports none; no task keeps the legacy whole-scene GLB)."""
    return outputs_for(task).export_collection

# The official Blender MCP add-on may occasionally lose the socket response
# after synchronous capture code has already finished.  The sidecar is written
# last by capture_bpy, so a valid file is an authoritative completion signal.
# Give the normal tool response a short grace period before falling back to the
# on-disk result; the run supervisor will then close the MCP session and Blender.
CAPTURE_RESULT_POLL_S = 0.05
CAPTURE_RESPONSE_GRACE_S = 2.0


def _valid_capture_sidecar(path: Path) -> bool:
    try:
        return isinstance(json.loads(path.read_text(encoding="utf-8")), dict)
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return False


async def _wait_for_capture_sidecar(path: Path, tool_task: asyncio.Task) -> bool:
    while not tool_task.done():
        if _valid_capture_sidecar(path):
            return True
        await asyncio.sleep(CAPTURE_RESULT_POLL_S)
    return _valid_capture_sidecar(path)


def build_capture_source(settings: "CaptureSettings", run_dir,
                         video_mode: bool = False, anim_frames: int = 0,
                         anim_fps: int = 0, geonodes_mode: bool = False,
                         sweep_params=(), sweep_frames: int = 0,
                         neutral_capture: bool = False,
                         export_collection: str | None = None,
                         export_glb: bool = True) -> str:
    renders_dir = str(run_dir.path / "renders").replace("\\", "/")
    glb_path = str(run_dir.path / "scene.glb").replace("\\", "/")
    header = (
        "CAPTURE_PARAMS = {\n"
        f"    'renders_dir': {renders_dir!r},\n"
        f"    'glb_path': {glb_path!r},\n"
        f"    'resolution': {settings.resolution},\n"
        f"    'samples': {settings.samples},\n"
        f"    'engine': {settings.engine!r},\n"
        f"    'device': {settings.device!r},\n"
        f"    'compute_backend': {settings.compute_backend!r},\n"
        f"    'turntable_frames': {settings.turntable_frames},\n"
        f"    'video_mode': {video_mode!r},\n"
        f"    'anim_frames': {anim_frames},\n"
        f"    'anim_fps': {anim_fps},\n"
        f"    'video_width': {settings.video_width},\n"
        f"    'video_height': {settings.video_height},\n"
        f"    'video_samples': {settings.video_samples},\n"
        f"    'geonodes_mode': {geonodes_mode!r},\n"
        f"    'sweep_params': {list(sweep_params)!r},\n"
        f"    'sweep_frames': {sweep_frames},\n"
        f"    'neutral_capture': {neutral_capture!r},\n"
        f"    'export_collection': {export_collection!r},\n"
        f"    'export_glb': {export_glb!r},\n"
        "}\n\n"
    )
    return bundle_capture_source(header)


def count_frames(frames_dir: Path) -> int:
    """Count non-empty frame_*.png files in `frames_dir`."""
    if not frames_dir.is_dir():
        return 0
    return sum(1 for p in frames_dir.glob("frame_*.png")
               if p.is_file() and p.stat().st_size > 0)


def remove_frames_dir(frames_dir: Path) -> None:
    """Delete an intermediate frame directory once its video is verified.

    Frames are only the input to encode_webm; callers must have verified the
    webm first. Best-effort: a locked file leaves the frames, never fails a run.
    """
    shutil.rmtree(frames_dir, ignore_errors=True)


def encode_webm(frames_dir: Path, out_path: Path, fps: int) -> str | None:
    """Encode frame_%04d.png in `frames_dir` to a VP9 webm at `out_path`.

    Returns an error string on failure (ffmpeg missing / non-zero exit), else
    None. ffmpeg is a documented harness dependency; the frames are left on disk
    either way so a failed encode is recoverable.
    """
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        return "ffmpeg not found on PATH (required to encode animation.webm)"
    pattern = str(frames_dir / "frame_%04d.png")
    cmd = [
        ffmpeg, "-y", "-framerate", str(fps), "-start_number", "1",
        "-i", pattern, "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p",
        "-crf", "32", "-b:v", "0", "-an", str(out_path),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True)
    except Exception as exc:  # ffmpeg vanished between which() and run, etc.
        return f"ffmpeg invocation failed: {exc}"
    if proc.returncode != 0:
        return f"ffmpeg exited {proc.returncode}: {proc.stderr[-500:]}"
    return None


# User intent: every playback video also ships as an .mp4 (H.264 yuv420p, faststart) next to its .webm, because
# MP4 plays everywhere (iOS, social uploads, editors). It is a stored artifact, never a live transcode.
MP4_CRF = "20"


def mp4_encode_args(ffmpeg: str, input_args: list[str], out_path: Path) -> list[str]:
    """The ffmpeg command for the .mp4 twin of a video: H.264, yuv420p, crf 20, +faststart, even dimensions
    (yuv420p needs them). `input_args` is everything that names the source (frames or a .webm)."""
    return [
        ffmpeg, "-y", *input_args,
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", MP4_CRF,
        "-movflags", "+faststart", "-an", str(out_path),
    ]


def _run_mp4(input_args: list[str], out_path: Path) -> str | None:
    """Encode to a temp file beside `out_path` and replace it only once the result is non-empty, so a
    failed or interrupted encode never leaves a torn .mp4 (and keeps any previous one). Error string or None."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        return "ffmpeg not found on PATH (required to encode mp4)"
    tmp = out_path.with_name(out_path.stem + ".tmp.mp4")
    tmp.unlink(missing_ok=True)
    try:
        proc = subprocess.run(mp4_encode_args(ffmpeg, input_args, tmp), capture_output=True, text=True)
    except Exception as exc:
        return f"ffmpeg invocation failed: {exc}"
    if proc.returncode != 0:
        tmp.unlink(missing_ok=True)
        return f"ffmpeg exited {proc.returncode}: {proc.stderr[-500:]}"
    if verify_output(tmp, out_path.name) is not None:
        tmp.unlink(missing_ok=True)
        return f"{out_path.name} missing or empty"
    try:
        os.replace(tmp, out_path)
    except OSError as exc:
        tmp.unlink(missing_ok=True)
        return f"{out_path.name} publish failed: {exc}"
    return None


def encode_mp4(frames_dir: Path, out_path: Path, fps: int) -> str | None:
    """The .mp4 twin of encode_webm, from the same frame_%04d.png. Best-effort for callers: the webm is the
    artifact of record, so a failure here is an error string to log, never a failed run."""
    return _run_mp4(["-framerate", str(fps), "-start_number", "1", "-i", str(frames_dir / "frame_%04d.png")], out_path)


def transcode_webm_to_mp4(webm: Path, out_path: Path) -> str | None:
    """Backfill: the .mp4 twin of an existing .webm (`bench video-mp4`)."""
    return _run_mp4(["-i", str(webm)], out_path)


@dataclass
class CaptureResult:
    ok: bool
    engine: str
    resolution: int
    samples: int
    render_device: str | None = None
    compute_backend: str | None = None
    render_device_names: list[str] = field(default_factory=list)
    denoiser: str | None = None
    device_fallback_reason: str | None = None
    hero: str | None = None
    # Blank/near-uniform detection is warning-only. None means an old or
    # incomplete sidecar did not provide enough data to evaluate the hero.
    hero_stats: dict | None = None
    hero_blank: bool | None = None
    hero_note: str | None = None
    camera: str | None = None
    model_set_camera: bool = False
    # 3D mode uses an auto camera and standardized hero light rig.
    neutral_capture: bool = False
    turntable: list[str] = field(default_factory=list)
    turntable_standardized: bool = True
    # Unresolved external references in the authored scene. Informational only.
    missing_files: list[str] = field(default_factory=list)
    glb: str | None = None
    # GLB export is non-fatal: a missing/failed scene.glb records a note, but
    # pairing eligibility and capture success are determined by the renders.
    glb_note: str | None = None
    # Lighting-rig sidecar (lighting.json) — captured next to scene.glb. NON-fatal:
    # a missing/failed sidecar records lighting_note but never flips ok to False.
    lighting: str | None = None
    lighting_note: str | None = None
    # glb-deliverable tasks only: what scene.glb holds (blender/glb_export.py), e.g.
    # {collection: "export"|None, objects, triangles, fallback, reason?}. None for
    # every other task and for runs captured before the field; metrics omit it then.
    glb_export: dict | None = None
    video: str | None = None
    # Video tasks only (blender/motion_probe.py): True when nothing but a camera moved across the frames, and True
    # when a camera did move while nothing else did; None when there was no video or nothing to compare.
    no_motion: bool | None = None
    camera_only: bool | None = None
    video_frames_rendered: int = 0
    video_frames_expected: int = 0
    video_fps: int = 0
    node_tree: str | None = None
    scene_stats: dict | None = None
    sweeps: list = field(default_factory=list)
    # Blender version string (e.g. "5.1.0") reported by bpy from inside the
    # process. Surfaced at the TOP level of metrics.json (not in the capture
    # dict) via collect_result → the run driver, so it never alters capture
    # semantics. None when the sidecar predates this field or was unreadable.
    blender_version: str | None = None
    error: str | None = None

    def to_metrics(self) -> dict:
        metrics = {
            "ok": self.ok,
            "engine": self.engine,
            "resolution": self.resolution,
            "samples": self.samples,
            "render_device": self.render_device,
            "compute_backend": self.compute_backend,
            "render_device_names": self.render_device_names,
            "denoiser": self.denoiser,
            "device_fallback_reason": self.device_fallback_reason,
            "hero": self.hero,
            "hero_stats": self.hero_stats,
            "hero_blank": self.hero_blank,
            "hero_note": self.hero_note,
            "camera": self.camera,
            "model_set_camera": self.model_set_camera,
            "neutral_capture": self.neutral_capture,
            "turntable": self.turntable,
            "turntable_standardized": self.turntable_standardized,
            "missing_files": self.missing_files,
            "glb": self.glb,
            "glb_note": self.glb_note,
            "lighting": self.lighting,
            "lighting_note": self.lighting_note,
            "video": self.video,
            "video_frames_rendered": self.video_frames_rendered,
            "video_frames_expected": self.video_frames_expected,
            "video_fps": self.video_fps,
            "node_tree": self.node_tree,
            "scene_stats": self.scene_stats,
            "sweeps": self.sweeps,
            "error": self.error,
        }
        if self.glb_export is not None:
            metrics["glb_export"] = self.glb_export
        if self.no_motion is not None:
            metrics["no_motion"] = self.no_motion
            metrics["camera_only"] = bool(self.camera_only)
        return metrics


def glb_export_record(raw) -> dict | None:
    """The sidecar's glb_export record, normalized; None when absent or malformed."""
    if not isinstance(raw, dict):
        return None
    collection = raw.get("collection")
    collection = collection if isinstance(collection, str) and collection else None
    record = {
        "collection": collection,
        "objects": _int_or_none(raw.get("objects")),
        "triangles": _int_or_none(raw.get("triangles")),
        "fallback": bool(raw["fallback"]) if "fallback" in raw else collection is None,
    }
    if record["fallback"] and isinstance(raw.get("reason"), str):
        record["reason"] = raw["reason"]
    return record


def _int_or_none(value) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def capture_timeout_s(settings: "CaptureSettings", task, base_s: float) -> float:
    """`base_s` plus a per-frame allowance for the animation playback, so a
    long film is not judged a hang just because its frames take time."""
    expected_frames = _capture_plan(settings, task)[3]
    return base_s + expected_frames * settings.video_frame_timeout_s


def _capture_plan(settings: "CaptureSettings", task=None):
    """Derive capture-mode expectations from the task (None → stills).

    A "video" task always renders the main animation.webm. A "geonodes" task
    renders it only when it declares real motion (has_animation) — a static
    procedural rig shouldn't emit 120 identical frames — but always gets the
    node-tree screenshot + parameter sweeps. Everything else is stills.
    """
    mode = getattr(task, "capture", "stills")
    is_geonodes = mode == "geonodes"
    render_main_video = outputs_for(task).video  # the one rule: outputs.outputs_for
    anim_fps = int(getattr(task, "anim_fps", 0)) if render_main_video else 0
    if render_main_video:
        expected_frames = min(int(task.anim_frames), settings.video_max_frames)
    else:
        expected_frames = 0
    sweep_params = tuple(getattr(task, "geonodes_params", ()))[:MAX_SWEEP_PARAMS] \
        if is_geonodes else ()
    return is_geonodes, render_main_video, anim_fps, expected_frames, sweep_params


def collect_result(run_dir, settings: "CaptureSettings", task=None,
                   code_error: str | None = None,
                   glb_wanted: bool | None = None) -> "CaptureResult":
    """Build capture metrics from a completed run-dir. Mode-agnostic: agentic
    mode calls this after the MCP execute_blender_code returns; one-shot calls
    it after the headless subprocess exits (stills-only today: task=None).
    `code_error` carries an already-known failure (e.g. MCP tool is_error)
    to surface first. `glb_wanted` overrides outputs_for(task).glb (one-shot passes no task
    but its task still decides whether a GLB was asked for)."""
    is_geonodes, render_main_video, anim_fps, expected_frames, _ = \
        _capture_plan(settings, task)
    result = CaptureResult(ok=False, engine=settings.engine,
                           resolution=settings.resolution, samples=settings.samples)
    result.error = code_error

    renders = run_dir.path / "renders"
    sidecar = renders / "capture_result.json"
    data: dict = {}
    if sidecar.exists():
        try:
            data = json.loads(sidecar.read_text(encoding="utf-8"))
        except Exception as exc:
            data = {}
            result.error = result.error or f"capture_result.json unreadable: {exc}"
        result.camera = data.get("camera")
        result.neutral_capture = bool(data.get("neutral_capture", False))
        result.render_device = data.get("render_device")
        result.compute_backend = data.get("compute_backend")
        result.render_device_names = list(data.get("render_device_names") or [])
        result.device_fallback_reason = data.get("device_fallback_reason")
        denoiser = data.get("denoiser")
        result.denoiser = (
            denoiser if isinstance(denoiser, str) and denoiser else None)
        bv = data.get("blender_version")
        result.blender_version = bv if isinstance(bv, str) and bv else None
        if data.get("error"):
            result.error = result.error or data["error"]
    else:
        result.error = result.error or "capture_result.json missing"

    missing_files = data.get("missing_files")
    if isinstance(missing_files, list):
        result.missing_files = [
            entry for entry in missing_files
            if isinstance(entry, str) and entry
        ]
    result.model_set_camera = result.camera == "model"

    if verify_output(renders / "hero.png", "hero") is None:
        result.hero = "renders/hero.png"
    else:
        result.error = result.error or "hero missing or empty"

    hero_stats = data.get("hero_stats")
    result.hero_stats = hero_stats if isinstance(hero_stats, dict) else None
    if result.hero is not None and result.hero_stats is not None:
        result.hero_blank = hero_is_blank(result.hero_stats)
        if result.hero_blank:
            result.hero_note = (
                "hero render is near-uniform (blank/black/clipped)")

    for i in range(settings.turntable_frames):
        tp = renders / f"turn_{i:02d}.png"
        if verify_output(tp, f"turn_{i:02d}") is None:
            result.turntable.append(f"renders/turn_{i:02d}.png")

    if not (outputs_for(task).glb if glb_wanted is None else glb_wanted):
        # Not asked for: a scene task is judged on its splat, so no GLB is a decision, not a failure.
        result.glb_note = GLB_NOT_EXPORTED_NOTE
    elif verify_output(run_dir.path / "scene.glb", "glb") is None:
        result.glb = "scene.glb"
    else:
        result.glb_note = "scene.glb missing or empty"
    glb_error = data.get("glb_error")
    if isinstance(glb_error, str) and glb_error:
        result.glb_note = glb_error
    result.glb_export = glb_export_record(data.get("glb_export"))

    # Lighting sidecar: mirror the glb check but NON-fatal — a scene may honestly
    # have nothing to serialize, and a serialize failure must not fail the run.
    if verify_output(run_dir.path / "lighting.json", "lighting") is None:
        result.lighting = "lighting.json"
    else:
        result.lighting_note = "lighting.json missing or empty"
    if data.get("lighting_error"):
        result.lighting_note = data["lighting_error"]

    if render_main_video:
        result.video_fps = anim_fps
        result.video_frames_expected = expected_frames
        if isinstance(data.get("no_motion"), bool):  # the probe's verdict (blender/motion_probe.py)
            result.no_motion = data["no_motion"]
            result.camera_only = bool(data.get("camera_only"))
        anim_dir = renders / "anim"
        rendered = count_frames(anim_dir)
        result.video_frames_rendered = rendered
        if rendered == 0:
            result.error = result.error or "no animation frames rendered"
        else:
            if rendered != expected_frames:
                result.error = result.error or (
                    f"rendered {rendered}/{expected_frames} animation frames")
            out = renders / "animation.webm"
            # The twin goes before the webm is re-encoded, so a failed encode never leaves an .mp4 that no longer matches.
            (renders / "animation.mp4").unlink(missing_ok=True)
            enc_err = encode_webm(anim_dir, out, anim_fps)
            if enc_err:
                result.error = result.error or enc_err
            elif verify_output(out, "animation.webm") is None:
                result.video = "renders/animation.webm"
                # The .mp4 twin comes from the same frames (before they are removed). Best-effort; a stale one is
                # dropped so the twin never shows a different film.
                if encode_mp4(anim_dir, renders / "animation.mp4", anim_fps):
                    (renders / "animation.mp4").unlink(missing_ok=True)
                # Verified full encode: frames were only the intermediate. A
                # partial render (error set above) keeps them for recovery.
                if rendered == expected_frames:
                    remove_frames_dir(anim_dir)
            else:
                result.error = result.error or "animation.webm missing or empty"

    # Geonodes showcase extras are best-effort: a missing node-tree screenshot
    # or a failed sweep is recorded (null video) but never fails the capture.
    if is_geonodes:
        if data.get("node_tree") and verify_output(
                renders / "nodetree.png", "nodetree") is None:
            result.node_tree = "renders/nodetree.png"
        for entry in data.get("sweeps", []):
            param = entry.get("param")
            slug = entry.get("slug") or slug_param(str(param))
            sweep_dir = renders / f"sweep_{slug}"
            rendered = count_frames(sweep_dir)
            video = None
            sweep_expected = int(entry.get("frames_expected", 0))
            if rendered > 0:
                out = renders / f"sweep_{slug}.webm"
                if (encode_webm(sweep_dir, out, SWEEP_FPS) is None
                        and verify_output(out, "sweep") is None):
                    video = f"renders/sweep_{slug}.webm"
                    if rendered == sweep_expected:
                        remove_frames_dir(sweep_dir)
            result.sweeps.append({
                "param": param,
                "video": video,
                "frames_rendered": rendered,
                "frames_expected": int(entry.get("frames_expected", 0)),
            })

    counts = data.get("scene_stats")
    if not isinstance(counts, dict):
        counts = {}
    blend_path = run_dir.path / "scene.blend"
    glb_path = run_dir.path / "scene.glb"
    result.scene_stats = {
        "objects": counts.get("objects"),
        "meshes": counts.get("meshes"),
        "polys": counts.get("polys"),
        "materials": counts.get("materials"),
        "images": counts.get("images"),
        "blend_bytes": (
            blend_path.stat().st_size if blend_path.exists() else None),
        "glb_bytes": glb_path.stat().st_size if glb_path.exists() else None,
    }

    result.ok = (
        result.error is None
        and result.hero is not None
        and len(result.turntable) == settings.turntable_frames
        and (not render_main_video or result.video is not None)
    )
    return result


async def run(mcp, run_dir, settings: CaptureSettings, task=None,
              neutral_capture: bool = False) -> CaptureResult:
    code_error = None
    is_geonodes, render_main_video, anim_fps, expected_frames, sweep_params = \
        _capture_plan(settings, task)
    try:
        source = build_capture_source(
            settings, run_dir, video_mode=render_main_video,
            anim_frames=expected_frames, anim_fps=anim_fps,
            geonodes_mode=is_geonodes, sweep_params=sweep_params,
            sweep_frames=SWEEP_FRAMES if is_geonodes else 0,
            neutral_capture=neutral_capture,
            export_collection=export_collection_for(task),
            export_glb=outputs_for(task).glb)
        tool_task = asyncio.create_task(
            mcp.call_tool("execute_blender_code", {"code": source})
        )
        sidecar_task = asyncio.create_task(_wait_for_capture_sidecar(
            run_dir.path / "renders" / "capture_result.json", tool_task
        ))
        try:
            done, _ = await asyncio.wait(
                {tool_task, sidecar_task}, return_when=asyncio.FIRST_COMPLETED
            )
            sidecar_ready = (
                sidecar_task in done and sidecar_task.result()
            )
            if sidecar_ready and not tool_task.done():
                try:
                    tool_result = await asyncio.wait_for(
                        asyncio.shield(tool_task),
                        timeout=CAPTURE_RESPONSE_GRACE_S,
                    )
                except asyncio.TimeoutError:
                    # Reap the abandoned call before the session closes: a
                    # request left in flight makes the stdio transport's
                    # cancel scope leak into the session-owning task at
                    # teardown, destroying an otherwise-completed run.
                    tool_task.cancel()
                    await asyncio.gather(tool_task, return_exceptions=True)
                    return collect_result(run_dir, settings, task=task)
            else:
                tool_result = await tool_task
        finally:
            if not sidecar_task.done():
                sidecar_task.cancel()
            await asyncio.gather(sidecar_task, return_exceptions=True)
    except (RunCancelled, asyncio.TimeoutError):
        raise
    except Exception as exc:
        return CaptureResult(ok=False, engine=settings.engine,
                             resolution=settings.resolution, samples=settings.samples,
                             neutral_capture=neutral_capture,
                             error=f"blender not available: {exc}")
    if tool_result.is_error:
        code_error = f"capture code error: {tool_result.text[:500]}"
    return collect_result(run_dir, settings, task=task, code_error=code_error)
