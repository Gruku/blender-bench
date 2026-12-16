# User intent: production-suite voters need skill-specific views beyond the beauty
# render (ortho vs reference drawings, wireframe/topology, UV layout, hygiene audit,
# material close-up, kit lineup). This runs in an isolated background Blender on a saved .blend,
# is best-effort per view, and never saves the file it opens.
"""Runs INSIDE Blender::

    blender --factory-startup --background <file.blend> --python views_bpy.py -- \
      --renders-dir <run>/renders --report <report.json> \
      --views ortho,wireframe,uv_layout,audit,material_closeup,lineup \
      --resolution 1024 --samples 64 --engine CYCLES --device GPU --compute-backend AUTO

`--audit-only` runs just the audit (used on a task's start_blend for the "before"
side of before/after) and writes no images. Each view runs in its own try/except;
the report is {"views": {name: payload | {"status": "failed", "error": ...}}}.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
import traceback
from pathlib import Path

import bpy
import bmesh
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).parent))
import orbit_video_bpy as ov  # noqa: E402  (bundled sibling: render config + neutral rig)

NEUTRAL_GRAY = (0.72, 0.72, 0.72, 1.0)
MAX_UV_MESHES = 6
UV_RASTER = 512
UV_MAX_TRIS = 40000


def _log(msg):
    print("[views] " + msg, flush=True)


def _slug(name):
    s = "".join(c.lower() if (c.isalnum() and ord(c) < 128) else "_" for c in name)
    while "__" in s:
        s = s.replace("__", "_")
    return s.strip("_") or "obj"


# --- scene geometry ------------------------------------------------------

def _visible_meshes(scene):
    return [o for o in scene.objects if o.type == "MESH" and o.visible_get()]


def _world_bounds(objs, dg):
    mins = Vector((math.inf,) * 3)
    maxs = Vector((-math.inf,) * 3)
    for o in objs:
        eo = o.evaluated_get(dg)
        for corner in eo.bound_box:
            w = o.matrix_world @ Vector(corner)
            for i in range(3):
                mins[i] = min(mins[i], w[i])
                maxs[i] = max(maxs[i], w[i])
    return mins, maxs


def _eval_bm(o, dg, world=True):
    """bmesh of the evaluated (modifier-applied) mesh; caller frees it."""
    eo = o.evaluated_get(dg)
    me = eo.to_mesh()
    try:
        if world:
            me.transform(o.matrix_world)
        bm = bmesh.new()
        bm.from_mesh(me)
        return bm
    finally:
        eo.to_mesh_clear()


def _mesh_stats(objs, dg):
    verts = faces = tris = quads = ngons = nonman = loose = no_uv = 0
    for o in objs:
        bm = _eval_bm(o, dg, world=False)
        try:
            verts += len(bm.verts)
            faces += len(bm.faces)
            for f in bm.faces:
                n = len(f.verts)
                tris += max(n - 2, 0)
                if n == 4:
                    quads += 1
                elif n > 4:
                    ngons += 1
            nonman += sum(1 for e in bm.edges if not e.is_manifold)
            loose += sum(1 for v in bm.verts if not v.link_edges)
            if not bm.loops.layers.uv:
                no_uv += 1
        finally:
            bm.free()
    return {
        "objects": len(objs), "verts": verts, "faces": faces, "tris": tris,
        "quad_pct": round(100.0 * quads / faces, 2) if faces else 0.0,
        "ngons": ngons, "non_manifold_edges": nonman, "loose_verts": loose,
        "meshes_without_uv": no_uv,
    }


# --- render helpers ------------------------------------------------------

def _args_ns(a, resolution=None):
    return argparse.Namespace(
        engine=a.engine, resolution=resolution or a.resolution, samples=a.samples,
        device=a.device, compute_backend=a.compute_backend)


def _setup_workbench(scene, res_x, res_y):
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.render.resolution_x = int(res_x)
    scene.render.resolution_y = int(res_y)
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = "PNG"
    try:
        scene.view_settings.view_transform = "Standard"
    except Exception:
        pass
    sh = scene.display.shading
    sh.light = "STUDIO"
    sh.color_type = "OBJECT"
    sh.show_object_outline = True
    sh.object_outline_color = (0.0, 0.0, 0.0)
    try:
        scene.display.render_aa = "8"
    except Exception:
        pass
    world = bpy.data.worlds.new("BB_ViewsWorld")
    world.color = (0.93, 0.93, 0.93)
    scene.world = world


def _paint_neutral(objs):
    for o in objs:
        o.color = NEUTRAL_GRAY


def _add_camera(scene, name, loc, rot=None, target=None, ortho_scale=None):
    cd = bpy.data.cameras.new(name)
    cam = bpy.data.objects.new(name, cd)
    scene.collection.objects.link(cam)
    cam.location = loc
    if target is not None:
        cam.rotation_euler = (target - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    else:
        cam.rotation_euler = rot
    if ortho_scale is not None:
        cd.type = "ORTHO"
        cd.ortho_scale = ortho_scale
    cd.clip_start = 0.001
    cd.clip_end = 100000.0
    scene.camera = cam
    return cam


def _render(scene, path):
    ov._render_to(scene, path)
    p = Path(path)
    if not p.exists() or p.stat().st_size == 0:
        raise RuntimeError("render produced no file: %s" % path)


# --- views ---------------------------------------------------------------

def view_ortho(scene, dg, objs, a):
    mins, maxs = _world_bounds(objs, dg)
    c = (mins + maxs) / 2.0
    size = maxs - mins
    _setup_workbench(scene, 1024, 1024)
    _paint_neutral(objs)
    reach = max(size) * 2.0 + 1.0
    # name: (camera location, rotation, horizontal extent, vertical extent)
    specs = {
        "front": (c + Vector((0, -reach, 0)), (math.pi / 2, 0, 0), size.x, size.z),
        "side": (c + Vector((reach, 0, 0)), (math.pi / 2, 0, math.pi / 2), size.y, size.z),
        "top": (c + Vector((0, 0, reach)), (0, 0, 0), size.x, size.y),
    }
    images = {}
    for name, (loc, rot, w, h) in specs.items():
        w, h = max(w, 1e-3) * 1.1, max(h, 1e-3) * 1.1
        m = max(w, h)
        scene.render.resolution_x = max(64, int(round(1024 * w / m)))
        scene.render.resolution_y = max(64, int(round(1024 * h / m)))
        cam = _add_camera(scene, "BB_Ortho_" + name, loc, rot=rot, ortho_scale=m)
        rel = "ortho_%s.png" % name
        _render(scene, str(Path(a.renders_dir) / rel))
        images[name] = "renders/views/" + rel
        bpy.data.objects.remove(cam, do_unlink=True)
    return {"status": "ok", "images": images,
            "bounds": {"min": [round(v, 4) for v in mins], "max": [round(v, 4) for v in maxs]}}


def view_wireframe(scene, dg, objs, a):
    stats = _mesh_stats(objs, dg)
    mins, maxs = _world_bounds(objs, dg)
    c = (mins + maxs) / 2.0
    radius = max((maxs - mins).length / 2.0, 0.5)
    hero_cam = scene.camera
    _setup_workbench(scene, 1024, 1024)
    _paint_neutral(objs)
    for o in list(objs):
        sx = sum(abs(v) for v in o.scale) / 3.0 or 1.0
        w = o.copy()
        w.name = "BB_Wire_" + o.name
        for col in o.users_collection:
            col.objects.link(w)
        w.color = (0.0, 0.0, 0.0, 1.0)
        mod = w.modifiers.new("BB_Wire", "WIREFRAME")
        mod.thickness = radius * 0.006 / sx
        mod.use_replace = True
        mod.use_boundary = True
    images = {}
    shots = []
    if hero_cam is not None and hero_cam.type == "CAMERA":
        shots.append(("hero", hero_cam))
    else:
        el = math.radians(25.0)
        d = radius * 3.3
        loc = c + Vector((0, -d * math.cos(el), d * math.sin(el)))
        shots.append(("hero", _add_camera(scene, "BB_WireHero", loc, target=c)))
    el, az, d = math.radians(25.0), math.radians(45.0), radius * 3.3
    loc = c + Vector((d * math.cos(el) * math.sin(az), -d * math.cos(el) * math.cos(az),
                      d * math.sin(el)))
    shots.append(("three_quarter", _add_camera(scene, "BB_WireTQ", loc, target=c)))
    for name, cam in shots:
        scene.camera = cam
        rel = "wireframe_%s.png" % name
        _render(scene, str(Path(a.renders_dir) / rel))
        images[name] = "renders/views/" + rel
    return {"status": "ok", "images": images, "mesh_stats": stats}


def _uv_arrays(o, dg):
    import numpy as np
    eo = o.evaluated_get(dg)
    me = eo.to_mesh()
    try:
        me.transform(o.matrix_world)
        uvl = me.uv_layers.active
        if uvl is None:
            return None
        n = len(me.loops)
        uv = np.zeros(n * 2, dtype=np.float32)
        try:
            uvl.uv.foreach_get("vector", uv)
        except Exception:
            uvl.data.foreach_get("uv", uv)
        uv = uv.reshape(-1, 2)
        co = np.zeros(len(me.vertices) * 3, dtype=np.float32)
        me.vertices.foreach_get("co", co)
        co = co.reshape(-1, 3)
        loop_v = np.zeros(n, dtype=np.int32)
        me.loops.foreach_get("vertex_index", loop_v)
        me.calc_loop_triangles()
        nt = len(me.loop_triangles)
        tl = np.zeros(nt * 3, dtype=np.int32)
        me.loop_triangles.foreach_get("loops", tl)
        tl = tl.reshape(-1, 3)
        poly_start = np.zeros(len(me.polygons), dtype=np.int32)
        me.polygons.foreach_get("loop_start", poly_start)
        poly_total = np.zeros(len(me.polygons), dtype=np.int32)
        me.polygons.foreach_get("loop_total", poly_total)
        return {"uv": uv, "co": co, "loop_v": loop_v, "tri_loops": tl,
                "poly_start": poly_start, "poly_total": poly_total}
    finally:
        eo.to_mesh_clear()


def _islands(d):
    """Island count: faces are joined when they share an edge whose UV endpoints coincide."""
    uv, lv = d["uv"], d["loop_v"]
    ps, pt = d["poly_start"], d["poly_total"]
    parent = list(range(len(ps)))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    seen = {}
    for fi in range(len(ps)):
        start, total = int(ps[fi]), int(pt[fi])
        for k in range(total):
            l0, l1 = start + k, start + (k + 1) % total
            a = (int(lv[l0]), round(float(uv[l0][0]), 4), round(float(uv[l0][1]), 4))
            b = (int(lv[l1]), round(float(uv[l1][0]), 4), round(float(uv[l1][1]), 4))
            key = (a, b) if a <= b else (b, a)
            other = seen.get(key)
            if other is None:
                seen[key] = fi
            else:
                ra, rb = find(fi), find(other)
                if ra != rb:
                    parent[ra] = rb
    return len({find(i) for i in range(len(ps))})


def _raster_uv(d, tri_sel):
    """Coverage-count grid (R x R) of UV triangles inside 0..1 plus the edge mask."""
    import numpy as np
    R = UV_RASTER
    cover = np.zeros((R, R), dtype=np.uint16)
    uv = d["uv"]
    for tri in d["tri_loops"][tri_sel]:
        p = uv[tri] * R
        x0, x1 = int(max(math.floor(p[:, 0].min()), 0)), int(min(math.ceil(p[:, 0].max()), R))
        y0, y1 = int(max(math.floor(p[:, 1].min()), 0)), int(min(math.ceil(p[:, 1].max()), R))
        if x1 <= x0 or y1 <= y0:
            continue
        xs, ys = np.meshgrid(np.arange(x0, x1) + 0.5, np.arange(y0, y1) + 0.5)
        (ax, ay), (bx, by), (cx, cy) = p
        den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
        if abs(den) < 1e-9:
            continue
        w0 = ((by - cy) * (xs - cx) + (cx - bx) * (ys - cy)) / den
        w1 = ((cy - ay) * (xs - cx) + (ax - cx) * (ys - cy)) / den
        # Strict inequalities: pixels centred exactly on a shared edge must not count
        # twice, or abutting islands would read as overlapping.
        inside = (w0 > 1e-6) & (w1 > 1e-6) & (w0 + w1 < 1 - 1e-6)
        cover[y0:y1, x0:x1] += inside.astype(np.uint16)
    return cover


def _write_uv_png(d, cover, path):
    import numpy as np
    R = UV_RASTER
    img = np.ones((R, R, 4), dtype=np.float32)
    img[..., :3] = 0.97
    img[cover >= 1, :3] = (0.55, 0.68, 0.88)
    img[cover >= 2, :3] = (0.92, 0.35, 0.30)
    uv, pl = d["uv"], d["poly_start"]
    pt = d["poly_total"]
    pts = []
    for fi in range(len(pl)):
        s, t = int(pl[fi]), int(pt[fi])
        for k in range(t):
            a, b = uv[s + k], uv[s + (k + 1) % t]
            pts.append((a, b))
        if len(pts) > 150000:
            break
    for a, b in pts:
        n = int(max(abs(b[0] - a[0]), abs(b[1] - a[1])) * R) + 2
        tt = np.linspace(0.0, 1.0, n)
        xs = ((a[0] + (b[0] - a[0]) * tt) * R).astype(int)
        ys = ((a[1] + (b[1] - a[1]) * tt) * R).astype(int)
        ok = (xs >= 0) & (xs < R) & (ys >= 0) & (ys < R)
        img[ys[ok], xs[ok], :3] = (0.05, 0.05, 0.15)
    img[0, :, :3] = img[-1, :, :3] = img[:, 0, :3] = img[:, -1, :3] = (0.2, 0.2, 0.2)
    im = bpy.data.images.new("BB_UV", R, R, alpha=True, float_buffer=False)
    try:
        im.colorspace_settings.name = "sRGB"
        im.pixels.foreach_set(img.reshape(-1))
        im.filepath_raw = path
        im.file_format = "PNG"
        im.save()
    finally:
        bpy.data.images.remove(im)


def view_uv_layout(scene, dg, objs, a):
    import numpy as np
    cands = sorted(objs, key=lambda o: len(o.data.polygons), reverse=True)
    images, per_mesh = [], []
    tot = {"islands": 0, "loops": 0, "outside": 0, "cover1": 0, "cover2": 0}
    dens, wts = [], []
    skipped = 0
    for o in cands:
        if not o.data.uv_layers:
            continue
        if len(per_mesh) >= MAX_UV_MESHES:
            skipped += 1
            continue
        d = _uv_arrays(o, dg)
        if d is None or not len(d["tri_loops"]):
            continue
        uv, co, tl = d["uv"], d["co"], d["tri_loops"]
        lv = d["loop_v"]
        outside_loops = int(np.count_nonzero(((uv < 0.0) | (uv > 1.0)).any(axis=1)))
        p3 = co[lv[tl]]
        a3 = np.linalg.norm(np.cross(p3[:, 1] - p3[:, 0], p3[:, 2] - p3[:, 0]), axis=1) * 0.5
        q = uv[tl]
        a2 = np.abs((q[:, 1, 0] - q[:, 0, 0]) * (q[:, 2, 1] - q[:, 0, 1])
                    - (q[:, 2, 0] - q[:, 0, 0]) * (q[:, 1, 1] - q[:, 0, 1])) * 0.5
        okt = a3 > 1e-12
        dens.append((a2[okt] / a3[okt]))
        wts.append(a3[okt])
        sel = np.arange(len(tl))
        sampled = len(tl) > UV_MAX_TRIS
        if sampled:
            sel = np.linspace(0, len(tl) - 1, UV_MAX_TRIS).astype(int)
        cover = _raster_uv(d, sel)
        c1, c2 = int(np.count_nonzero(cover >= 1)), int(np.count_nonzero(cover >= 2))
        isl = _islands(d)
        rel = "uv_%s.png" % _slug(o.name)
        _write_uv_png(d, cover, str(Path(a.renders_dir) / rel))
        images.append({"object": o.name, "image": "renders/views/" + rel})
        per_mesh.append({
            "object": o.name, "islands": isl, "loops": int(len(uv)),
            "pct_outside_01": round(100.0 * outside_loops / max(len(uv), 1), 2),
            "overlap_pct": round(100.0 * c2 / c1, 2) if c1 else 0.0,
            "overlap_sampled": bool(sampled),
        })
        tot["islands"] += isl
        tot["loops"] += len(uv)
        tot["outside"] += outside_loops
        tot["cover1"] += c1
        tot["cover2"] += c2
    if not images:
        return {"status": "not_needed", "note": "no visible mesh has UVs", "images": []}
    r = np.concatenate(dens)
    w = np.concatenate(wts)
    mean = float((r * w).sum() / w.sum()) if w.sum() > 0 else 0.0
    cv = (float(np.sqrt((w * (r - mean) ** 2).sum() / w.sum()) / mean)
          if mean > 0 else 0.0)
    stats = {
        "meshes": len(per_mesh), "meshes_skipped": skipped,
        "island_count": tot["islands"],
        "pct_outside_01": round(100.0 * tot["outside"] / max(tot["loops"], 1), 2),
        "overlap_pct": round(100.0 * tot["cover2"] / tot["cover1"], 2) if tot["cover1"] else 0.0,
        # Area-weighted coefficient of variation of texel density (UV area / 3D area):
        # 0 = perfectly uniform, larger = more stretching/inconsistent scale.
        "stretch_cv": round(cv, 3),
        "per_mesh": per_mesh,
    }
    return {"status": "ok", "images": images, "uv_stats": stats}


_DEFAULT_NAME = re.compile(
    r"^(Cube|Sphere|UV Sphere|Ico ?Sphere|Cylinder|Cone|Torus|Plane|Circle|Grid|Monkey|"
    r"Suzanne|Empty|Camera|Light|Point|Sun|Spot|Area|Curve|BezierCurve|BezierCircle|"
    r"NurbsCurve|NurbsCircle|Text|Armature|Bone|Lattice|Surface|Metaball|Mball)(\.\d+)?$")
_DEFAULT_MAT = re.compile(r"^Material(\.\d+)?$")


def _rot_scale_unapplied(o):
    q = o.matrix_basis.to_quaternion()
    ang = 2.0 * math.acos(min(1.0, abs(q.w)))
    sc = o.matrix_basis.to_scale()
    return ang > 1e-4, any(abs(s - 1.0) > 1e-4 for s in sc)


def audit_scene(scene, dg):
    objs = list(scene.objects)
    meshes = [o for o in objs if o.type == "MESH"]
    stats = _mesh_stats(meshes, dg)
    default_names = [o.name for o in objs if _DEFAULT_NAME.match(o.name)]
    rot = scl = 0
    for o in meshes:
        r, s = _rot_scale_unapplied(o)
        rot += r
        scl += s
    bases = {}
    for m in bpy.data.materials:
        bases.setdefault(re.sub(r"\.\d{3}$", "", m.name), []).append(m.name)
    dup = sum(len(v) - 1 for v in bases.values())
    orphans = {}
    for attr in ("meshes", "materials", "images", "node_groups", "textures", "curves",
                 "lights", "cameras", "actions", "collections"):
        coll = getattr(bpy.data, attr, None)
        if coll is None:
            continue
        n = sum(1 for b in coll if b.users - (1 if b.use_fake_user else 0) <= 0)
        if n:
            orphans[attr] = n
    return {
        "objects": len(objs), "mesh_objects": len(meshes),
        "default_named_objects": len(default_names),
        "default_name_examples": default_names[:10],
        "default_named_materials": sum(1 for m in bpy.data.materials if _DEFAULT_MAT.match(m.name)),
        "unapplied_rotation": rot, "unapplied_scale": scl,
        "duplicate_materials": dup,
        # Orphans are measured on the saved .blend: Blender drops zero-user datablocks on
        # save, so only fake-user (or otherwise retained) orphans can appear here.
        "orphan_datablocks": sum(orphans.values()), "orphans_by_type": orphans,
        "total_tris": stats["tris"], "ngons": stats["ngons"],
        "non_manifold_edges": stats["non_manifold_edges"],
        "meshes_without_uv": stats["meshes_without_uv"],
    }


def view_audit(scene, dg, objs, a):
    return {"status": "ok", "scene": audit_scene(scene, dg)}


def view_material_closeup(scene, dg, objs, a):
    def area(o):
        bm = _eval_bm(o, dg)
        try:
            return sum(f.calc_area() for f in bm.faces)
        finally:
            bm.free()

    target = max(objs, key=area)
    mins, maxs = _world_bounds([target], dg)
    c = (mins + maxs) / 2.0
    diag = max((maxs - mins).length, 1e-3)
    eo = target.evaluated_get(dg)
    inv = target.matrix_world.inverted()
    view_dir = Vector((0.0, -math.cos(math.radians(25)), math.sin(math.radians(25))))
    origin = c + view_dir * diag * 3.0
    o_l = inv @ origin
    d_l = (inv.to_3x3() @ (c - origin)).normalized()
    ok, loc, nrm, _ = eo.ray_cast(o_l, d_l)
    if ok:
        p = target.matrix_world @ loc
        n = (target.matrix_world.to_3x3().inverted().transposed() @ nrm).normalized()
        out = (n * 0.6 + view_dir * 0.4).normalized()
    else:
        p, out = c, view_dir
    dist = diag * 0.28  # ~20% of the object's diagonal across the frame (50mm lens)
    ns = _args_ns(a)
    ov._configure_render(scene, ns)
    restore = ov._apply_neutral_rig(scene)
    cam = _add_camera(scene, "BB_Closeup", p + out * dist, target=p)
    cam.data.clip_start = dist * 0.01
    path = str(Path(a.renders_dir) / "material_closeup.png")
    try:
        _render(scene, path)
    finally:
        restore()
    return {"status": "ok", "image": "renders/views/material_closeup.png", "object": target.name,
            "surface_hit": bool(ok)}


KIT_PREFIX = "kit_"


def _descendants(root):
    out, stack = [], [root]
    while stack:
        o = stack.pop()
        out.append(o)
        stack.extend(o.children)
    return out


def _outermost_kit(scene):
    """kit_* objects with no kit_* ancestor, by name (a kit grouped under an empty still counts)."""
    def nested(o):
        p = o.parent
        while p is not None:
            if p.name.startswith(KIT_PREFIX):
                return True
            p = p.parent
        return False
    return sorted((o for o in scene.objects if o.name.startswith(KIT_PREFIX) and not nested(o)),
                  key=lambda o: o.name)


def _bake_item(root, dg):
    """Evaluated, world-space meshes for one kit item (modifiers, curves, instances included).
    Returns (meshes, tris, materials, mins, maxs); meshes are temp datablocks the caller frees."""
    import numpy as np
    tree = {o.name for o in _descendants(root)}
    meshes, tris, mats = [], 0, []
    lo = np.full(3, np.inf)
    hi = np.full(3, -np.inf)
    # Curves/text/etc. evaluate to a mesh exposed BOTH as the object itself and as an
    # instance parented to it; keep only the instance so geometry is not counted twice.
    instancers = {i.parent.original.name for i in dg.object_instances
                  if i.is_instance and i.parent is not None}
    for inst in dg.object_instances:
        ev = inst.object
        if (not inst.is_instance and ev.type != "MESH" and ev.original.name in instancers):
            continue
        owner = (inst.parent.original if inst.is_instance and inst.parent is not None
                 else ev.original)
        if owner.name not in tree or owner.hide_render or ev.type not in ov.GEOMETRY_TYPES:
            continue
        try:
            me = bpy.data.meshes.new_from_object(ev, depsgraph=dg)
        except Exception:
            continue
        if me is None or not me.vertices:
            if me is not None:
                bpy.data.meshes.remove(me)
            continue
        me.transform(inst.matrix_world)
        me.calc_loop_triangles()
        tris += len(me.loop_triangles)
        co = np.empty(len(me.vertices) * 3)
        me.vertices.foreach_get("co", co)
        co = co.reshape(-1, 3)
        lo, hi = np.minimum(lo, co.min(axis=0)), np.maximum(hi, co.max(axis=0))
        for m in me.materials:
            if m is not None and m.name not in mats:
                mats.append(m.name)
        meshes.append(me)
    if not meshes:
        return [], 0, [], None, None
    return meshes, tris, mats, Vector(lo.tolist()), Vector(hi.tolist())


def _scene_state(scene):
    return sorted((o.name, tuple(round(v, 6) for row in o.matrix_world for v in row),
                   o.hide_render, o.hide_viewport) for o in scene.objects
                  if not o.name.startswith("BB_"))


def _fit_perspective(scene, cam, corners, direction, c, radius):
    """Back the camera off along `direction` until every corner is inside the frame."""
    from bpy_extras.object_utils import world_to_camera_view
    d = radius * 1.5
    for _ in range(60):
        cam.location = c + direction * d
        cam.rotation_euler = (c - cam.location).to_track_quat("-Z", "Y").to_euler()
        bpy.context.view_layer.update()
        pts = [world_to_camera_view(scene, cam, p) for p in corners]
        if all(0.04 <= q.x <= 0.96 and 0.04 <= q.y <= 0.96 and q.z > 0 for q in pts):
            return d
        d *= 1.1
    return d


def view_lineup(scene, dg, objs, a):
    kit = _outermost_kit(scene)
    if not kit:
        return {"status": "not_needed", "reason": "no objects named %s*" % KIT_PREFIX}
    items = []
    before = _scene_state(scene)
    try:
        for root in kit:
            meshes, tris, mats, mins, maxs = _bake_item(root, dg)
            if not meshes:
                items.append({"name": root.name, "error": "no renderable geometry"})
                continue
            tree = _descendants(root)
            rr, rs = _rot_scale_unapplied(root)
            tr = ts = False
            for o in tree:
                r, s = _rot_scale_unapplied(o)
                tr, ts = tr or r, ts or s
            anchor = Vector(((mins.x + maxs.x) / 2.0, (mins.y + maxs.y) / 2.0, mins.z))
            off = root.matrix_world.translation - anchor
            items.append({
                "name": root.name,
                "dimensions_m": [round(v, 4) for v in (maxs - mins)],
                "triangles": tris,
                "materials": sorted(mats),
                "rotation_applied": not rr, "scale_applied": not rs,
                "tree_rotation_applied": not tr, "tree_scale_applied": not ts,
                "origin_offset_from_base_center_m": [round(v, 4) for v in off],
                "origin_offset_distance_m": round(off.length, 4),
                "base_z_m": round(mins.z, 4),
                "_meshes": meshes, "_mins": mins, "_maxs": maxs,
            })
        good = [i for i in items if "_meshes" in i]
        result = {
            "status": "ok" if good else "failed",
            "items": [{k: v for k, v in i.items() if not k.startswith("_")} for i in items],
        }
        tris_l = [i["triangles"] for i in good]
        per_mats = [set(i["materials"]) for i in good]
        all_mats = set().union(*per_mats) if per_mats else set()
        result["kit"] = {
            "item_count": len(items),
            "distinct_materials": len(all_mats),
            "materials_used_by_one_item": sorted(
                m for m in all_mats if sum(m in s for s in per_mats) == 1),
            "triangles_min": min(tris_l) if tris_l else None,
            "triangles_max": max(tris_l) if tris_l else None,
            "items_without_geometry": [i["name"] for i in items if "_meshes" not in i],
            "triangles_note": "evaluated at viewport subdivision levels, instances included",
        }
        if not good:
            result["error"] = "no kit item has renderable geometry"
            return result
        _render_lineup(scene, good, a, result)
        result["scene_unchanged"] = _scene_state(scene) == before
        return result
    finally:
        for i in items:
            for me in i.get("_meshes", []):
                if me.name in bpy.data.meshes:
                    bpy.data.meshes.remove(me)


def _render_lineup(scene, good, a, result):
    """Row of baked copies (the authored objects are only hidden, never moved), tallest first
    so the three-quarter camera on the +X side never has a tall item behind a short one."""
    gap = 0.3 * max(max(i["_maxs"] - i["_mins"]) for i in good)
    placed = []
    cursor = 0.0
    for i in sorted(good, key=lambda i: (-(i["_maxs"].z - i["_mins"].z), i["name"])):
        mins, maxs = i["_mins"], i["_maxs"]
        shift = Vector((cursor - mins.x, -(mins.y + maxs.y) / 2.0, 0.0))
        for k, me in enumerate(i["_meshes"]):
            ob = bpy.data.objects.new("BB_Lineup_%s_%d" % (i["name"], k), me)
            scene.collection.objects.link(ob)
            ob.location = shift
        placed.append((mins + shift, maxs + shift))
        cursor += (maxs.x - mins.x) + gap
    lo = Vector((min(p[0][k] for p in placed) for k in range(3)))
    hi = Vector((max(p[1][k] for p in placed) for k in range(3)))
    c, size = (lo + hi) / 2.0, hi - lo
    corners = [Vector((x, y, z)) for x in (lo.x, hi.x) for y in (lo.y, hi.y) for z in (lo.z, hi.z)]
    hidden = {o.name: o.hide_render for o in scene.objects if not o.name.startswith("BB_")}
    restore_rig = None
    try:
        for name in hidden:
            bpy.data.objects[name].hide_render = True
        bpy.context.view_layer.update()
        ov._configure_render(scene, _args_ns(a))
        scene.render.resolution_x, scene.render.resolution_y = 1600, 900
        restore_rig = ov._apply_neutral_rig(scene)
        images = {}
        reach = max(size) * 3.0 + 2.0
        w = max(size.x * 1.1, size.z * 1.1 * 16.0 / 9.0, 0.1)
        cam = _add_camera(scene, "BB_LineupFront", c + Vector((0, -reach, 0)),
                          rot=(math.pi / 2, 0, 0), ortho_scale=w)
        cam.data.clip_end = reach * 4
        _render(scene, str(Path(a.renders_dir) / "lineup_front.png"))
        images["front"] = "renders/views/lineup_front.png"
        bpy.data.objects.remove(cam, do_unlink=True)
        el, az = math.radians(28.0), math.radians(35.0)
        direction = Vector((math.cos(el) * math.sin(az), -math.cos(el) * math.cos(az),
                            math.sin(el)))
        cam = _add_camera(scene, "BB_LineupTQ", c, rot=(0, 0, 0))
        d = _fit_perspective(scene, cam, corners, direction, c, size.length / 2.0)
        cam.data.clip_end = d * 4
        _render(scene, str(Path(a.renders_dir) / "lineup_three_quarter.png"))
        images["three_quarter"] = "renders/views/lineup_three_quarter.png"
        result["images"] = images
    finally:
        if restore_rig:
            restore_rig()
        for name, was in hidden.items():
            bpy.data.objects[name].hide_render = was
        for o in list(bpy.data.objects):
            if o.name.startswith("BB_Lineup"):
                bpy.data.objects.remove(o, do_unlink=True)


VIEWS = {
    "ortho": view_ortho, "wireframe": view_wireframe, "uv_layout": view_uv_layout,
    "audit": view_audit, "material_closeup": view_material_closeup, "lineup": view_lineup,
}
NEEDS_MESH = {"ortho", "wireframe", "uv_layout", "material_closeup"}


def _snapshot(scene):
    vs = scene.view_settings
    return {"camera": scene.camera, "world": scene.world,
            "view_transform": vs.view_transform, "look": vs.look,
            "exposure": vs.exposure, "gamma": vs.gamma}


def _restore(scene, saved):
    scene.camera = saved["camera"]
    scene.world = saved["world"]
    vs = scene.view_settings
    for key in ("view_transform", "look", "exposure", "gamma"):
        try:
            setattr(vs, key, saved[key])
        except Exception:
            pass


def _run_view(name, a, fn, scene, dg, objs):
    try:
        return fn(scene, dg, objs, a)
    except Exception as exc:
        _log("%s failed: %s" % (name, traceback.format_exc()))
        return {"status": "failed", "error": "%s: %s" % (type(exc).__name__, exc)}


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--renders-dir", default="")
    p.add_argument("--report", required=True, type=Path)
    p.add_argument("--views", required=True)
    p.add_argument("--resolution", type=int, default=1024)
    p.add_argument("--samples", type=int, default=64)
    p.add_argument("--engine", default="CYCLES")
    p.add_argument("--device", default="GPU")
    p.add_argument("--compute-backend", default="AUTO")
    a = p.parse_args(argv)
    a.renders_dir = a.renders_dir or str(a.report.parent)
    Path(a.renders_dir).mkdir(parents=True, exist_ok=True)

    report = {"schema_version": 1, "blender_version": bpy.app.version_string, "views": {}}
    scene = bpy.context.scene
    names = [v for v in a.views.split(",") if v]
    names.sort(key=lambda n: n != "audit")  # audit reads the pristine scene, so first
    # Views swap the camera, world and view transform; each must start from the
    # scene as authored, so snapshot now and restore after every view.
    saved = _snapshot(scene)

    def _write_report():
        a.report.parent.mkdir(parents=True, exist_ok=True)
        a.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    _write_report()
    for name in names:
        fn = VIEWS.get(name)
        if fn is None:
            report["views"][name] = {"status": "failed", "error": "unknown view"}
            _write_report()
            continue
        # Each view mutates scene render settings/objects freely; the file is never saved,
        # but views must not see each other's temp objects, so rebuild the graph per view.
        dg = bpy.context.evaluated_depsgraph_get()
        objs = _visible_meshes(scene)
        if name in NEEDS_MESH and not objs:
            report["views"][name] = {"status": "not_needed", "note": "no visible mesh objects"}
            _write_report()
            continue
        report["views"][name] = _run_view(name, a, fn, scene, dg, objs)
        # Restore a clean state for the next view: reopen would be costly, so only drop
        # the temp cameras/wire copies this script made.
        for o in list(bpy.data.objects):
            if o.name.startswith("BB_"):
                bpy.data.objects.remove(o, do_unlink=True)
        _restore(scene, saved)
        _write_report()  # a later view's timeout/crash must not lose finished views
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
