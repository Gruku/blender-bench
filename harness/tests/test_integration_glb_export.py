"""User intent: prove in real Blender that a glb task's GLBs hold exactly its `export`
collection, and that the baked preview GLB keeps the same geometry as scene.glb even when
exported objects depend on objects outside the collection (a boolean cutter).

Headless Blender (no window), CPU bake at 64 px. Run manually:
  BLENDERBENCH_IT=1 uv run pytest tests/test_integration_glb_export.py -v -s
"""
import json
import os
import struct
import subprocess
from pathlib import Path

import pytest

from blenderbench.config import load_config
from blenderbench.material_preview import generate_material_preview

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (runs headless Blender)")

CONFIG = Path(__file__).resolve().parents[1] / "config.toml"
BLENDER_DIR = Path(__file__).resolve().parents[1] / "blenderbench" / "blender"

_BUILD = r'''
import json, sys, bpy
from pathlib import Path
blender_dir, out = sys.argv[sys.argv.index("--") + 1:][:2]
sys.path.insert(0, blender_dir)
from glb_export import glb_export
out = Path(out)
for o in list(bpy.data.objects):
    bpy.data.objects.remove(o, do_unlink=True)
scene = bpy.context.scene
export = bpy.data.collections.new("export"); scene.collection.children.link(export)
helpers = bpy.data.collections.new("helpers"); scene.collection.children.link(helpers)

def add(name, coll, op, **kw):
    op(**kw)
    obj = bpy.context.active_object
    obj.name = name
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    coll.objects.link(obj)
    return obj

asset = add("asset", export, bpy.ops.mesh.primitive_cube_add, size=2)
cutter = add("cutter", helpers, bpy.ops.mesh.primitive_cube_add, size=1, location=(1, 1, 1))
ground = add("ground", helpers, bpy.ops.mesh.primitive_plane_add, size=10)
cutter.hide_set(True); cutter.hide_render = True
mod = asset.modifiers.new("cut", "BOOLEAN"); mod.object = cutter; mod.operation = "DIFFERENCE"
mat = bpy.data.materials.new("Proc"); mat.use_nodes = True
noise = mat.node_tree.nodes.new("ShaderNodeTexNoise")
mat.node_tree.links.new(noise.outputs["Color"],
                        mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"])
for obj in (asset, cutter, ground):
    obj.data.materials.append(mat)
record = glb_export(str(out / "scene.glb"), "export")
(out / "renders").mkdir(exist_ok=True)
(out / "renders" / "capture_result.json").write_text(json.dumps({"glb_export": record}))
bpy.ops.wm.save_as_mainfile(filepath=str(out / "scene.blend"))
'''


def _glb(path: Path) -> dict:
    data = path.read_bytes()
    length = struct.unpack_from("<I", data, 12)[0]
    return json.loads(data[20:20 + length])


def _triangles(doc: dict) -> int:
    total = 0
    for node in doc.get("nodes", []):
        if "mesh" in node:
            for prim in doc["meshes"][node["mesh"]]["primitives"]:
                total += doc["accessors"][prim["indices"]]["count"] // 3
    return total


def test_preview_keeps_geometry_that_depends_on_objects_outside_export(tmp_path):
    config = load_config(CONFIG)
    run = tmp_path / "glb-task__m__r1__now"
    run.mkdir()
    script = tmp_path / "build.py"
    script.write_text(_BUILD, encoding="utf-8")
    subprocess.run([str(config.blender_exe), "-b", "--factory-startup", "--python", str(script),
                    "--", str(BLENDER_DIR), str(run)], check=True, capture_output=True, timeout=300)

    record = json.loads((run / "renders" / "capture_result.json").read_text())["glb_export"]
    assert record["collection"] == "export" and record["fallback"] is False
    raw = _glb(run / "scene.glb")
    assert [n["name"] for n in raw["nodes"]] == ["asset"]
    assert _triangles(raw) > 12                         # the cut reached the GLB

    result = generate_material_preview(run, config.blender_exe, resolution=64, timeout_s=300)
    assert result.ok, result.error
    preview = _glb(run / "scene.preview.glb")
    assert [n.get("mesh") is not None for n in preview["nodes"]] == [True]
    assert _triangles(preview) == _triangles(raw)
    assert len(preview.get("images", [])) == 1          # the procedural material was baked
