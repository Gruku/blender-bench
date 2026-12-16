# User intent: reproducibly build the deliberately mood-neutral room that the `mood-flip`
# task starts from (plain grey, flat even light, no story), so the task asset can be
# regenerated rather than hand-edited. The room carries no emotion; the model supplies it.
#
# Run: blender --factory-startup --background --python build_room.py -- <out.blend>
import sys
import math
import bpy
from mathutils import Vector

out = sys.argv[sys.argv.index("--") + 1] if "--" in sys.argv else "room.blend"

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.name = "Scene"
col = bpy.data.collections.new("ROOM")
scene.collection.children.link(col)

W, D, H, T = 4.0, 5.0, 2.7, 0.15  # interior x, y, z; wall thickness. Room origin = floor centre.


def mat(name, v):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (v, v, v, 1)
    b.inputs["Roughness"].default_value = 0.85
    return m


M_WALL, M_FLOOR = mat("MAT_WALL", 0.80), mat("MAT_FLOOR", 0.45)
M_FURN, M_FABRIC, M_PROP = mat("MAT_FURNITURE", 0.60), mat("MAT_FABRIC", 0.55), mat("MAT_PROP", 0.70)


def box(name, lo, hi, m):
    """Axis-aligned box from corner lo to corner hi."""
    c = [(lo[i] + hi[i]) / 2 for i in range(3)]
    s = [hi[i] - lo[i] for i in range(3)]
    bpy.ops.mesh.primitive_cube_add(size=1, location=c)
    o = bpy.context.active_object
    o.name = name
    o.scale = s
    bpy.ops.object.transform_apply(scale=True)
    o.data.materials.append(m)
    for c_ in o.users_collection:
        c_.objects.unlink(o)
    col.objects.link(o)
    return o


def cyl(name, loc, r, h, m, r2=None):
    bpy.ops.mesh.primitive_cone_add(vertices=32, radius1=r, radius2=r if r2 is None else r2,
                                    depth=h, location=(loc[0], loc[1], loc[2] + h / 2))
    o = bpy.context.active_object
    o.name = name
    o.data.materials.append(m)
    for c_ in o.users_collection:
        c_.objects.unlink(o)
    col.objects.link(o)
    return o


def sphere(name, loc, r, m):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=r, location=loc)
    o = bpy.context.active_object
    o.name = name
    o.data.materials.append(m)
    for c_ in o.users_collection:
        c_.objects.unlink(o)
    col.objects.link(o)
    return o


hx, hy = W / 2, D / 2
# Floor and walls. Cutaway room: no ceiling and no front (-Y) wall, so a camera can see in.
box("FLOOR", (-hx - T, -hy, -0.1), (hx + T, hy + T, 0), M_FLOOR)
box("WALL_LEFT", (-hx - T, -hy, 0), (-hx, hy + T, H), M_WALL)
box("WALL_RIGHT", (hx, -hy, 0), (hx + T, hy + T, H), M_WALL)
# Back wall (+Y) with a door opening (x -1.75..-0.85, z 0..2.1) and a window (x 0.2..1.6, z 0.9..2.1).
by0, by1 = hy, hy + T
for nm, x0, x1, z0, z1 in [
    ("WALL_BACK_A", -hx, -1.75, 0, H), ("WALL_BACK_B", -0.85, 0.2, 0, H),
    ("WALL_BACK_C", 1.6, hx, 0, H), ("WALL_BACK_DOOR_HEAD", -1.75, -0.85, 2.1, H),
    ("WALL_BACK_WINDOW_SILL", 0.2, 1.6, 0, 0.9), ("WALL_BACK_WINDOW_HEAD", 0.2, 1.6, 2.1, H)]:
    box(nm, (x0, by0, z0), (x1, by1, z1), M_WALL)
box("DOOR_LEAF", (-1.72, by0 + 0.04, 0.02), (-0.88, by0 + 0.1, 2.08), M_FURN)
box("DOOR_HANDLE", (-1.0, by0 - 0.02, 1.0), (-0.94, by0 + 0.04, 1.05), M_PROP)
fr = 0.05
for nm, lo, hi in [("WINDOW_FRAME_BOTTOM", (0.2, by0, 0.9), (1.6, by1, 0.9 + fr)),
                   ("WINDOW_FRAME_TOP", (0.2, by0, 2.1 - fr), (1.6, by1, 2.1)),
                   ("WINDOW_FRAME_LEFT", (0.2, by0, 0.9), (0.2 + fr, by1, 2.1)),
                   ("WINDOW_FRAME_RIGHT", (1.6 - fr, by0, 0.9), (1.6, by1, 2.1)),
                   ("WINDOW_MULLION", (0.9 - fr / 2, by0, 0.9), (0.9 + fr / 2, by1, 2.1))]:
    box(nm, lo, hi, M_FURN)

# Bed along the left wall, head toward the back.
box("BED_FRAME", (-hx, -1.5, 0.15), (-hx + 1.5, 0.5, 0.40), M_FURN)
box("BED_MATTRESS", (-hx + 0.04, -1.46, 0.40), (-hx + 1.46, 0.46, 0.58), M_FABRIC)
box("BED_BLANKET", (-hx + 0.02, -1.48, 0.58), (-hx + 1.48, -0.25, 0.64), M_FABRIC)
box("BED_HEADBOARD", (-hx, 0.5, 0.15), (-hx + 1.5, 0.58, 1.0), M_FURN)
box("BED_PILLOW", (-hx + 0.3, 0.05, 0.58), (-hx + 1.2, 0.42, 0.70), M_PROP)
for i, (x, y) in enumerate([(-hx + 0.06, -1.46), (-hx + 1.4, -1.46), (-hx + 0.06, 0.46), (-hx + 1.4, 0.46)]):
    box(f"BED_LEG_{i + 1}", (x, y, 0), (x + 0.04, y + 0.04, 0.15), M_FURN)
