# User intent: prove the orbit-video wrapper launches Blender safely, publishes
# renders/orbit.webm + orbit-video.json atomically, and never corrupts an
# existing known-good orbit on a failed regeneration.
import json
import subprocess
from dataclasses import replace as dataclass_replace
from pathlib import Path

import pytest

from blenderbench.capture import CaptureSettings
from blenderbench.orbit_video import OrbitVideoResult, render_orbit_video


def _settings(**over) -> CaptureSettings:
    base = dataclass_replace(
        CaptureSettings(),
        orbit_frames=6, orbit_fps=3, orbit_resolution=128,
        orbit_samples=2, orbit_margin=1.2, orbit_timeout_s=30,
    )
    return dataclass_replace(base, **over) if over else base


def _env(tmp_path: Path):
    run = tmp_path / "demo__model__r1__stamp"
    (run / "renders").mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"blend")
    blender = tmp_path / "blender.exe"
    blender.write_bytes(b"exe")
    return run, blender


def _ok_report(command, frames: int, *, status="ok"):
    """Fake bpy side: write `frames` PNGs into --work-dir and an ok report."""
    work = Path(command[command.index("--work-dir") + 1])
    report = Path(command[command.index("--report") + 1])
    work.mkdir(parents=True, exist_ok=True)
    if status == "ok":
        for i in range(1, frames + 1):
            (work / f"frame_{i:04d}.png").write_bytes(b"PNGDATA")
    report.write_text(json.dumps({
        "schema_version": 1, "status": status,
        "frames_expected": frames, "frames_rendered": frames,
        "resolution": 128, "samples": 2, "engine": "CYCLES",
        "camera": "model-seeded", "projection": "perspective",
        "subject_center": [0.0, 0.0, 0.0], "subject_radius": 1.0,
        "elevation_deg": 20.0, "distance": 4.0, "excluded": [],
        "lighting": "authored", "blender_version": "5.1.0",
    }), encoding="utf-8")


def _fake_encode(module, monkeypatch, *, error=None):
    def fake(frames_dir, out_path, fps):
        if error is None:
            Path(out_path).write_bytes(b"WEBMDATA")
        return error
    monkeypatch.setattr(module + ".encode_webm", fake)
    monkeypatch.setattr(module + ".encode_mp4", _fake_mp4)


def _fake_mp4(frames_dir, out_path, fps):
    Path(out_path).write_bytes(b"MP4DATA")
    return None


def test_launch_command_shape(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)
    seen = {}

    def fake_run(command, **_kw):
        seen["cmd"] = command
        _ok_report(command, 6)
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    _fake_encode("blenderbench.orbit_video", monkeypatch)
    render_orbit_video(run, blender, _settings())

    cmd = seen["cmd"]
    assert cmd[0] == str(blender)
    assert cmd[1] == "--factory-startup"
    assert cmd[2] == "--background"
    assert cmd[3] == str(run / "scene.blend")
    assert cmd[4] == "--python"
    assert cmd[5].endswith("orbit_video_bpy.py")
    assert cmd[6] == "--"


def test_success_publishes_atomically(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)

    def fake_run(command, **_kw):
        _ok_report(command, 6)
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    _fake_encode("blenderbench.orbit_video", monkeypatch)
    result = render_orbit_video(run, blender, _settings())

    assert result.status == "ok"
    assert result.ok
    assert result.video == "renders/orbit.webm"
    assert result.frames_rendered == 6
    assert result.frames_expected == 6
    assert result.fps == 3
    assert result.camera == "model-seeded"
    assert (run / "renders" / "orbit.webm").read_bytes() == b"WEBMDATA"
    report = json.loads((run / "orbit-video.json").read_text(encoding="utf-8"))
    assert report["status"] == "ok"
    assert report["video"] == "renders/orbit.webm"
    assert report["fps"] == 3
    # temp work dir and tmp webm are gone
    assert not (run / ".orbit-work").exists()
    assert not (run / "renders" / "orbit.tmp.webm").exists()
    assert (run / "renders" / "orbit.mp4").read_bytes() == b"MP4DATA"


