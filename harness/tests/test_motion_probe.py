"""User intent: an animate variant whose model animated nothing (or only moved the camera) is flagged no_motion in its
capture sidecar so it never competes in a vote as a film; the comparison is pinned here without Blender, and one gated
headless Blender test checks the snapshot reads real scenes."""
import json
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace as NS

import pytest

from blenderbench.artifacts import RunDir
from blenderbench.blender import motion_probe as mp
from blenderbench.blender.capture_source import BUNDLED_MODULES, bundle_capture_source
from blenderbench.capture import CaptureSettings, run as capture_run
from blenderbench.config import load_config
from blenderbench.mcp_client import ToolResult
from tests.test_capture_video import _VideoMCP, _video_task

IDENTITY = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]


def _at(x):
    return [[1, 0, 0, x], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]


class _Verts:
    def __init__(self, coords):
        self.coords = coords

    def __len__(self):
        return len(self.coords)

    def foreach_get(self, name, buf):
        assert name == "co"
        for i, value in enumerate(v for point in self.coords for v in point):
            buf[i] = value


def _mesh_obj(name, x, coords, particles=None, parent=None):
    """A mesh object whose evaluated mesh has `coords` (a deformation changes them, a transform does not)."""
    evaluated = NS(to_mesh=lambda: NS(vertices=_Verts(coords)), to_mesh_clear=lambda: None,
                   particle_systems=[NS(particles=[NS(location=p) for p in ps]) for ps in (particles or [])])
    return NS(name=name, type="MESH", matrix_world=_at(x), hide_render=False, modifiers=[], parent=parent,
              data=NS(shape_keys=None), evaluated_get=lambda dg: evaluated)


def _camera(cam_x=0.0, parent=None):
    return NS(name="Cam", type="CAMERA", matrix_world=_at(cam_x), hide_render=False, modifiers=[], parent=parent,
              data=NS(lens=50.0, shift_x=0.0, shift_y=0.0, dof=NS(focus_distance=5.0, aperture_fstop=2.8)))


CUBE = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (0, 0, 1)]


def _scene(cube_x=0.0, cam_x=0.0, shape=0.0, light=1000.0, coords=CUBE, particles=None, instances=(), extra=()):
    cube = _mesh_obj("Cube", cube_x, coords, particles)
    cube.data = NS(shape_keys=NS(key_blocks=[NS(name="Smile", value=shape)]))
    lamp = NS(name="Sun", type="LIGHT", matrix_world=IDENTITY, hide_render=False, modifiers=[], parent=None,
              data=NS(energy=light, color=(1.0, 1.0, 1.0)))
    scene = NS(objects=[cube, _camera(cam_x), lamp, *extra], world=None)
    scene.depsgraph = NS(object_instances=[NS(is_instance=True, matrix_world=_at(x)) for x in instances])
    return scene


def _snap(scene, with_depsgraph=True):
    return mp.motion_snapshot(scene, (), scene.depsgraph if with_depsgraph else None)


def _verdict(*scenes):
    return mp.classify_motion([_snap(s) for s in scenes])


def test_static_scene_has_no_motion():
    v = _verdict(_scene(), _scene(), _scene())
    assert v["no_motion"] is True and v["camera_only"] is False and v["moving"] == []


def test_camera_only_motion():
    v = _verdict(_scene(cam_x=0), _scene(cam_x=2), _scene(cam_x=4))
    assert (v["no_motion"], v["camera_only"]) == (True, True)
    assert v["moving"] == ["cam:Cam"]


def test_a_moving_subject_is_motion():
    v = _verdict(_scene(cube_x=0), _scene(cube_x=1))
    assert (v["no_motion"], v["camera_only"]) == (False, False) and v["moving"] == ["obj:Cube"]


def test_motion_that_returns_to_the_start_is_still_seen_in_the_middle_samples():
    v = _verdict(_scene(cube_x=0), _scene(cube_x=1), _scene(cube_x=0))
    assert v["no_motion"] is False


@pytest.mark.parametrize("kw,key", [({"shape": 0.8}, "sk:Cube:Smile"), ({"light": 2000.0}, "light:Sun")])
def test_shape_keys_and_lights_count_as_motion(kw, key):
    v = _verdict(_scene(), _scene(**kw))
    assert v["no_motion"] is False and key in v["moving"]


# --- what the data probe alone is blind to: cloth, soft body, fluid, Wave/Ocean time, geometry nodes, particles ---

def test_a_deforming_mesh_with_a_still_transform_is_motion():
    """Cloth, soft body, fluid and time-driven modifiers change the evaluated vertices, not any transform."""
    bent = [(0, 0, 0), (1, 0, 0.4), (0, 1, 0.4), (0, 0, 1)]
    v = _verdict(_scene(), _scene(coords=bent))
    assert v["no_motion"] is False and "geo:Cube" in v["moving"]


