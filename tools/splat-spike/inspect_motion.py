# User intent: 4D-splat video spike - describe exactly what moves in one run's scene (per object: kind of motion,
# point/curve/instance counts and world bounds over every frame, GN time nodes, materials that matter for splats)
# so we can size a multi-view-video 4D splat job. Headless Blender, CPU only, no renders.
"""blender -b --factory-startup <scene.blend> --python inspect_motion.py -- --out motion.json [--step 1]"""
import json
import sys

import bpy

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
opts = dict(zip(argv[0::2], argv[1::2]))
out = opts.get("--out", "motion.json")
step = int(opts.get("--step", "1"))
sc = bpy.context.scene
dg = bpy.context.evaluated_depsgraph_get()


def bounds(ob_eval):
    from mathutils import Vector
    lo = [1e18] * 3
    hi = [-1e18] * 3
    for c in ob_eval.bound_box:
        w = ob_eval.matrix_world @ Vector(c)
        for i in range(3):
            lo[i] = min(lo[i], w[i]); hi[i] = max(hi[i], w[i])
    return [round(v, 4) for v in lo + hi]


def geo_counts(ob_eval):
    d = {}
    data = ob_eval.data
    if ob_eval.type == "MESH":
        d["verts"] = len(data.vertices); d["polys"] = len(data.polygons)
    elif ob_eval.type == "CURVES":
        d["curves"] = len(data.curves); d["points"] = len(data.points)
    elif ob_eval.type == "POINTCLOUD":
        d["points"] = len(data.points)
    return d


objs = [o for o in sc.objects if not o.hide_render]
info = {}
for o in objs:
    mods = []
    for m in o.modifiers:
        e = {"type": m.type, "name": m.name, "show_render": m.show_render}
        if m.type == "NODES" and m.node_group:
            e["group"] = m.node_group.name
            e["node_types"] = sorted({n.bl_idname for n in m.node_group.nodes})
        if m.type == "PARTICLE_SYSTEM":
            p = m.particle_system.settings
            e.update(particle=dict(type=p.type, count=p.count, frame_start=p.frame_start, frame_end=p.frame_end, lifetime=p.lifetime, render_type=p.render_type))
        mods.append(e)
    mats = []
    for s in getattr(o, "material_slots", []):
        mt = s.material
        if mt is None:
            continue
        d = {"name": mt.name}
        if mt.use_nodes:
            out_n = [n for n in mt.node_tree.nodes if n.bl_idname == "ShaderNodeOutputMaterial"]
            kinds = sorted({n.bl_idname.replace("ShaderNode", "") for n in mt.node_tree.nodes})
            d["nodes"] = kinds
            if out_n and out_n[0].inputs["Volume"].is_linked:
                d["volume"] = True
            for n in mt.node_tree.nodes:
                if n.bl_idname == "ShaderNodeBsdfPrincipled":
                    d["transmission"] = round(n.inputs["Transmission Weight"].default_value, 3)
                    d["alpha"] = round(n.inputs["Alpha"].default_value, 3)
                    d["roughness"] = round(n.inputs["Roughness"].default_value, 3)
        mats.append(d)
    info[o.name] = {"type": o.type, "parent": o.parent.name if o.parent else None, "modifiers": mods, "materials": mats, "frames": {}}

frames = list(range(sc.frame_start, sc.frame_end + 1, step))
inst_counts = {}
for f in frames:
    sc.frame_set(f)
    dg = bpy.context.evaluated_depsgraph_get()
    per = {}
    for inst in dg.object_instances:
        if inst.is_instance:
            k = inst.parent.original.name if inst.parent else "?"
            per[k] = per.get(k, 0) + 1
    inst_counts[f] = per
    for o in objs:
        oe = o.evaluated_get(dg)
        try:
            rec = {"bbox": bounds(oe)}
            rec.update(geo_counts(oe))
        except Exception as ex:
            rec = {"err": str(ex)}
        info[o.name]["frames"][f] = rec

cams = [{"name": c.name, "lens": c.data.lens, "animated": bool(c.animation_data)} for c in sc.objects if c.type == "CAMERA"]
r = sc.render
res = {
    "frame_start": sc.frame_start, "frame_end": sc.frame_end, "fps": r.fps / r.fps_base,
    "camera": sc.camera.name if sc.camera else None, "cameras": cams,
    "engine": r.engine, "res": [r.resolution_x, r.resolution_y], "film_transparent": r.film_transparent,
    "motion_blur": r.use_motion_blur,
    "world": sc.world.name if sc.world else None,
    "lights": [{"name": l.name, "type": l.data.type, "energy": l.data.energy} for l in sc.objects if l.type == "LIGHT"],
    "objects": info, "instances_per_frame": inst_counts,
}
with open(out, "w") as fh:
    json.dump(res, fh)
print("[inspect_motion] wrote", out, len(objs), "objects", len(frames), "frames")
