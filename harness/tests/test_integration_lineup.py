# User intent: prove the `lineup` view against a REAL Blender 5.1 (no API cost): curves, empty
# roots, live Booleans with unparented cutters, collection instances, kits grouped under a
# non-kit empty, and that the authored scene is left untouched. Builds a .blend directly and
# calls render_views, so there is no agentic run. Run:
#   BLENDERBENCH_IT=1 uv run pytest tests/test_integration_lineup.py -v -s
import dataclasses
import json
import os
import subprocess
from pathlib import Path

import pytest

from blenderbench.config import load_config
from blenderbench.views import render_views

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (runs real headless Blender)")

CONFIG = Path(__file__).resolve().parents[1] / "config.toml"

KIT_CODE = """import bpy
from mathutils import Vector
bpy.ops.wm.read_factory_settings(use_empty=True)
shared = bpy.data.materials.new('Shared')
def box(name, size, loc, m, off=(0, 0, 0), parent=None):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0))
    o = bpy.context.object; o.name = name
    o.scale = size; bpy.ops.object.transform_apply(scale=True)
    for v in o.data.vertices:
        v.co += Vector((0, 0, size[2] / 2)) + Vector(off)
    o.location = loc; o.data.materials.append(m)
    if parent: o.parent = parent
    return o
box('kit_big', (2, 1, 1.5), (5, 5, 0), shared)
box('kit_small', (0.2, 0.2, 0.3), (6, 5, 0), shared)
box('kit_offcentre', (0.5, 0.5, 0.5), (7, 5, 0), shared, off=(0.4, 0, 0))
box('kit_unique', (0.4, 0.4, 0.4), (8, 5, 0), bpy.data.materials.new('OneOff'))
box('other_prop', (1, 1, 1), (-4, 0, 0), shared)
# curve item (bevelled mast), no mesh object at all
cd = bpy.data.curves.new('mast', 'CURVE'); cd.bevel_depth = 0.05; cd.dimensions = '3D'; cd.bevel_resolution = 0
sp = cd.splines.new('POLY'); sp.points.add(1)
sp.points[0].co = (0, 0, 0, 1); sp.points[1].co = (0, 0, 3, 1)
mast = bpy.data.objects.new('kit_mast', cd); bpy.context.scene.collection.objects.link(mast)
mast.location = (9, 5, 0)
# empty root with two mesh children
grp = bpy.data.objects.new('kit_group', None); bpy.context.scene.collection.objects.link(grp)
grp.location = (10, 5, 0)
box('part_a', (0.3, 0.3, 0.3), (0, 0, 0), shared, parent=grp)
box('part_b', (0.3, 0.3, 0.3), (0.5, 0, 0), shared, parent=grp)
# live Boolean with an unparented cutter
b = box('kit_bool', (1, 1, 1), (12, 5, 0), shared)
cut = box('cutter', (0.4, 2, 0.4), (12, 5, 0.3), shared)
cut.hide_render = True
mod = b.modifiers.new('hole', 'BOOLEAN'); mod.object = cut; mod.operation = 'DIFFERENCE'
# collection instance item
col = bpy.data.collections.new('src'); bpy.context.scene.collection.children.link(col)
src = box('src_cube', (0.5, 0.5, 0.5), (0, 0, 0), shared)
bpy.context.scene.collection.objects.unlink(src); col.objects.link(src)
bpy.context.view_layer.layer_collection.children['src'].exclude = True
inst = bpy.data.objects.new('kit_inst', None)
inst.instance_type = 'COLLECTION'; inst.instance_collection = col
bpy.context.scene.collection.objects.link(inst); inst.location = (14, 5, 0)
# kit grouped under a non-kit empty
wrap = bpy.data.objects.new('FieldCampKit', None); bpy.context.scene.collection.objects.link(wrap)
box('kit_nested', (0.3, 0.3, 0.9), (16, 5, 0), shared, parent=wrap)
bpy.ops.wm.save_as_mainfile(filepath=OUT)
"""

EMPTY_CODE = """import bpy
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add()
bpy.ops.wm.save_as_mainfile(filepath=OUT)
"""


def _run(tmp_path, code):
    config = load_config(CONFIG)
    run = tmp_path / "run"
    run.mkdir()
    script = tmp_path / "mk.py"
    script.write_text(f"OUT = {str(run / 'scene.blend')!r}\n" + code, encoding="utf-8")
    subprocess.run([str(config.blender_exe), "--factory-startup", "-b", "-P", str(script)],
                   check=True, capture_output=True, timeout=120)
    cap = dataclasses.replace(config.capture, device="CPU", samples=8)
    out = render_views(run, config.blender_exe, cap, ["lineup"])
    return run, out["lineup"]


def test_lineup_kit_end_to_end(tmp_path):
    run, lineup = _run(tmp_path, KIT_CODE)
    assert lineup["status"] == "ok", lineup
    assert lineup["scene_unchanged"] is True
    for rel in ("lineup_front", "lineup_three_quarter"):
        assert (run / "renders" / "views" / f"{rel}.png").stat().st_size > 0
    items = {i["name"]: i for i in lineup["items"]}
    assert list(items) == sorted(items)
    # outermost kit_* objects only; non-kit props and wrapper empty are not items
    assert set(items) == {"kit_big", "kit_small", "kit_offcentre", "kit_unique", "kit_mast",
                          "kit_group", "kit_bool", "kit_inst", "kit_nested"}
    assert items["kit_big"]["dimensions_m"] == [2.0, 1.0, 1.5]
    assert items["kit_big"]["origin_offset_distance_m"] < 1e-3
    assert abs(items["kit_offcentre"]["origin_offset_from_base_center_m"][0] + 0.4) < 1e-3
    assert lineup["kit"]["materials_used_by_one_item"] == ["OneOff"]
    # curve counted with its bevelled geometry
    # (4 side quads = 8 tris; counted once, not as both the curve and its evaluated instance)
    assert items["kit_mast"]["triangles"] == 8 and items["kit_mast"]["dimensions_m"][2] > 2.9
    assert items["kit_mast"]["dimensions_m"][0] > 0.05
    # empty root: children's geometry
    assert items["kit_group"]["triangles"] == 24
    # live Boolean with an unparented cutter: the hole is in the baked geometry
    assert items["kit_bool"]["triangles"] > 12
    # collection instance: instanced triangles counted
    assert items["kit_inst"]["triangles"] == 12
    assert items["kit_nested"]["triangles"] == 12
    assert items["kit_big"]["base_z_m"] == 0.0


def test_lineup_without_kit_objects_is_not_needed(tmp_path):
    _, lineup = _run(tmp_path, EMPTY_CODE)
    assert lineup["status"] == "not_needed" and lineup["reason"]