def test_instances_that_move_are_motion():
    """Geometry-nodes instancing, simulation zones and instanced particles live only in the depsgraph's instances."""
    v = _verdict(_scene(instances=[0, 1]), _scene(instances=[0, 2]))
    assert v["no_motion"] is False and "inst" in v["moving"]
    assert _verdict(_scene(instances=[0, 1]), _scene(instances=[0, 1]))["no_motion"] is True


def test_particles_that_move_are_motion():
    v = _verdict(_scene(particles=[[(0, 0, 0), (1, 1, 1)]]), _scene(particles=[[(0, 0, 0), (1, 1, 2)]]))
    assert v["no_motion"] is False and "ps:Cube:0" in v["moving"]


def test_no_depsgraph_means_unknown_not_static():
    v = mp.classify_motion([_snap(_scene(), False), _snap(_scene(), False)])
    assert v["no_motion"] is None and v["camera_only"] is None and "geometry" in v["unknown"]


def test_a_capped_snapshot_is_unknown_not_static(monkeypatch):
    """The old cap silently dropped every object after ~2350: a busy static-looking scene must not be called static."""
    monkeypatch.setattr(mp, "MOTION_MAX_VALUES", 40)
    many = [NS(name=f"Part{i}", type="EMPTY", matrix_world=IDENTITY, hide_render=False, modifiers=[], parent=None, data=None) for i in range(10)]
    v = _verdict(_scene(extra=many), _scene(extra=many))
    assert v["no_motion"] is None and "capped" in v["unknown"]


def test_a_vertex_cap_is_unknown(monkeypatch):
    monkeypatch.setattr(mp, "MOTION_MAX_VERTS", 2)
    assert _verdict(_scene(), _scene())["no_motion"] is None


def test_an_instance_cap_is_unknown(monkeypatch):
    monkeypatch.setattr(mp, "MOTION_MAX_INSTANCES", 2)
    assert _verdict(_scene(instances=[0, 1, 2]), _scene(instances=[0, 1, 2]))["no_motion"] is None


def test_seeing_a_subject_move_is_proof_even_when_capped(monkeypatch):
    monkeypatch.setattr(mp, "MOTION_MAX_VERTS", 2)
    assert _verdict(_scene(cube_x=0), _scene(cube_x=1))["no_motion"] is False


def test_an_object_type_the_probe_cannot_read_is_unknown():
    hair = NS(name="Hair", type="CURVES", matrix_world=IDENTITY, hide_render=False, modifiers=[], parent=None, data=None)
    assert _verdict(_scene(extra=[hair]), _scene(extra=[hair]))["no_motion"] is None
    hidden = NS(**{**hair.__dict__, "hide_render": True})
    assert _verdict(_scene(extra=[hidden]), _scene(extra=[hidden]))["no_motion"] is True


def test_an_object_whose_evaluation_fails_is_unknown():
    broken = _mesh_obj("Broken", 0, CUBE)
    broken.evaluated_get = lambda dg: (_ for _ in ()).throw(RuntimeError("no depsgraph"))
    assert _verdict(_scene(extra=[broken]), _scene(extra=[broken]))["no_motion"] is None


# --- shader and world nodes: Value / RGB nodes keep their number on an output, and node groups hide their own interior ---

def _node_scene(value, inner_value=None, loop=False):
    inner = NS(nodes=[NS(name="Inner", inputs=[NS(default_value=inner_value if inner_value is not None else 0.0)], outputs=[])])
    group = NS(name="Group", inputs=[], outputs=[], node_tree=inner)
    if loop:
        inner.nodes.append(NS(name="Back", inputs=[], outputs=[], node_tree=inner))  # a group that contains itself
    tree = NS(nodes=[NS(name="Value", inputs=[], outputs=[NS(default_value=value)]), group])
    scene = _scene()
    return scene, NS(name="Glow", node_tree=tree)


def _node_snap(value, inner_value=None, loop=False):
    scene, material = _node_scene(value, inner_value, loop)
    return mp.motion_snapshot(scene, [material], scene.depsgraph)


def test_a_value_node_output_that_changes_is_motion():
    v = mp.classify_motion([_node_snap(0.0), _node_snap(1.0)])
    assert v["no_motion"] is False and "node:Glow:Value:out0" in v["moving"]
    assert mp.classify_motion([_node_snap(0.5), _node_snap(0.5)])["no_motion"] is True


