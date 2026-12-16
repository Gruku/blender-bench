"""Unit tests for geonodes showcase capture: node-tree screenshot, parameter
sweep videos, and the main-video gating that depends on task.has_animation.

No Blender: the mcp call is mocked and the sidecar + fabricated frame PNGs
(node-tree + per-sweep dirs) drive the encode/verification path. Encode tests
that shell out to real ffmpeg are guarded by HAS_FFMPEG.
"""
import json as _json
import shutil
import struct
import zlib

import pytest

from blenderbench.artifacts import RunDir
from blenderbench.capture import CaptureSettings, build_capture_source, run as capture_run
from blenderbench.mcp_client import ToolResult
from blenderbench.tasks import Task

HAS_FFMPEG = shutil.which("ffmpeg") is not None
needs_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not on PATH")


def _write_png(path, w=4, h=4, color=(90, 120, 150)):
    raw = b"".join(b"\x00" + bytes(color) * w for _ in range(h))

    def chunk(typ, data):
        body = typ + data
        return struct.pack(">I", len(data)) + body + struct.pack(
            ">I", zlib.crc32(body) & 0xFFFFFFFF)

    path.write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b""))


def _geonodes_task(params=("Floors", "Taper"), has_animation=False,
                   frames=120, fps=24):
    return Task(id="tower", title="Tower", category="geonodes", difficulty=4,
                capture="geonodes", prompt="tower", geonodes_params=tuple(params),
                has_animation=has_animation, anim_frames=frames, anim_fps=fps)


class _GeonodesMCP:
    """Fakes Blender for geonodes mode: writes hero/turntable/glb, an optional
    nodetree.png, per-sweep frame dirs, and a sidecar describing them."""

    def __init__(self, run_dir, *, sweeps, node_tree=True, main_frames=0,
                 real_png=False, node_tree_note=None):
        # sweeps: list of (param, slug, frames_to_write, frames_expected)
        self.run_dir = run_dir
        self.sweeps = sweeps
        self.node_tree = node_tree
        self.main_frames = main_frames
        self.real_png = real_png
        self.node_tree_note = node_tree_note
        self.last_code = None

    def _png(self, path):
        if self.real_png:
            _write_png(path)
        else:
            path.write_bytes(b"PNG")

    async def call_tool(self, name, arguments):
        self.last_code = arguments["code"]
        renders = self.run_dir.path / "renders"
        renders.mkdir(parents=True, exist_ok=True)
        self._png(renders / "hero.png")
        for i in range(4):
            self._png(renders / f"turn_{i:02d}.png")
        (self.run_dir.path / "scene.glb").write_bytes(b"glTF")
        if self.node_tree:
            self._png(renders / "nodetree.png")
        for i in range(1, self.main_frames + 1):
            anim = renders / "anim"
            anim.mkdir(exist_ok=True)
            self._png(anim / f"frame_{i:04d}.png")
        sidecar_sweeps = []
        for param, slug, n_written, n_expected in self.sweeps:
            d = renders / f"sweep_{slug}"
            d.mkdir(exist_ok=True)
            for i in range(1, n_written + 1):
                self._png(d / f"frame_{i:04d}.png")
            sidecar_sweeps.append({"param": param, "slug": slug,
                                   "frames_rendered": n_written,
                                   "frames_expected": n_expected})
        (renders / "capture_result.json").write_text(_json.dumps({
            "camera": "model", "hero": True, "turntable": 4, "glb": True,
            "error": None, "node_tree": self.node_tree,
            "node_tree_note": self.node_tree_note, "sweeps": sidecar_sweeps,
            "anim_frames_rendered": self.main_frames,
            "anim_frames_expected": self.main_frames,
        }))
        return ToolResult(text="ok", image_b64=None, is_error=False)


# --- source injection --------------------------------------------------------

def test_build_source_geonodes_injects_sweep_params(tmp_path):
    src = build_capture_source(
        CaptureSettings(), RunDir(tmp_path, "g"), geonodes_mode=True,
        sweep_params=("Floors", "Taper"), sweep_frames=48)
    assert "'geonodes_mode': True" in src
    assert "'sweep_params': ['Floors', 'Taper']" in src
    assert "'sweep_frames': 48" in src


def test_build_source_geonodes_no_main_video_when_static(tmp_path):
    # A static procedural rig should not request the 120-frame main animation.
    src = build_capture_source(
        CaptureSettings(), RunDir(tmp_path, "g2"), video_mode=False,
        geonodes_mode=True, sweep_params=("Floors",), sweep_frames=48)
    assert "'video_mode': False" in src


