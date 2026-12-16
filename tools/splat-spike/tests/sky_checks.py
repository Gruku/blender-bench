"""Run with blender -b --factory-startup --python-exit-code 1 --python sky_checks.py."""
import sys
from pathlib import Path

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from sky_shell import sky_shells

scene = bpy.context.scene
scene.camera.location = (1, 0, 0)
bpy.ops.mesh.primitive_uv_sphere_add(radius=20)
sky = bpy.context.object
sky.name = "Hawkshead • cumulus"
bpy.ops.mesh.primitive_uv_sphere_add(radius=8)
planet = bpy.context.object
planet.name = "Planet"
bpy.ops.mesh.primitive_uv_sphere_add(radius=1, location=(0, 0, 4))
bpy.context.object.name = "Cloud"
bpy.ops.mesh.primitive_cube_add(size=10)
bpy.context.object.name = "Sky room"
bpy.ops.mesh.primitive_uv_sphere_add(radius=4)
bpy.context.object.name = "Cloud bank"
bpy.context.object.scale.z = 0.3
bpy.context.view_layer.update()
assert sky_shells(scene) == [sky]
sky.hide_render = True
assert not sky_shells(scene)
sky.hide_render = False
sky.visible_camera = False
assert not sky_shells(scene)
sky.visible_camera = True
sky.name = "Sphere"
sky.data.materials.append(bpy.data.materials.new("Sky_dome"))
assert sky_shells(scene) == [sky]
scene.camera = None
assert not sky_shells(scene)
print("Sky shell checks passed")