def test_a_node_group_interior_that_changes_is_motion_and_a_self_containing_group_terminates():
    v = mp.classify_motion([_node_snap(0.0, 0.0), _node_snap(0.0, 2.0)])
    assert v["no_motion"] is False and "node:Glow:Group:Inner:0" in v["moving"]
    assert mp.classify_motion([_node_snap(0.0, 1.0, loop=True), _node_snap(0.0, 1.0, loop=True)])["no_motion"] is True


def test_a_failed_snapshot_makes_the_verdict_unknown_never_static():
    ok = _snap(_scene())
    v = mp.classify_motion([ok, mp.motion_failed_snapshot(), ok])
    assert v["no_motion"] is None and v["camera_only"] is None
    assert mp.classify_motion([ok, mp.motion_failed_snapshot()])["no_motion"] is None  # too few usable snapshots
    moving = mp.classify_motion([_snap(_scene(cube_x=0)), mp.motion_failed_snapshot(), _snap(_scene(cube_x=1))])
    assert moving["no_motion"] is False  # a subject seen moving is proof


# --- a camera on a rig: the empty parents move only the camera ---

def test_a_camera_parented_to_an_animated_empty_is_camera_only():
    def scene(rig_x):
        rig = NS(name="Dolly", type="EMPTY", matrix_world=_at(rig_x), hide_render=False, modifiers=[], parent=None, data=None)
        s = _scene(extra=[rig])
        s.objects[1] = _camera(cam_x=rig_x, parent=rig)
        return s

    v = _verdict(scene(0), scene(3))
    assert (v["no_motion"], v["camera_only"]) == (True, True)
    assert "cam:rig:Dolly" in v["moving"] and not any(k.startswith("obj:") for k in v["moving"])


def test_a_camera_parented_to_a_moving_mesh_is_not_camera_only():
    def scene(x):
        ship = _mesh_obj("Ship", x, CUBE)
        s = _scene(extra=[ship])
        s.objects[1] = _camera(cam_x=x, parent=ship)
        return s

    v = _verdict(scene(0), scene(3))
    assert v["no_motion"] is False and "obj:Ship" in v["moving"]


def test_tiny_jitter_below_the_threshold_is_not_motion():
    assert _verdict(_scene(cube_x=0), _scene(cube_x=mp.MOTION_EPS / 10))["no_motion"] is True


def test_an_object_that_appears_counts_as_motion():
    a, b = _scene(), _scene()
    b.objects.append(NS(name="Spark", type="EMPTY", matrix_world=IDENTITY, hide_render=False, modifiers=[], parent=None, data=None))
    assert _verdict(a, b)["no_motion"] is False


def test_modifier_and_material_inputs_count_as_motion():
    def with_inputs(height, glow):
        scene = _scene()

        class _Mod(NS):
            def __getitem__(self, key):
                return height
        scene.objects[0].modifiers = [_Mod(name="GN", keys=lambda: ["Height"])]
        material = NS(name="Glow", node_tree=NS(nodes=[NS(name="Emission", inputs=[NS(default_value=glow)])]))
        return mp.motion_snapshot(scene, [material], scene.depsgraph)

    assert mp.classify_motion([with_inputs(1.0, 2.0), with_inputs(1.0, 2.0)])["no_motion"] is True
    assert "mod:Cube:GN:Height" in mp.classify_motion([with_inputs(1.0, 2.0), with_inputs(2.0, 2.0)])["moving"]
    assert "node:Glow:Emission:0" in mp.classify_motion([with_inputs(1.0, 2.0), with_inputs(1.0, 3.0)])["moving"]


def test_fewer_than_two_snapshots_is_unknown_not_static():
    v = mp.classify_motion([_snap(_scene())])
    assert v["no_motion"] is None and v["camera_only"] is None
    assert mp.classify_motion([])["no_motion"] is None


def test_sample_frames_cover_first_and_last_and_stay_small():
    assert mp.motion_sample_frames(120)[0] == 1 and mp.motion_sample_frames(120)[-1] == 120
    assert len(mp.motion_sample_frames(120)) == mp.MOTION_SAMPLES
    assert mp.motion_sample_frames(5) == [1, 2, 3, 4, 5]
    assert mp.motion_sample_frames(1) == [1] and mp.motion_sample_frames(0) == []


def test_the_probe_is_bundled_into_the_script_blender_runs():
    assert mp.__file__ == str(BUNDLED_MODULES[-1])
    source = bundle_capture_source("CAPTURE_PARAMS = {}\n\n")
    assert "def classify_motion" in source and source.index("def classify_motion") < source.index("def main()")
    compile(source, "capture_bundle", "exec")


