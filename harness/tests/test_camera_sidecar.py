"""User intent: lock the camera.json math (Blender Z-up -> glTF Y-up pose, sensor-fit
aware FOV, fallback framing) and the backfill skip/force rules, since the web viewer
trusts these numbers to line up with hero.png."""
import json
import math
from pathlib import Path
from types import SimpleNamespace

import blenderbench.camera_sidecar_backfill as bf
from blenderbench.camera_sidecar_backfill import backfill_run

_SRC = Path(bf.__file__).with_name("blender") / "camera_sidecar.py"
ns: dict = {}
exec(compile(_SRC.read_text(encoding="utf-8"), str(_SRC), "exec"), ns)


def rot_x(deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return [[1, 0, 0, 0], [0, c, -s, 0], [0, s, c, 0], [0, 0, 0, 1]]


def test_camera_looking_along_blender_plus_y_is_identity_in_gltf():
    # Blender camera at (0,-5,0), rot_x 90 looks +Y; in glTF that is -Z from (0,0,5).
    m = rot_x(90)
    m[1][3] = -5.0
    pos, q = ns["blender_world_to_gltf_pose"](m)
    assert [round(v, 6) for v in pos] == [0.0, 0.0, 5.0]
    assert [round(v, 6) for v in q] == [0.0, 0.0, 0.0, 1.0]


def test_camera_looking_down_blender_minus_z_points_down_in_gltf():
    pos, q = ns["blender_world_to_gltf_pose"](
        [[1, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 3], [0, 0, 0, 1]])
    assert pos == (1, 3, -2)
    x, y, z, w = q  # forward (-Z) rotated by q must be glTF -Y
    fwd = (-2 * (x * z + w * y), -2 * (y * z - w * x),
           -(1 - 2 * (x * x + y * y)))
    assert [round(v, 6) for v in fwd] == [0.0, -1.0, 0.0]


def test_vertical_fov_respects_sensor_fit():
    f = ns["vertical_fov_deg"]
    # 50mm / 36mm sensor, square: 39.6 deg both ways
    assert round(f(50, 36, 24, "AUTO", 100, 100), 2) == 39.6
    # landscape 2:1 horizontal fit narrows vertical fov
    assert f(50, 36, 24, "AUTO", 200, 100) < 39.6
    # explicit VERTICAL uses sensor_height
    assert round(f(50, 36, 24, "VERTICAL", 200, 100), 2) == round(
        math.degrees(2 * math.atan(24 / 100)), 2)
    # AUTO portrait uses sensor_width on the vertical axis
    assert round(f(50, 36, 24, "AUTO", 100, 200), 2) == round(
        math.degrees(2 * math.atan(36 / 100)), 2)


def test_fallback_pose_and_bbox():
    obj = SimpleNamespace(
        matrix_world=[[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
        bound_box=[(x, y, z) for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)])
    center, radius = ns["scene_bbox"]([obj])
    assert center == (0, 0, 0)
    assert abs(radius - math.sqrt(12) / 2) < 1e-9
    assert ns["scene_bbox"]([]) == ((0.0, 0.0, 0.0), 1.0)
    loc = ns["fallback_pose"](center, radius)
    d = radius * 3
    assert abs(loc[1] + d * math.cos(math.radians(25))) < 1e-9
    assert abs(loc[2] - d * math.sin(math.radians(25))) < 1e-9


def _fake_run(tmp_path, with_json=False):
    run = tmp_path / "r1"
    (run / "renders").mkdir(parents=True)
    png = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + (64).to_bytes(4, "big") * 2
    (run / "renders" / "hero.png").write_bytes(png)
    (run / "renders" / "capture_result.json").write_text('{"camera": "fallback"}')
    (run / "scene.blend").write_bytes(b"x")
    if with_json:
        (run / "renders" / "camera.json").write_text('{"old": true}')
    return run


def test_backfill_skips_existing_unless_force(tmp_path, monkeypatch):
    run = _fake_run(tmp_path, with_json=True)
    calls = []

    def fake_run(cmd, **kw):
        calls.append(cmd)
        Path(cmd[cmd.index("--out") + 1]).write_text('{"new": true}')
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(bf.subprocess, "run", fake_run)
    assert backfill_run(run, Path("blender")).status == "skipped"
    assert not calls
    res = backfill_run(run, Path("blender"), force=True)
    assert res.status == "written" and res.source == "fallback"
    assert json.loads((run / "renders" / "camera.json").read_text()) == {"new": True}
    assert "64x64" in calls[0]


def test_backfill_failure_leaves_no_file(tmp_path, monkeypatch):
    run = _fake_run(tmp_path)
    monkeypatch.setattr(bf.subprocess, "run", lambda *a, **k: SimpleNamespace(
        returncode=1, stdout="", stderr="boom"))
    assert backfill_run(run, Path("blender")).status == "failed"
    assert not (run / "renders" / "camera.json").exists()


def test_backfill_evaluates_video_runs_at_the_held_final_frame(tmp_path, monkeypatch):
    run = _fake_run(tmp_path)
    (run / "renders" / "capture_result.json").write_text(
        '{"camera": "model", "anim_frames_expected": 48}')
    calls = []

    def fake_run(cmd, **kw):
        calls.append(cmd)
        Path(cmd[cmd.index("--out") + 1]).write_text("{}")
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(bf.subprocess, "run", fake_run)
    assert backfill_run(run, Path("blender")).status == "written"
    assert calls[0][calls[0].index("--frame") + 1] == "48"
    (run / "renders" / "camera.json").unlink()
    (run / "renders" / "capture_result.json").write_text('{"camera": "model"}')
    backfill_run(run, Path("blender"))
    assert "--frame" not in calls[1]
