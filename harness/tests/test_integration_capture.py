"""Capture against REAL local GUI Blender. No API cost — we build the scene
directly over MCP, then run capture. A Blender window WILL open.

Run manually:
  BLENDERBENCH_IT=1 uv run pytest tests/test_integration_capture.py -v -s
"""
import os
from pathlib import Path

import pytest

from blenderbench.artifacts import RunDir
from blenderbench.blender.launcher import BlenderInstance
from blenderbench.capture import CaptureSettings, run as capture_run
from blenderbench.config import load_config
from blenderbench.mcp_client import BlenderSession
from blenderbench.tasks import Task

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (opens real Blender GUI)")

CONFIG = Path(__file__).resolve().parents[1] / "config.toml"

_CUBE_AND_CAMERA = (
    "import bpy\n"
    "bpy.ops.mesh.primitive_cube_add(location=(0,0,0))\n"
    "cam_data = bpy.data.cameras.new('Cam')\n"
    "cam = bpy.data.objects.new('Cam', cam_data)\n"
    "bpy.context.scene.collection.objects.link(cam)\n"
    "cam.location = (6, -6, 4)\n"
    "cam.rotation_euler = (1.1, 0.0, 0.78)\n"
    "bpy.context.scene.camera = cam\n"
)

_DELETE_CAMERAS = (
    "import bpy\n"
    "for o in [o for o in bpy.data.objects if o.type == 'CAMERA']:\n"
    "    bpy.data.objects.remove(o, do_unlink=True)\n"
)

# A cube + camera with a short keyframed spin, so a real frame range exists.
_ANIMATED_CUBE = _CUBE_AND_CAMERA + (
    "cube = bpy.data.objects['Cube']\n"
    "bpy.context.scene.frame_start = 1\n"
    "bpy.context.scene.frame_end = 12\n"
    "cube.rotation_euler = (0, 0, 0)\n"
    "cube.keyframe_insert(data_path='rotation_euler', frame=1)\n"
    "cube.rotation_euler = (0, 0, 1.5)\n"
    "cube.keyframe_insert(data_path='rotation_euler', frame=12)\n"
)

# A real Geometry Nodes rig on a mesh, exposing a float group input "Scale"
# (range 0.5–2.0) that drives a cube's size — so the harness can sweep it.
_GEONODES_RIG = (
    "import bpy\n"
    "bpy.ops.mesh.primitive_plane_add()\n"
    "obj = bpy.context.active_object\n"
    "ng = bpy.data.node_groups.new('TowerGN', 'GeometryNodeTree')\n"
    "ng.interface.new_socket('Geometry', in_out='INPUT', socket_type='NodeSocketGeometry')\n"
    "ng.interface.new_socket('Geometry', in_out='OUTPUT', socket_type='NodeSocketGeometry')\n"
    "s = ng.interface.new_socket('Scale', in_out='INPUT', socket_type='NodeSocketFloat')\n"
    "s.default_value = 1.0\n"
    "s.min_value = 0.5\n"
    "s.max_value = 2.0\n"
    "nin = ng.nodes.new('NodeGroupInput')\n"
    "nout = ng.nodes.new('NodeGroupOutput')\n"
    "cube = ng.nodes.new('GeometryNodeMeshCube')\n"
    "tr = ng.nodes.new('GeometryNodeTransform')\n"
    "comb = ng.nodes.new('ShaderNodeCombineXYZ')\n"
    "ng.links.new(nin.outputs['Scale'], comb.inputs['X'])\n"
    "ng.links.new(nin.outputs['Scale'], comb.inputs['Y'])\n"
    "ng.links.new(nin.outputs['Scale'], comb.inputs['Z'])\n"
    "ng.links.new(cube.outputs['Mesh'], tr.inputs['Geometry'])\n"
    "ng.links.new(comb.outputs['Vector'], tr.inputs['Scale'])\n"
    "ng.links.new(tr.outputs['Geometry'], nout.inputs['Geometry'])\n"
    "m = obj.modifiers.new('GN', 'NODES')\n"
    "m.node_group = ng\n"
    "cam_data = bpy.data.cameras.new('Cam')\n"
    "cam = bpy.data.objects.new('Cam', cam_data)\n"
    "bpy.context.scene.collection.objects.link(cam)\n"
    "cam.location = (6, -6, 4)\n"
    "cam.rotation_euler = (1.1, 0.0, 0.78)\n"
    "bpy.context.scene.camera = cam\n"
)


async def test_capture_model_camera(tmp_path):
    config = load_config(CONFIG)
    blender = None
    try:
        blender = BlenderInstance(config.blender_exe, port=9876)
        blender.launch()
        assert blender.wait_ready(config.launch_timeout_s)
        run_dir = RunDir(tmp_path, "it-model")
        async with BlenderSession(config.mcp_command) as mcp:
            await mcp.call_tool("execute_blender_code", {"code": _CUBE_AND_CAMERA})
            res = await capture_run(mcp, run_dir, CaptureSettings())
        m = res.to_metrics()
        assert m["camera"] == "model", m["error"]
        assert m["model_set_camera"] is True
        assert (run_dir.path / "renders" / "hero.png").stat().st_size > 0
        for i in range(CaptureSettings().turntable_frames):
            assert (run_dir.path / "renders" / f"turn_{i:02d}.png").stat().st_size > 0
        assert (run_dir.path / "scene.glb").stat().st_size > 0
        assert m["ok"] is True
    finally:
        if blender is not None:
            blender.kill()