def test_failed_mp4_twin_never_fails_the_run_and_drops_a_stale_one(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)
    (run / "renders" / "orbit.mp4").write_bytes(b"STALE")

    def fake_run(command, **_kw):
        _ok_report(command, 6)
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    _fake_encode("blenderbench.orbit_video", monkeypatch)
    monkeypatch.setattr("blenderbench.orbit_video.encode_mp4", lambda f, o, fps: "x264 exploded")
    result = render_orbit_video(run, blender, _settings())

    assert result.status == "ok"
    assert (run / "renders" / "orbit.webm").read_bytes() == b"WEBMDATA"
    assert not (run / "renders" / "orbit.mp4").exists()


def test_timeout_fails_and_cleans_temp(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)

    def fake_run(command, **_kw):
        raise subprocess.TimeoutExpired(command, 30)

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    result = render_orbit_video(run, blender, _settings())

    assert result.status == "failed"
    assert "timed out" in (result.error or "")
    assert not (run / "renders" / "orbit.webm").exists()
    assert not (run / ".orbit-work").exists()
    assert not (run / "renders" / "orbit.tmp.webm").exists()


def test_invalid_settings_rejected_before_launch(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)
    monkeypatch.setattr(
        "blenderbench.orbit_video.subprocess.run",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not launch")),
    )
    result = render_orbit_video(run, blender, _settings(orbit_frames=1))
    assert result.status == "failed"
    assert "orbit_frames" in (result.error or "")


@pytest.mark.parametrize("bad_timeout", [0, -5, float("nan"), float("inf")])
def test_nonpositive_timeout_rejected_before_launch(tmp_path, monkeypatch, bad_timeout):
    run, blender = _env(tmp_path)
    monkeypatch.setattr(
        "blenderbench.orbit_video.subprocess.run",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not launch")),
    )
    result = render_orbit_video(run, blender, _settings(), timeout_s=bad_timeout)
    assert result.status == "failed"
    assert "timeout" in (result.error or "").lower()
    # no scratch dir created — rejected before any filesystem work
    assert not (run / ".orbit-work").exists()


def test_incomplete_frames_fail(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)

    def fake_run(command, **_kw):
        # bpy claims ok but writes one fewer frame than expected
        work = Path(command[command.index("--work-dir") + 1])
        report = Path(command[command.index("--report") + 1])
        work.mkdir(parents=True, exist_ok=True)
        for i in range(1, 6):  # 5, expected 6
            (work / f"frame_{i:04d}.png").write_bytes(b"PNGDATA")
        report.write_text(json.dumps({"status": "ok", "frames_expected": 6}),
                          encoding="utf-8")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    _fake_encode("blenderbench.orbit_video", monkeypatch)
    result = render_orbit_video(run, blender, _settings())

    assert result.status == "failed"
    assert not (run / "renders" / "orbit.webm").exists()


def test_empty_frame_fails(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)

    def fake_run(command, **_kw):
        work = Path(command[command.index("--work-dir") + 1])
        report = Path(command[command.index("--report") + 1])
        work.mkdir(parents=True, exist_ok=True)
        for i in range(1, 6):
            (work / f"frame_{i:04d}.png").write_bytes(b"PNGDATA")
        (work / "frame_0006.png").write_bytes(b"")  # zero-byte
        report.write_text(json.dumps({"status": "ok"}), encoding="utf-8")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    _fake_encode("blenderbench.orbit_video", monkeypatch)
    result = render_orbit_video(run, blender, _settings())
    assert result.status == "failed"
    assert not (run / "renders" / "orbit.webm").exists()


