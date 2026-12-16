"""Prep for sculpt-to-game-asset: scan OBJ -> deliberately messy start scene.

User intent: turn the public CC0 scan into a reproducible, deterministic start
scene (~1M tris, realistic production faults) so every clone gets the same input.
Run by `bench fetch-assets` as:
  blender --factory-startup --background --python prep.py -- <downloads> <fetched>

PLANTED FAULTS (judging checks these; the task prompt never lists them):
  1. Non-descriptive names: scan object+mesh "Cube.003", helper "Plane.007".
  2. Unapplied transform on the scan: scale (0.013,)*3 and rotation
     (90, 0, 35) degrees (euler XYZ); mesh data is stored ~77x real size
     (the figure is 0.30 m on its longest side in the world).
  3. Off-centre origin: the object origin (world 0,0,0) sits ~0.5 m from the
     mesh centre, not at its base.
  Also: ~1,000,000 triangles (decimated from 17.9M), 1 hidden helper.
  4. Duplicate unused material: "m1.001" is an exact copy of the scan
     material "m1" and is assigned to nothing (a fake user keeps it saved).
  5. Stray hidden helper object "Plane.007": a hide_viewport + hide_render
     small plane in the scene.
  6. Loose vertices: LOOSE_VERTS (12) vertices on the scan mesh that belong to
     no face, placed away from the surface.
"""
import math
import sys
from pathlib import Path

import bmesh
import bpy
import numpy as np
from mathutils import Euler

TARGET_TRIS = 1_000_000
SCAN_NAME = "Cube.003"
HELPER_NAME = "Plane.007"
LOOSE_VERTS = 12
SCALE = 0.013
ROT_DEG = (90.0, 0.0, 35.0)


def main() -> None:
    downloads, fetched = (Path(p) for p in sys.argv[sys.argv.index("--") + 1:][:2])
    objs = sorted(downloads.rglob("*.obj"), key=lambda p: -p.stat().st_size)
    if not objs:
        raise SystemExit(f"no .obj under {downloads}")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.wm.obj_import(filepath=str(objs[0]))
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    bpy.ops.object.select_all(action="DESELECT")
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    if len(meshes) > 1:
        bpy.ops.object.join()
    scan = bpy.context.view_layer.objects.active
    scan.name = SCAN_NAME
    scan.data.name = SCAN_NAME

    # Decimate in stages: one pass from ~18M tris to ~1M crashes Blender 5.1
    # (EXCEPTION_ACCESS_VIOLATION); steps of at most 4x are stable.
    stage = 0
    while len(scan.data.polygons) > TARGET_TRIS:
        tris = len(scan.data.polygons)  # scan is all triangles
        mod = scan.modifiers.new(f"dec{stage}", "DECIMATE")
        mod.ratio = max(TARGET_TRIS / tris, 0.25)
        print(f"prep: decimate {tris} x {mod.ratio:.3f}", flush=True)
        bpy.ops.object.modifier_apply(modifier=mod.name)
        stage += 1

    # Centre + normalise to a 0.3 m tall object so real-world scale is meaningful.
    me = scan.data
    n = len(me.vertices)
    co = np.empty(n * 3, dtype=np.float32)
    me.vertices.foreach_get("co", co)
    co = co.reshape(n, 3)
    lo, hi = co.min(axis=0), co.max(axis=0)
    co = (co - (lo + hi) / 2) * (0.30 / float((hi - lo).max()))
    me.vertices.foreach_set("co", co.ravel())
    # Fault 6: loose vertices.
    bm = bmesh.new()
    bm.from_mesh(me)
    for i in range(LOOSE_VERTS):
        a = i * 2 * math.pi / LOOSE_VERTS
        bm.verts.new((0.35 * math.cos(a), 0.35 * math.sin(a), 0.05 * (i % 4)))
    bm.to_mesh(me)
    bm.free()
    # Fault 2 + 3: scale up the mesh data so the unapplied object scale brings
    # it back to size, shift origin off-centre, and rotate the object.
    n = len(me.vertices)
    co = np.empty(n * 3, dtype=np.float32)
    me.vertices.foreach_get("co", co)
    co = (co.reshape(n, 3) + np.array([0.35, -0.2, -0.3], dtype=np.float32)) / SCALE
    me.vertices.foreach_set("co", co.ravel())
    scan.scale = (SCALE,) * 3
    scan.rotation_euler = Euler([math.radians(a) for a in ROT_DEG], "XYZ")
    scan.location = (0.0, 0.0, 0.0)
    me.update()

    mat = scan.data.materials[0]  # "m1", from the OBJ's .mtl
    dup = mat.copy()
    dup.name = "m1.001"  # fault 4: unused duplicate
    dup.use_fake_user = True

    # Fault 5: hidden stray helper.
    bm = bmesh.new()
    bmesh.ops.create_grid(bm, x_segments=1, y_segments=1, size=0.1)
    hm = bpy.data.meshes.new(HELPER_NAME)
    bm.to_mesh(hm)
    bm.free()
    helper = bpy.data.objects.new(HELPER_NAME, hm)
    bpy.context.scene.collection.objects.link(helper)
    helper.location = (0.6, 0.0, 0.0)
    helper.hide_viewport = True
    helper.hide_render = True

    bpy.context.scene.unit_settings.system = "METRIC"
    fetched.mkdir(parents=True, exist_ok=True)
    out = fetched / "scene.blend"
    bpy.ops.wm.save_as_mainfile(filepath=str(out), compress=True)
    print(f"prep: wrote {out}")


main()
