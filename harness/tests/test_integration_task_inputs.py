"""Real-Blender check that supplied task inputs work end to end (scripted provider, no API cost).

User intent: prove a start_blend scene survives launch untouched, reference images
reach the model's opening turn, and the run records input hashes.
Run manually:  BLENDERBENCH_IT=1 uv run pytest tests/test_integration_task_inputs.py -v -s
A Blender window WILL open.
"""
import dataclasses
import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from blenderbench.config import load_config
from blenderbench.contestants import Contestant
from blenderbench.protocol import run_once
from blenderbench.providers.base import ModelTurn, ToolCall
from blenderbench.providers.fake import FakeProvider
from blenderbench.tasks import load_task

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (opens real Blender GUI)")

CONFIG = Path(__file__).resolve().parents[1] / "config.toml"
PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000d49444154789c6360f8cfc0f01f0005000201a5f645400000000049454e44ae426082")

MAKE_START = """
import bpy
for o in list(bpy.data.objects):
    bpy.data.objects.remove(o, do_unlink=True)
bpy.ops.mesh.primitive_cube_add(location=(1, 2, 3))
bpy.context.object.name = 'SuppliedCube'
cam = bpy.data.cameras.new('SuppliedCamData')
co = bpy.data.objects.new('SuppliedCam', cam)
bpy.context.scene.collection.objects.link(co)
co.location = (0, -8, 2)
bpy.context.scene.camera = co
bpy.context.scene.frame_end = 77
bpy.ops.wm.save_as_mainfile(filepath=r'%s')
"""

INSPECT = """
import bpy, json
s = bpy.context.scene
print('RESULT' + json.dumps({
    'objects': sorted(o.name for o in bpy.data.objects),
    'camera': s.camera.name if s.camera else None,
    'frame_end': s.frame_end,
    'cube_loc': list(bpy.data.objects['SuppliedCube'].location),
}))
"""


class RecordingProvider(FakeProvider):
    def __init__(self, script):
        super().__init__(script)
        self.first_messages = None

    async def chat(self, messages, tools):
        if self.first_messages is None:
            self.first_messages = json.loads(json.dumps(messages))
        return await super().chat(messages, tools)


def _blender(exe, *args):
    return subprocess.run(
        [str(exe), "-b", "--factory-startup", *args],
        capture_output=True, text=True, timeout=180)


async def test_reference_and_start_blend_end_to_end(tmp_path):
    config = load_config(CONFIG)
    tasks = tmp_path / "tasks"
    assets = tasks / "_assets" / "inputs-task"
    assets.mkdir(parents=True)
    shutil.copytree(config.tasks_root / "_system", tasks / "_system")
    (assets / "front.png").write_bytes(PNG)
    start = assets / "scene.blend"
    made = _blender(config.blender_exe, "--python-expr",
                    MAKE_START % str(start).replace("\\", "/"))
    assert start.is_file(), made.stdout + made.stderr
    (tasks / "inputs-task.md").write_text(
        "id: inputs-task\ntitle: Inputs\ncategory: modeling\ndifficulty: 2\n"
        "references: [_assets/inputs-task/front.png]\n"
        "start_blend: _assets/inputs-task/scene.blend\n"
        "---\nAdd a sphere next to the cube.\n", encoding="utf-8")
    task = load_task(tasks / "inputs-task.md")
    config = dataclasses.replace(config, tasks_root=tasks, runs_root=tmp_path / "runs")

    provider = RecordingProvider([
        ModelTurn(text=None, tool_calls=[ToolCall("1", "execute_blender_code", {
            "code": "import bpy\nbpy.ops.mesh.primitive_uv_sphere_add(location=(4, 0, 0))"})]),
        ModelTurn(text="DONE", tool_calls=[]),
    ])
    contestant = Contestant(slug="scripted/raw", model="scripted/fake", vision=True)
    run_dir = await run_once(task, contestant, config, provider)

    metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["status"] == "ok", metrics["errors"]

    # Opening user turn carries the labelled image and the on-disk copy path.
    user = provider.first_messages[1]["content"]
    copy = run_dir / "references" / "front.png"
    assert copy.read_bytes() == PNG
    assert str(copy.resolve()) in user[0]["text"]
    assert {"type": "text", "text": "Reference image: front.png"} in user
    assert any(p["type"] == "image_url"
               and p["image_url"]["url"].startswith("data:image/png;base64,")
               for p in user)

    # Provenance.
    assert metrics["inputs"] == {
        "references": [{"path": "_assets/inputs-task/front.png",
                        "sha256": hashlib.sha256(PNG).hexdigest()}],
        "start_blend": {"path": "_assets/inputs-task/scene.blend",
                        "sha256": hashlib.sha256(start.read_bytes()).hexdigest()},
    }

    # The supplied scene survived launch: its camera/object/settings are intact.
    out = _blender(config.blender_exe, str(run_dir / "scene.blend"),
                   "--python-expr", INSPECT)
    line = next(l for l in out.stdout.splitlines() if l.startswith("RESULT"))
    state = json.loads(line[len("RESULT"):])
    assert {"SuppliedCam", "SuppliedCube"} <= set(state["objects"])
    assert state["camera"] == "SuppliedCam"
    assert state["frame_end"] == 77
    assert state["cube_loc"] == [1.0, 2.0, 3.0]
    assert len(state["objects"]) == 3  # supplied two + the model's sphere
