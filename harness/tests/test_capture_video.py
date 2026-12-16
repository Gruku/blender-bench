"""Unit tests for video-capture mode (animation / geonodes tasks).

No Blender required: the mcp call is mocked and frame PNGs are fabricated on
disk to exercise the encode + verification path. Encode tests that invoke the
real ffmpeg are guarded by HAS_FFMPEG so the suite still runs where ffmpeg is
absent.
"""
import json as _json
import shutil
import struct
import zlib

import pytest

from blenderbench.artifacts import RunDir
from blenderbench.capture import (
    GLB_NOT_EXPORTED_NOTE,
    CaptureSettings,
    build_capture_source,
    encode_webm,
    run as capture_run,
)
from blenderbench.mcp_client import ToolResult
from blenderbench.tasks import Task

HAS_FFMPEG = shutil.which("ffmpeg") is not None
needs_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not on PATH")


def _write_png(path, w=4, h=4, color=(128, 96, 64)):
    """Write a minimal valid 8-bit RGB PNG (even dims → clean yuv420p)."""
    raw = b"".join(b"\x00" + bytes(color) * w for _ in range(h))

    def chunk(typ, data):
        body = typ + data
        return struct.pack(">I", len(data)) + body + struct.pack(
            ">I", zlib.crc32(body) & 0xFFFFFFFF)

    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(raw))
           + chunk(b"IEND", b""))
    path.write_bytes(png)


def _video_task(frames=12, fps=24, capture="video"):
    return Task(id="anim", title="Anim", category="animation", difficulty=2,
                capture=capture, prompt="spin", anim_frames=frames, anim_fps=fps)


class _VideoMCP:
    """Fakes Blender for video mode: writes N anim frame PNGs plus the usual
    hero / turntable / glb / sidecar, recording the code it was handed."""

    def __init__(self, run_dir, frames_written, *, camera="model",
                 turntable=4, real_png=False, write_hero=True, write_glb=True):
        self.run_dir = run_dir
        self.frames_written = frames_written
        self.camera = camera
        self.turntable = turntable
        self.real_png = real_png
        self.write_hero = write_hero
        self.write_glb = write_glb
        self.last_code = None

    async def call_tool(self, name, arguments):
        self.last_code = arguments["code"]
        renders = self.run_dir.path / "renders"
        anim = renders / "anim"
        anim.mkdir(parents=True, exist_ok=True)
        for i in range(1, self.frames_written + 1):
            p = anim / f"frame_{i:04d}.png"
            if self.real_png:
                _write_png(p)
            else:
                p.write_bytes(b"PNG-frame")
        if self.write_hero:
            (renders / "hero.png").write_bytes(b"PNG-hero")
        for i in range(self.turntable):
            (renders / f"turn_{i:02d}.png").write_bytes(b"PNG-turn")
        if self.write_glb:
            (self.run_dir.path / "scene.glb").write_bytes(b"glTF-bin")
        (renders / "capture_result.json").write_text(_json.dumps({
            "camera": self.camera, "hero": self.write_hero,
            "turntable": self.turntable, "glb": self.write_glb, "error": None,
            "anim_frames_rendered": self.frames_written,
            "anim_frames_expected": self.frames_written,
        }))
        return ToolResult(text="ok", image_b64=None, is_error=False)


# --- CaptureSettings ---------------------------------------------------------

def test_video_max_frames_default():
    assert CaptureSettings().video_max_frames == 480


def test_video_max_frames_from_raw():
    assert CaptureSettings.from_raw({"video_max_frames": 60}).video_max_frames == 60


# --- source injection --------------------------------------------------------

def test_build_capture_source_stills_marks_video_false(tmp_path):
    src = build_capture_source(CaptureSettings(), RunDir(tmp_path, "s"))
    assert "'video_mode': False" in src


def test_build_capture_source_video_injects_anim_params(tmp_path):
    src = build_capture_source(CaptureSettings(), RunDir(tmp_path, "v"),
                               video_mode=True, anim_frames=12, anim_fps=30)
    assert "'video_mode': True" in src
    assert "'anim_frames': 12" in src
    assert "'anim_fps': 30" in src


def test_video_quality_defaults_are_widescreen_preview(tmp_path):
    settings = CaptureSettings()
    assert (settings.video_width, settings.video_height, settings.video_samples) == (1024, 576, 32)
    src = build_capture_source(settings, RunDir(tmp_path, "q"), video_mode=True,
                               anim_frames=12, anim_fps=24)
    assert "'video_width': 1024" in src
    assert "'video_height': 576" in src
    assert "'video_samples': 32" in src


def test_video_quality_from_raw():
    s = CaptureSettings.from_raw({"video_width": 1280, "video_height": 720,
                                  "video_samples": 16, "video_frame_timeout_s": 5})
    assert (s.video_width, s.video_height, s.video_samples, s.video_frame_timeout_s) == (1280, 720, 16, 5)


def test_capture_timeout_grows_with_animation_frames():
    from blenderbench.capture import capture_timeout_s
    settings = CaptureSettings()
    # 192 frames at the 15 s allowance -> 48 min on top of a 30 min base.
    assert capture_timeout_s(settings, _video_task(frames=192), 1800) == 1800 + 192 * 15
    stills = Task(id="s", title="S", category="modeling", difficulty=1,
                  capture="stills", prompt="p")
    assert capture_timeout_s(settings, stills, 1800) == 1800


# --- encode_webm -------------------------------------------------------------