async def test_capture_neutral_ignores_model_camera(tmp_path):
    config = load_config(CONFIG)
    blender = None
    try:
        blender = BlenderInstance(config.blender_exe, port=9876)
        blender.launch()
        assert blender.wait_ready(config.launch_timeout_s)
        run_dir = RunDir(tmp_path, "it-neutral")
        settings = CaptureSettings(resolution=256, samples=8)
        async with BlenderSession(config.mcp_command) as mcp:
            await mcp.call_tool("execute_blender_code", {"code": _CUBE_AND_CAMERA})
            res = await capture_run(
                mcp, run_dir, settings, neutral_capture=True)
        m = res.to_metrics()
        assert m["ok"] is True, m["error"]
        assert m["neutral_capture"] is True
        assert m["camera"] == "fallback"
        assert m["model_set_camera"] is False
        assert (run_dir.path / "renders" / "hero.png").stat().st_size > 0
    finally:
        if blender is not None:
            blender.kill()


async def test_capture_fallback_camera(tmp_path):
    config = load_config(CONFIG)
    blender = None
    try:
        blender = BlenderInstance(config.blender_exe, port=9876)
        blender.launch()
        assert blender.wait_ready(config.launch_timeout_s)
        run_dir = RunDir(tmp_path, "it-fallback")
        async with BlenderSession(config.mcp_command) as mcp:
            await mcp.call_tool("execute_blender_code", {"code": _CUBE_AND_CAMERA})
            await mcp.call_tool("execute_blender_code", {"code": _DELETE_CAMERAS})
            res = await capture_run(mcp, run_dir, CaptureSettings())
        m = res.to_metrics()
        assert m["camera"] == "fallback", m["error"]
        assert m["model_set_camera"] is False
        assert (run_dir.path / "renders" / "hero.png").stat().st_size > 0
        assert m["ok"] is True
    finally:
        if blender is not None:
            blender.kill()


async def test_capture_video_mode(tmp_path):
    """Small (12 frames, low-res) real animation capture → a playable webm plus
    the standard stills artifacts. Requires ffmpeg on PATH."""
    config = load_config(CONFIG)
    task = Task(id="it-anim", title="IT anim", category="animation",
                difficulty=2, capture="video", prompt="spin",
                anim_frames=12, anim_fps=24)
    blender = None
    try:
        blender = BlenderInstance(config.blender_exe, port=9876)
        blender.launch()
        assert blender.wait_ready(config.launch_timeout_s)
        run_dir = RunDir(tmp_path, "it-video")
        settings = CaptureSettings(resolution=256, samples=8)
        async with BlenderSession(config.mcp_command) as mcp:
            await mcp.call_tool("execute_blender_code", {"code": _ANIMATED_CUBE})
            res = await capture_run(mcp, run_dir, settings, task)
        m = res.to_metrics()
        assert m["ok"] is True, m["error"]
        assert m["video"] == "renders/animation.webm"
        assert m["video_frames_rendered"] == 12
        assert m["video_frames_expected"] == 12
        assert m["video_fps"] == 24
        assert (run_dir.path / "renders" / "animation.webm").stat().st_size > 0
        # frames on disk + standard stills artifacts still produced
        anim = run_dir.path / "renders" / "anim"
        assert len(list(anim.glob("frame_*.png"))) == 12
        assert (run_dir.path / "renders" / "hero.png").stat().st_size > 0
        assert (run_dir.path / "scene.glb").stat().st_size > 0
    finally:
        if blender is not None:
            blender.kill()


async def test_capture_geonodes_sweep(tmp_path):
    """Real GN rig with one exposed float input → a parameter-sweep webm plus
    the standard stills. Static rig (no animation key) => no main animation.webm.
    The node-tree screenshot is best-effort, so tolerate it being null."""
    config = load_config(CONFIG)
    task = Task(id="it-gn", title="IT geonodes", category="geonodes",
                difficulty=4, capture="geonodes", prompt="tower",
                geonodes_params=("Scale",), has_animation=False)
    blender = None
    try:
        blender = BlenderInstance(config.blender_exe, port=9876)
        blender.launch()
        assert blender.wait_ready(config.launch_timeout_s)
        run_dir = RunDir(tmp_path, "it-geonodes")
        settings = CaptureSettings(resolution=256, samples=8)
        async with BlenderSession(config.mcp_command) as mcp:
            await mcp.call_tool("execute_blender_code", {"code": _GEONODES_RIG})
            res = await capture_run(mcp, run_dir, settings, task)
        m = res.to_metrics()
        assert m["ok"] is True, m["error"]
        assert m["video"] is None                       # static rig, no main video
        # one sweep for "Scale", encoded to a webm
        assert len(m["sweeps"]) == 1
        sweep = m["sweeps"][0]
        assert sweep["param"] == "Scale"
        assert sweep["video"] == "renders/sweep_scale.webm"
        assert sweep["frames_rendered"] > 0
        assert (run_dir.path / "renders" / "sweep_scale.webm").stat().st_size > 0
        # node-tree screenshot is best-effort — null OR a real file, never an error
        assert m["node_tree"] in (None, "renders/nodetree.png")
        # standard stills still produced
        assert (run_dir.path / "renders" / "hero.png").stat().st_size > 0
        assert (run_dir.path / "scene.glb").stat().st_size > 0
    finally:
        if blender is not None:
            blender.kill()