def test_ffmpeg_failure_nonfatal(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)

    def fake_run(command, **_kw):
        _ok_report(command, 6)
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    _fake_encode("blenderbench.orbit_video", monkeypatch, error="ffmpeg exploded")
    result = render_orbit_video(run, blender, _settings())

    assert result.status == "failed"
    assert "ffmpeg" in (result.error or "")
    assert not (run / "renders" / "orbit.webm").exists()
    assert not (run / "renders" / "orbit.tmp.webm").exists()


def test_garbage_report_fails(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)

    def fake_run(command, **_kw):
        work = Path(command[command.index("--work-dir") + 1])
        report = Path(command[command.index("--report") + 1])
        work.mkdir(parents=True, exist_ok=True)
        for i in range(1, 7):
            (work / f"frame_{i:04d}.png").write_bytes(b"PNGDATA")
        report.write_text("}{ not json", encoding="utf-8")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    _fake_encode("blenderbench.orbit_video", monkeypatch)
    result = render_orbit_video(run, blender, _settings())
    assert result.status == "failed"
    assert not (run / "renders" / "orbit.webm").exists()


def test_nonzero_exit_fails(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)
    monkeypatch.setattr(
        "blenderbench.orbit_video.subprocess.run",
        lambda command, **k: subprocess.CompletedProcess(command, 1, "", "boom"),
    )
    result = render_orbit_video(run, blender, _settings())
    assert result.status == "failed"
    assert "boom" in (result.error or "")


def test_not_needed_publishes_report_only(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)

    def fake_run(command, **_kw):
        _ok_report(command, 0, status="not_needed")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    _fake_encode("blenderbench.orbit_video", monkeypatch)
    result = render_orbit_video(run, blender, _settings())

    assert result.status == "not_needed"
    assert result.video is None
    assert not (run / "renders" / "orbit.webm").exists()
    assert (run / "orbit-video.json").exists()
    assert not (run / ".orbit-work").exists()


def test_disabled_skips_launch(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)
    monkeypatch.setattr(
        "blenderbench.orbit_video.subprocess.run",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not launch")),
    )
    result = render_orbit_video(run, blender, _settings(orbit_enabled=False))
    assert result.status == "disabled"


def test_previous_good_survives_failed_regen(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)
    good_webm = b"GOOD-WEBM-BYTES"
    good_report = json.dumps({"status": "ok", "video": "renders/orbit.webm"})
    (run / "renders" / "orbit.webm").write_bytes(good_webm)
    (run / "orbit-video.json").write_text(good_report, encoding="utf-8")

    def fake_run(command, **_kw):
        # a broken regeneration: nonzero exit
        return subprocess.CompletedProcess(command, 1, "", "regen failed")

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    result = render_orbit_video(run, blender, _settings())

    assert result.status == "failed"
    assert (run / "renders" / "orbit.webm").read_bytes() == good_webm
    assert (run / "orbit-video.json").read_text(encoding="utf-8") == good_report


def test_missing_scene_blend_fails(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)
    (run / "scene.blend").unlink()
    monkeypatch.setattr(
        "blenderbench.orbit_video.subprocess.run",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not launch")),
    )
    result = render_orbit_video(run, blender, _settings())
    assert result.status == "failed"
    assert "scene.blend" in (result.error or "")


def test_to_metrics_shapes(tmp_path, monkeypatch):
    run, blender = _env(tmp_path)

    def fake_run(command, **_kw):
        _ok_report(command, 6)
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.orbit_video.subprocess.run", fake_run)
    _fake_encode("blenderbench.orbit_video", monkeypatch)
    ok = render_orbit_video(run, blender, _settings()).to_metrics()
    assert ok == {
        "status": "ok", "video": "renders/orbit.webm",
        "frames_rendered": 6, "frames_expected": 6, "fps": 3,
        "resolution": 128, "samples": 2, "camera": "model-seeded",
        "report": "orbit-video.json",
    }
    failed = OrbitVideoResult(status="failed", run_id="x",
                              error="Blender timed out after 600s").to_metrics()
    assert failed == {"status": "failed", "error": "Blender timed out after 600s"}