# Bedside table + lamp (unlit prop).
box("BEDSIDE_TABLE", (-hx + 0.05, 0.75, 0), (-hx + 0.5, 1.2, 0.5), M_FURN)
cyl("LAMP_BASE", (-hx + 0.275, 0.975, 0.5), 0.07, 0.25, M_PROP)
cyl("LAMP_SHADE", (-hx + 0.275, 0.975, 0.72), 0.17, 0.22, M_PROP, r2=0.11)
# Rug.
box("RUG", (-0.9, -1.4, 0.0), (1.1, 0.3, 0.02), M_FABRIC)
# Table, two chairs, props on it.
box("TABLE_TOP", (0.9, -2.0, 0.72), (1.8, -1.2, 0.76), M_FURN)
for i, (x, y) in enumerate([(0.93, -1.97), (1.73, -1.97), (0.93, -1.27), (1.73, -1.27)]):
    box(f"TABLE_LEG_{i + 1}", (x, y, 0), (x + 0.04, y + 0.04, 0.72), M_FURN)
for n, (cx, cy) in enumerate([(0.45, -1.6), (1.35, -0.85)], 1):
    box(f"CHAIR_{n}_SEAT", (cx - 0.22, cy - 0.22, 0.42), (cx + 0.22, cy + 0.22, 0.46), M_FURN)
    box(f"CHAIR_{n}_BACK", (cx - 0.22, cy + 0.20, 0.46), (cx + 0.22, cy + 0.24, 0.9), M_FURN) if n == 2 \
        else box(f"CHAIR_{n}_BACK", (cx - 0.24, cy - 0.22, 0.46), (cx - 0.20, cy + 0.22, 0.9), M_FURN)
    for i, (dx, dy) in enumerate([(-0.22, -0.22), (0.20, -0.22), (-0.22, 0.20), (0.20, 0.20)]):
        box(f"CHAIR_{n}_LEG_{i + 1}", (cx + dx, cy + dy, 0), (cx + dx + 0.02, cy + dy + 0.02, 0.42), M_FURN)
cyl("MUG", (1.2, -1.5, 0.76), 0.04, 0.09, M_PROP)
box("BOOK_STACK_1", (1.5, -1.8, 0.76), (1.75, -1.55, 0.80), M_PROP)
box("BOOK_STACK_2", (1.52, -1.78, 0.80), (1.73, -1.58, 0.84), M_FABRIC)
# Shelf unit on the right wall.
box("SHELF_UNIT_SIDE_L", (hx - 0.32, 0.6, 0), (hx, 0.64, 1.7), M_FURN)
box("SHELF_UNIT_SIDE_R", (hx - 0.32, 1.96, 0), (hx, 2.0, 1.7), M_FURN)
box("SHELF_UNIT_BACK", (hx - 0.02, 0.6, 0), (hx, 2.0, 1.7), M_FURN)
for i, z in enumerate([0.0, 0.55, 1.1, 1.66]):
    box(f"SHELF_BOARD_{i + 1}", (hx - 0.32, 0.6, z), (hx, 2.0, z + 0.04), M_FURN)
for i, (y, w, h) in enumerate([(0.7, 0.05, 0.3), (0.76, 0.06, 0.26), (0.83, 0.05, 0.32), (0.9, 0.07, 0.28)]):
    box(f"BOOK_{i + 1}", (hx - 0.28, y, 0.59), (hx - 0.06, y + w, 0.59 + h), M_PROP if i % 2 else M_FABRIC)
cyl("SHELF_BOX", (hx - 0.18, 1.5, 0.04), 0.14, 0.4, M_PROP)
sphere("SHELF_ORNAMENT", (hx - 0.18, 1.7, 1.28), 0.1, M_PROP)
# Floor plant and wall frame.
cyl("PLANT_POT", (1.5, 2.1, 0), 0.14, 0.28, M_PROP, r2=0.11)
sphere("PLANT_LEAVES", (1.5, 2.1, 0.55), 0.22, M_FABRIC)
box("WALL_FRAME", (-0.55, hy - 0.03, 1.35), (0.0, hy, 1.85), M_PROP)

# Even neutral light: dim neutral world + one large flat area light over the room pair.
w = bpy.data.worlds.new("World")
scene.world = w
w.use_nodes = True
bg = w.node_tree.nodes["Background"]
bg.inputs["Color"].default_value = (0.35, 0.35, 0.35, 1)
bg.inputs["Strength"].default_value = 1.0
ld = bpy.data.lights.new("LIGHT_NEUTRAL", "AREA")
ld.shape, ld.size, ld.size_y, ld.energy, ld.color = "RECTANGLE", 10.0, 6.0, 1000.0, (1, 1, 1)
lo = bpy.data.objects.new("LIGHT_NEUTRAL", ld)
lo.location = (2.5, 0.0, 6.5)
scene.collection.objects.link(lo)

# CAM frames the pair of rooms: ROOM at the origin (left) and the empty slot 5 m to its +X (right).
cd = bpy.data.cameras.new("CAM")
cd.lens = 40
cam = bpy.data.objects.new("CAM", cd)
scene.collection.objects.link(cam)
cam.location = (2.5, -12.0, 6.8)
aim = Vector((2.5, 0.0, 0.9)) - cam.location
cam.rotation_euler = aim.to_track_quat("-Z", "Y").to_euler()
scene.camera = cam

scene.render.engine = "CYCLES"
scene.render.resolution_x = scene.render.resolution_y = 1536
scene.cycles.samples = 64
bpy.ops.wm.save_as_mainfile(filepath=out, compress=True)
print("saved", out)