def test_encode_webm_missing_ffmpeg(tmp_path, monkeypatch):
    monkeypatch.setattr(shutil, "which", lambda _: None)
    err = encode_webm(tmp_path, tmp_path / "out.webm", 24)
    assert err is not None and "ffmpeg" in err.lower()


@needs_ffmpeg
def test_encode_webm_produces_playable_file(tmp_path):
    frames = tmp_path / "anim"
    frames.mkdir()
    for i in range(1, 7):
        _write_png(frames / f"frame_{i:04d}.png")
    out = tmp_path / "animation.webm"
    err = encode_webm(frames, out, 24)
    assert err is None, err
    assert out.exists() and out.stat().st_size > 0


# --- capture_run video path --------------------------------------------------

@needs_ffmpeg
async def test_capture_run_video_success(tmp_path):
    run_dir = RunDir(tmp_path, "vid-ok")
    mcp = _VideoMCP(run_dir, frames_written=6, real_png=True)
    res = await capture_run(run_dir=run_dir, mcp=mcp,
                            settings=CaptureSettings(), task=_video_task(frames=6, fps=24))
    m = res.to_metrics()
    assert m["ok"] is True, m["error"]
    assert m["video"] == "renders/animation.webm"
    assert m["video_frames_rendered"] == 6
    assert m["video_frames_expected"] == 6
    assert m["video_fps"] == 24
    assert (run_dir.path / "renders" / "animation.webm").stat().st_size > 0
    assert (run_dir.path / "renders" / "animation.mp4").stat().st_size > 0  # the .mp4 twin, from the same frames
    # animation tasks still emit the standard stills artifacts
    assert m["hero"] == "renders/hero.png"
    assert m["glb"] is None  # a scene task exports no GLB (outputs.outputs_for): judged on its splat
    assert m["glb_note"] == GLB_NOT_EXPORTED_NOTE
    assert len(m["turntable"]) == 4


async def test_capture_run_video_clamps_to_max_frames(tmp_path):
    run_dir = RunDir(tmp_path, "vid-clamp")
    # Blender "renders" 0 frames here so we don't need a real encode — we only
    # assert the clamp reached the injected code + the expected count.
    mcp = _VideoMCP(run_dir, frames_written=0)
    settings = CaptureSettings(video_max_frames=5)
    res = await capture_run(mcp, run_dir, settings, _video_task(frames=1000, fps=24))
    assert "'anim_frames': 5" in mcp.last_code
    assert res.video_frames_expected == 5


async def test_capture_run_video_no_frames_not_ok(tmp_path):
    run_dir = RunDir(tmp_path, "vid-none")
    mcp = _VideoMCP(run_dir, frames_written=0)
    res = await capture_run(mcp, run_dir, CaptureSettings(), _video_task(frames=6))
    m = res.to_metrics()
    assert m["ok"] is False
    assert m["video"] is None
    assert m["error"] is not None


async def test_capture_run_video_encode_failure_keeps_frames(tmp_path, monkeypatch):
    import blenderbench.capture as cap
    monkeypatch.setattr(cap, "encode_webm", lambda *a, **k: "ffmpeg exploded")
    run_dir = RunDir(tmp_path, "vid-encfail")
    mcp = _VideoMCP(run_dir, frames_written=6)
    res = await capture_run(mcp, run_dir, CaptureSettings(), _video_task(frames=6))
    m = res.to_metrics()
    assert m["ok"] is False
    assert m["video"] is None
    assert "ffmpeg exploded" in m["error"]
    # frames are preserved on disk for debugging
    assert (run_dir.path / "renders" / "anim" / "frame_0001.png").exists()


async def test_capture_run_failed_webm_encode_drops_a_stale_mp4_twin(tmp_path, monkeypatch):
    import blenderbench.capture as cap
    monkeypatch.setattr(cap, "encode_webm", lambda *a, **k: "ffmpeg exploded")
    run_dir = RunDir(tmp_path, "vid-stale-mp4")
    renders = run_dir.path / "renders"
    renders.mkdir(parents=True, exist_ok=True)
    (renders / "animation.mp4").write_bytes(b"old film")
    mcp = _VideoMCP(run_dir, frames_written=6)
    await capture_run(mcp, run_dir, CaptureSettings(), _video_task(frames=6))
    assert not (renders / "animation.mp4").exists()


async def test_capture_run_stills_has_null_video_fields(tmp_path):
    """Stills mode (no task / non-video task) reports null/zero video fields."""
    run_dir = RunDir(tmp_path, "stills")

    class _StillsMCP(_VideoMCP):
        async def call_tool(self, name, arguments):
            self.last_code = arguments["code"]
            renders = self.run_dir.path / "renders"
            renders.mkdir(parents=True, exist_ok=True)
            (renders / "hero.png").write_bytes(b"PNG")
            for i in range(4):
                (renders / f"turn_{i:02d}.png").write_bytes(b"PNG")
            (self.run_dir.path / "scene.glb").write_bytes(b"glTF")
            (renders / "capture_result.json").write_text(_json.dumps({
                "camera": "model", "hero": True, "turntable": 4,
                "glb": True, "error": None}))
            return ToolResult(text="ok", image_b64=None, is_error=False)

    mcp = _StillsMCP(run_dir, 0)
    res = await capture_run(mcp, run_dir, CaptureSettings())
    m = res.to_metrics()
    assert m["ok"] is True
    assert m["video"] is None
    assert m["video_frames_rendered"] == 0
    assert m["video_frames_expected"] == 0
    assert m["video_fps"] == 0
    assert "'video_mode': False" in mcp.last_code
