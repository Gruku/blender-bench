"""User intent: frame PNGs are deleted only after a verified webm; failed or partial
encodes keep them, and prune-frames never touches anything but frame dirs.
"""
import json
import sys
from pathlib import Path

import pytest

from blenderbench import capture as cap
from blenderbench.artifacts import RunDir
from blenderbench.capture import CaptureSettings, run as capture_run
from blenderbench.cli import main
from blenderbench.prune_frames import prune_frames

from tests.test_capture_video import _VideoMCP, _video_task


def _fake_encode_ok(frames_dir, out_path, fps):
    out_path.write_bytes(b"webm")
    return None


async def test_verified_encode_removes_anim_frames(tmp_path, monkeypatch):
    monkeypatch.setattr(cap, "encode_webm", _fake_encode_ok)
    run_dir = RunDir(tmp_path, "ok")
    res = await capture_run(_VideoMCP(run_dir, 6), run_dir, CaptureSettings(),
                            _video_task(frames=6))
    assert res.video == "renders/animation.webm"
    renders = run_dir.path / "renders"
    assert not (renders / "anim").exists()
    assert (renders / "animation.webm").exists()
    assert (renders / "hero.png").exists() and (renders / "turn_00.png").exists()


async def test_failed_encode_keeps_frames(tmp_path, monkeypatch):
    monkeypatch.setattr(cap, "encode_webm", lambda *a, **k: "boom")
    run_dir = RunDir(tmp_path, "fail")
    await capture_run(_VideoMCP(run_dir, 6), run_dir, CaptureSettings(), _video_task(frames=6))
    assert (run_dir.path / "renders" / "anim" / "frame_0001.png").exists()


async def test_empty_webm_keeps_frames(tmp_path, monkeypatch):
    monkeypatch.setattr(cap, "encode_webm", lambda f, o, fps: o.write_bytes(b""))
    run_dir = RunDir(tmp_path, "empty")
    await capture_run(_VideoMCP(run_dir, 6), run_dir, CaptureSettings(), _video_task(frames=6))
    assert (run_dir.path / "renders" / "anim" / "frame_0001.png").exists()


async def test_partial_render_encodes_but_keeps_frames(tmp_path, monkeypatch):
    monkeypatch.setattr(cap, "encode_webm", _fake_encode_ok)
    run_dir = RunDir(tmp_path, "partial")
    res = await capture_run(_VideoMCP(run_dir, 4), run_dir, CaptureSettings(),
                            _video_task(frames=6))
    assert res.video == "renders/animation.webm"
    assert "4/6" in res.error
    assert (run_dir.path / "renders" / "anim" / "frame_0001.png").exists()


# --- prune-frames -----------------------------------------------------------

def _make_run(root: Path, name: str, *, webm=True, referenced=True, sweep=True):
    run = root / name
    r = run / "renders"
    (r / "anim").mkdir(parents=True)
    (r / "anim" / "frame_0001.png").write_bytes(b"x" * 100)
    (r / "hero.png").write_bytes(b"h")
    (r / "turn_00.png").write_bytes(b"t")
    cap_meta = {"sweeps": []}
    if webm:
        (r / "animation.webm").write_bytes(b"w")
    if referenced:
        cap_meta["video"] = "renders/animation.webm"
    if sweep:
        (r / "sweep_floors").mkdir()
        (r / "sweep_floors" / "frame_0001.png").write_bytes(b"y" * 50)
        (r / "sweep_floors.webm").write_bytes(b"w")
        cap_meta["sweeps"].append({"video": "renders/sweep_floors.webm"})
    (run / "metrics.json").write_text(json.dumps({"capture": cap_meta}))
    return run


def test_prune_dry_run_deletes_nothing(tmp_path):
    run = _make_run(tmp_path, "a")
    rep = prune_frames(tmp_path, dry_run=True)
    assert rep.total_bytes == 150 and len(rep.entries) == 2
    assert (run / "renders" / "anim" / "frame_0001.png").exists()
    assert (run / "renders" / "sweep_floors").exists()


def test_prune_removes_only_verified_frame_dirs(tmp_path):
    ok = _make_run(tmp_path, "ok")
    no_webm = _make_run(tmp_path, "nowebm", webm=False, sweep=False)
    unref = _make_run(tmp_path, "unref", referenced=False, sweep=False)
    prune_frames(tmp_path, dry_run=False)
    assert not (ok / "renders" / "anim").exists()
    assert not (ok / "renders" / "sweep_floors").exists()
    assert (ok / "renders" / "hero.png").exists() and (ok / "renders" / "turn_00.png").exists()
    assert (ok / "renders" / "animation.webm").exists()
    assert (no_webm / "renders" / "anim").exists()
    assert (unref / "renders" / "anim").exists()


def test_prune_zero_byte_webm_keeps_frames(tmp_path):
    run = _make_run(tmp_path, "z", sweep=False)
    (run / "renders" / "animation.webm").write_bytes(b"")
    prune_frames(tmp_path, dry_run=False)
    assert (run / "renders" / "anim").exists()


def test_prune_archive_only_when_asked(tmp_path):
    _make_run(tmp_path / "_archive", "old", sweep=False)
    assert prune_frames(tmp_path).entries == []
    assert len(prune_frames(tmp_path, include_archive=True).entries) == 1


def test_cli_prune_frames_dry_run(tmp_path, capsys):
    run = _make_run(tmp_path, "a", sweep=False)
    assert main(["prune-frames", str(tmp_path), "--dry-run"]) == 0
    assert "[dry run]" in capsys.readouterr().out
    assert (run / "renders" / "anim").exists()


async def test_sweep_frames_removed_only_when_complete(tmp_path, monkeypatch):
    from tests.test_capture_geonodes import _GeonodesMCP, _geonodes_task
    monkeypatch.setattr(cap, "encode_webm", _fake_encode_ok)
    run_dir = RunDir(tmp_path, "gn")
    mcp = _GeonodesMCP(run_dir, sweeps=[("Floors", "floors", 6, 6), ("Taper", "taper", 3, 6)])
    await capture_run(mcp, run_dir, CaptureSettings(), _geonodes_task(has_animation=False))
    renders = run_dir.path / "renders"
    assert not (renders / "sweep_floors").exists()
    assert (renders / "sweep_floors.webm").exists()
    assert (renders / "sweep_taper").exists()