class _MotionMCP(_VideoMCP):
    """_VideoMCP whose sidecar also carries the probe's verdict."""

    def __init__(self, *a, verdict, **kw):
        super().__init__(*a, **kw)
        self.verdict = verdict

    async def call_tool(self, name, arguments):
        out = await super().call_tool(name, arguments)
        sidecar = self.run_dir.path / "renders" / "capture_result.json"
        data = json.loads(sidecar.read_text())
        data.update(self.verdict)
        sidecar.write_text(json.dumps(data))
        return out


async def test_the_verdict_reaches_the_capture_metrics(tmp_path):
    run_dir = RunDir(tmp_path, "static")
    mcp = _MotionMCP(run_dir, frames_written=6, verdict={"no_motion": True, "camera_only": True})
    res = await capture_run(mcp, run_dir, CaptureSettings(), _video_task(frames=6))
    assert (res.no_motion, res.camera_only) == (True, True)
    m = res.to_metrics()
    assert m["no_motion"] is True and m["camera_only"] is True
    side = json.loads((run_dir.path / "renders" / "capture_result.json").read_text())
    assert side["no_motion"] is True and side["camera_only"] is True


async def test_a_capture_with_no_verdict_records_none(tmp_path):
    run_dir = RunDir(tmp_path, "unknown")
    mcp = _VideoMCP(run_dir, frames_written=6)
    res = await capture_run(mcp, run_dir, CaptureSettings(), _video_task(frames=6))
    assert res.no_motion is None and "no_motion" not in res.to_metrics()


# --- headless Blender (gated; no window, no render) -----------------------------------------------------------

_BLENDER_SCRIPT = """
import bpy, json
cube = bpy.data.objects['Cube']; cam = bpy.data.objects.new('Cam', bpy.data.cameras.new('Cam'))
bpy.context.scene.collection.objects.link(cam); bpy.context.scene.camera = cam
scene = bpy.context.scene
scene.frame_start, scene.frame_end = 1, 12
def keyed(obj, path, a, b):
    setattr(obj, path, a); obj.keyframe_insert(data_path=path, frame=1)
    setattr(obj, path, b); obj.keyframe_insert(data_path=path, frame=12)
%s
samples = []
for f in motion_sample_frames(12):
    scene.frame_set(f)
    samples.append(motion_snapshot(scene, bpy.data.materials, bpy.context.evaluated_depsgraph_get()))
print('VERDICT' + json.dumps(classify_motion(samples)))
"""


def _run_blender(config, body):
    probe = Path(mp.__file__).read_text(encoding="utf-8")
    code = probe + "\n" + _BLENDER_SCRIPT % body
    out = subprocess.run([str(config.blender_exe), "-b", "--factory-startup", "--python-exit-code", "1",
                          "--python-expr", code], capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stdout[-2000:] + out.stderr[-2000:]
    line = next(l for l in out.stdout.splitlines() if l.startswith("VERDICT"))
    return json.loads(line[len("VERDICT"):])


@pytest.mark.skipif(os.environ.get("BLENDERBENCH_IT") != "1", reason="set BLENDERBENCH_IT=1 (starts headless Blender)")
def test_real_blender_scenes():
    config = load_config(Path(__file__).resolve().parents[1] / "config.toml")
    static = _run_blender(config, "pass")
    assert (static["no_motion"], static["camera_only"]) == (True, False)
    cam_only = _run_blender(config, "keyed(cam, 'location', (0, -8, 3), (4, -8, 3))")
    assert (cam_only["no_motion"], cam_only["camera_only"]) == (True, True)
    moving = _run_blender(config, "keyed(cube, 'rotation_euler', (0, 0, 0), (0, 0, 1.5))")
    assert (moving["no_motion"], moving["camera_only"]) == (False, False) and "obj:Cube" in moving["moving"]
    # a camera on an animated empty rig is still only the camera
    rigged = _run_blender(config, "rig = bpy.data.objects.new('Rig', None); scene.collection.objects.link(rig); cam.parent = rig\n"
                                  "keyed(rig, 'location', (0, 0, 0), (4, 0, 0))")
    assert (rigged["no_motion"], rigged["camera_only"]) == (True, True)
    # time-driven geometry with no keyframe and no transform change: only the evaluated mesh moves
    wave = _run_blender(config, "bpy.ops.mesh.primitive_grid_add(x_subdivisions=12, y_subdivisions=12, location=(0, 0, 4))\n"
                                "mod = bpy.context.active_object.modifiers.new('Wave', 'WAVE'); mod.speed = 0.5; mod.height = 0.4; mod.width = 0.6")
    assert (wave["no_motion"], wave["camera_only"]) == (False, False) and any(k.startswith("geo:") for k in wave["moving"])