# --- main-video gating -------------------------------------------------------

@needs_ffmpeg
async def test_geonodes_static_ok_without_main_video(tmp_path):
    run_dir = RunDir(tmp_path, "gn-static")
    mcp = _GeonodesMCP(run_dir, real_png=True,
                       sweeps=[("Floors", "floors", 6, 6), ("Taper", "taper", 6, 6)])
    res = await capture_run(mcp, run_dir, CaptureSettings(),
                            _geonodes_task(has_animation=False))
    m = res.to_metrics()
    assert m["ok"] is True, m["error"]
    assert m["video"] is None          # no main animation for a static rig
    assert m["video_frames_expected"] == 0
    assert "'video_mode': False" in mcp.last_code


async def test_geonodes_animated_requires_main_video(tmp_path):
    # has_animation=True but Blender rendered 0 main frames → not ok.
    run_dir = RunDir(tmp_path, "gn-anim-missing")
    mcp = _GeonodesMCP(run_dir, main_frames=0, sweeps=[])
    res = await capture_run(mcp, run_dir, CaptureSettings(),
                            _geonodes_task(has_animation=True, frames=6))
    m = res.to_metrics()
    assert m["ok"] is False
    assert m["video"] is None
    assert "'video_mode': True" in mcp.last_code


# --- node-tree screenshot ----------------------------------------------------

async def test_node_tree_metric_populated(tmp_path):
    run_dir = RunDir(tmp_path, "gn-nt")
    mcp = _GeonodesMCP(run_dir, node_tree=True, sweeps=[])
    res = await capture_run(mcp, run_dir, CaptureSettings(), _geonodes_task(params=()))
    m = res.to_metrics()
    assert m["node_tree"] == "renders/nodetree.png"


async def test_node_tree_null_when_missing_does_not_fail(tmp_path):
    run_dir = RunDir(tmp_path, "gn-nont")
    mcp = _GeonodesMCP(run_dir, node_tree=False, sweeps=[],
                       node_tree_note="no window (headless)")
    res = await capture_run(mcp, run_dir, CaptureSettings(), _geonodes_task(params=()))
    m = res.to_metrics()
    assert m["node_tree"] is None
    assert m["ok"] is True             # screenshot is best-effort, never fatal


# --- parameter sweeps --------------------------------------------------------

@needs_ffmpeg
async def test_sweeps_encoded_and_reported(tmp_path):
    run_dir = RunDir(tmp_path, "gn-sweeps")
    mcp = _GeonodesMCP(run_dir, real_png=True,
                       sweeps=[("Floors", "floors", 8, 8), ("Taper", "taper", 8, 8)])
    res = await capture_run(mcp, run_dir, CaptureSettings(), _geonodes_task())
    m = res.to_metrics()
    assert m["ok"] is True, m["error"]
    assert len(m["sweeps"]) == 2
    floors = next(s for s in m["sweeps"] if s["param"] == "Floors")
    assert floors["video"] == "renders/sweep_floors.webm"
    assert floors["frames_rendered"] == 8
    assert floors["frames_expected"] == 8
    assert (run_dir.path / "renders" / "sweep_floors.webm").stat().st_size > 0
    assert (run_dir.path / "renders" / "sweep_taper.webm").stat().st_size > 0


async def test_sweep_missing_param_reported_not_fatal(tmp_path):
    # Blender couldn't find the socket → 0 frames, 0 expected, video null.
    run_dir = RunDir(tmp_path, "gn-badsweep")
    mcp = _GeonodesMCP(run_dir, sweeps=[("Ghost", "ghost", 0, 0)])
    res = await capture_run(mcp, run_dir, CaptureSettings(),
                            _geonodes_task(params=("Ghost",)))
    m = res.to_metrics()
    assert m["ok"] is True             # a failed sweep never fails capture
    assert len(m["sweeps"]) == 1
    assert m["sweeps"][0]["param"] == "Ghost"
    assert m["sweeps"][0]["video"] is None
    assert m["sweeps"][0]["frames_rendered"] == 0


async def test_non_geonodes_has_empty_sweeps(tmp_path):
    from blenderbench.capture import run as _run

    class _StillsMCP:
        def __init__(self, run_dir):
            self.run_dir = run_dir

        async def call_tool(self, name, arguments):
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

    run_dir = RunDir(tmp_path, "stills-gn")
    res = await _run(_StillsMCP(run_dir), run_dir, CaptureSettings())
    m = res.to_metrics()
    assert m["sweeps"] == []
    assert m["node_tree"] is None
