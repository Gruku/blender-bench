# User intent: prove the orbit-video pipeline works against REAL headless Blender
# end to end — build a plane+subject scene, render a 6-frame orbit, and assert the
# floor is excluded, a playable webm is produced, the camera is model-seeded, and
# the source scene.blend is never mutated. First real exercise of orbit_video_bpy.
"""Orbit-video capture against REAL local Blender, fully headless (--background).

No API cost and no GUI window: a small --python builder constructs and saves the
fixture scene.blend, then render_orbit_video launches Blender itself. Run manually:

  $env:BLENDERBENCH_IT = "1"; uv run pytest tests/test_integration_orbit.py -v -s
"""
import hashlib
import json
import os
import subprocess
from dataclasses import replace
from pathlib import Path

import pytest

from blenderbench.config import load_config

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (drives real headless Blender)")

CONFIG = Path(__file__).resolve().parents[1] / "config.toml"

# A --python builder run inside Blender: an empty file, a 40x40 flat ground plane
# (flat-dominant → must be excluded from subject bounds), a compact 2m subject
# cube, authored materials/world/lights, and a perspective camera the orbit should
# seed from. Saved to --out; the orbit renderer opens it read-only.
_BUILD_SCENE = r'''
import argparse
import sys

import bpy

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
parser = argparse.ArgumentParser()
parser.add_argument("--out", required=True)
args = parser.parse_args(argv)

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

# 40x40 flat ground plane — the flat-dominant floor the orbit must drop.
bpy.ops.mesh.primitive_plane_add(size=40.0, location=(0.0, 0.0, 0.0))
ground = bpy.context.active_object
ground.name = "Ground"
gmat = bpy.data.materials.new("GroundMat")
gmat.use_nodes = True
ground.data.materials.append(gmat)

# Compact two-meter subject sitting on the ground.
bpy.ops.mesh.primitive_cube_add(size=2.0, location=(0.0, 0.0, 1.0))
subject = bpy.context.active_object
subject.name = "Subject"
smat = bpy.data.materials.new("SubjectMat")
smat.use_nodes = True
bsdf = smat.node_tree.nodes.get("Principled BSDF")
if bsdf is not None:
    bsdf.inputs["Base Color"].default_value = (0.8, 0.3, 0.1, 1.0)
subject.data.materials.append(smat)

# Authored world.
world = bpy.data.worlds.new("BenchWorld")
world.use_nodes = True
bg = world.node_tree.nodes.get("Background")
if bg is not None:
    bg.inputs[0].default_value = (0.05, 0.06, 0.08, 1.0)
scene.world = world

# Authored lights (an area key + a fill sun).
key_data = bpy.data.lights.new("Key", "AREA")
key_data.energy = 800.0
key = bpy.data.objects.new("Key", key_data)
scene.collection.objects.link(key)
key.location = (4.0, -4.0, 6.0)
sun_data = bpy.data.lights.new("Fill", "SUN")
sun_data.energy = 2.0
fill = bpy.data.objects.new("Fill", sun_data)
scene.collection.objects.link(fill)
fill.rotation_euler = (0.6, 0.1, 0.8)

# Perspective camera the orbit should seed azimuth/lens from.
cam_data = bpy.data.cameras.new("Cam")
cam_data.type = "PERSP"
cam_data.lens = 50.0
cam = bpy.data.objects.new("Cam", cam_data)
scene.collection.objects.link(cam)
cam.location = (9.0, -9.0, 5.0)
cam.rotation_euler = (1.1, 0.0, 0.78)
scene.camera = cam

bpy.ops.wm.save_as_mainfile(filepath=args.out)
'''


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _build_scene(blender_exe: Path, out: Path, builder: Path) -> None:
    builder.write_text(_BUILD_SCENE, encoding="utf-8")
    cmd = [
        str(blender_exe), "--factory-startup", "--background",
        "--python", str(builder), "--", "--out", str(out),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    assert proc.returncode == 0, (
        "scene builder failed:\n" + (proc.stderr or proc.stdout))
    assert out.is_file(), "builder did not write scene.blend"


def test_orbit_video_real_blender(tmp_path):
    from blenderbench.orbit_video import render_orbit_video

    config = load_config(CONFIG)
    assert config.blender_exe.is_file(), f"Blender missing: {config.blender_exe}"

    run_path = tmp_path / "it-orbit"
    run_path.mkdir()
    scene = run_path / "scene.blend"
    _build_scene(config.blender_exe, scene, tmp_path / "build_scene.py")

    before = _sha256(scene)

    settings = replace(
        config.capture, orbit_enabled=True,
        orbit_frames=6, orbit_resolution=128, orbit_samples=1)

    result = render_orbit_video(run_path, config.blender_exe, settings)

    assert result.status == "ok", result.error

    # The source scene.blend is opened read-only — its hash must be unchanged.
    assert _sha256(scene) == before, "scene.blend was mutated by the orbit render"

    # Camera framing was seeded from the authored perspective camera.
    assert result.camera == "model-seeded"

    # All six frames rendered into a playable, non-empty WebM.
    assert result.frames_rendered == 6
    assert result.frames_expected == 6
    video = run_path / "renders" / "orbit.webm"
    assert video.is_file() and video.stat().st_size > 0, "orbit.webm missing/empty"

    # The 40x40 floor was excluded from the framed subject bounds.
    report = json.loads(result.report.read_text(encoding="utf-8"))
    assert "Ground" in report["excluded"], report["excluded"]
    assert "Subject" not in report["excluded"], report["excluded"]
