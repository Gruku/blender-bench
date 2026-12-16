# User intent: prove in real headless Blender (no renders: --dry-run plans poses only, a few seconds) that operator-marked
# weak views are planned like the main cameras: each anchor becomes a focus region the coverage planner covers (a subject's
# rear arc, a flat sign's front hemisphere) within the scene bounds and reach, the marked pose is verbatim and held out,
# the budget is shared across anchors, and a plan without anchors is untouched.  Prints one line "RESULT {...}".
# Run: blender -b --factory-startup --python anchor_checks.py
import json
import math
import os
import runpy
import sys
import tempfile

import bpy
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

HERE = os.path.dirname(os.path.abspath(__file__))
RV = os.path.join(os.path.dirname(HERE), "render_views.py")
sys.path.insert(0, os.path.dirname(HERE))
import anchor_views as av  # noqa: E402

PLANNER = "coverage,hero=0.4,points=4000,shell_dirs=30,hero_nb=60,interior=40,detail=60,focus_dirs=36"
SUBJECT = [{"id": "back", "position": [-4.5, 1.5, 1.5], "target": [0.0, 0.0, 0.6], "fov_deg": 50.0},
           {"id": "side", "position": [1.0, 4.0, 1.0], "target": [0.0, 0.0, 0.5], "fov_deg": 45.0}]
SIGN = [{"id": "sign", "position": [2.5, 8.0, 1.6], "target": [0.0, 3.0, 1.2], "fov_deg": 45.0}]
FRAC = 0.65


def cube(name, loc, size):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc)
    bpy.context.active_object.name = name
    bpy.context.active_object.scale = size


def scene(kind):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = bpy.context.scene
    cube("Floor", (0, 0, -0.5), (12, 12, 1))
    if kind == "subject":
        cube("Cube", (0, 0, 0.5), (1, 1, 1))
        cube("Post", (1.5, 1.0, 1.0), (0.2, 0.2, 2.0))
        look = (0, 0, 0.5)
    else:  # a flat, thin sign facing +Y, with a few props so it is not the only thing in the scene
        cube("Sign", (0, 3.0, 1.2), (2.0, 0.05, 1.2))
        cube("Crate", (-2.5, -1.0, 0.4), (0.8, 0.8, 0.8))
        cube("Post", (3.0, 0.5, 1.0), (0.2, 0.2, 2.0))
        look = (0, 1.0, 0.8)
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
    s.collection.objects.link(cam)
    cam.location = (6, -2, 2)
    cam.rotation_euler = (Vector(look) - Vector(cam.location)).to_track_quat("-Z", "Y").to_euler()
    s.camera = cam


def run_rv(out, *args, every="5"):
    argv = sys.argv
    sys.argv = ["blender", "--", "--out", out, "--res", "32", "--samples", "1", "--points", "4000", "--dry-run",
                "--planner", PLANNER, "--heldout-every", every, "--transparent", *args]
    try:
        runpy.run_path(RV, run_name="render_views_check")
    finally:
        sys.argv = argv
    with open(os.path.join(out, "views.json")) as f:
        return json.load(f)


def scene_bvh():
    dg = bpy.context.evaluated_depsgraph_get()
    verts, tris = [], []
    for o in bpy.context.scene.objects:
        if o.type != "MESH":
            continue
        me = o.evaluated_get(dg).to_mesh()
        base = len(verts)
        verts += [o.matrix_world @ v.co for v in me.vertices]
        me.calc_loop_triangles()
        tris += [tuple(base + i for i in t.vertices) for t in me.loop_triangles]
    lo = Vector((min(v.x for v in verts), min(v.y for v in verts), min(v.z for v in verts)))
    hi = Vector((max(v.x for v in verts), max(v.y for v in verts), max(v.z for v in verts)))
    return BVHTree.FromPolygons(verts, tris), (lo, hi)


def cam_pos(v):
    return Vector(Matrix(v["matrix_world"]).to_translation())


def focus_report(views, plan, anchor_id, bvh, bounds):
    """Numbers about one anchor's trained cameras: where they sit relative to its region (axis, half angle), how far
    they spread, how close they get to a surface, whether they stay in the bounds, and where they look."""
    item = [i for i in plan["anchors"]["items"] if i["id"] == anchor_id][0]
    reg = item["region"]
    centre, axis = Vector(reg["center"]), Vector(reg["axis"]).normalized()
    nb = [v for v in views if v.get("picked_by") == "anchor" and v["anchor"] == anchor_id and v["kind"] == "anchor_nb"]
    angs, sectors, dists, surf, aim = [], set(), [], [], []
    a = axis.cross(Vector((0, 0, 1)) if abs(axis.z) < 0.9 else Vector((1, 0, 0))).normalized()
    b = axis.cross(a)
    pad = av.BOUNDS_PAD * max(bounds[1] - bounds[0])
    in_bounds = True
    for v in nb:
        p = cam_pos(v)
        u = (p - centre).normalized()
        angs.append(math.degrees(axis.angle(u)))
        sectors.add(int(((math.atan2(u.dot(b), u.dot(a)) + math.pi) / (2 * math.pi)) * 8) % 8)
        dists.append((p - centre).length)
        hit = bvh.find_nearest(p)
        surf.append(hit[3] if hit[0] is not None else 1e9)
        fwd = Matrix(v["matrix_world"]).to_3x3() @ Vector((0, 0, -1))
        aim.append(math.degrees(fwd.angle(centre - p)))
        in_bounds = in_bounds and all(bounds[0][i] - pad - 1e-6 <= p[i] <= bounds[1][i] + pad + 1e-6 for i in range(3))
    n = max(len(nb), 1)
    return {"id": anchor_id, "n": len(nb), "asked": item["asked"], "flat": reg["flat"], "half_deg": reg["half_deg"],
            "region_points": reg["n"], "radius": round(reg["radius"], 3), "coherence": reg["coherence"],
            "max_angle_from_axis": round(max(angs), 1) if angs else None, "min_angle_from_axis": round(min(angs), 1) if angs else None,
            "share_over_45": round(sum(1 for x in angs if x > 45) / n, 2), "share_under_30": round(sum(1 for x in angs if x < 30) / n, 2),
            "sectors": len(sectors), "min_dist_to_centre": round(min(dists), 3) if dists else None,
            "min_dist_to_surface": round(min(surf), 4) if surf else None, "in_bounds": in_bounds,
            "max_aim_deg": round(max(aim), 1) if aim else None, "distinct_poses": len({tuple(round(x, 3) for x in cam_pos(v)) for v in nb})}


root = tempfile.mkdtemp(prefix="anchor_checks_")
out = {}
for kind, anchors in (("subject", SUBJECT), ("sign", SIGN)):
    d1, d2, d3 = (os.path.join(root, kind + n) for n in ("_base", "_grown", "_plain"))
    scene(kind)
    v1 = run_rv(d1, "--views", "14")
    spec = os.path.join(root, kind + "_anchors.json")
    with open(spec, "w") as f:
        json.dump({"items": anchors, "frac": FRAC, "per_max": 100}, f)
    base = os.path.join(d1, "views.json")
    scene(kind)
    v2 = run_rv(d2, "--views", "34", "--extend", base, "--anchors", spec)
    scene(kind)
    v3 = run_rv(d3, "--views", "34", "--extend", base)
    scene(kind)
    bvh, bounds = scene_bvh()
    # no ordinary held-out views at all (heldout-every 0): one trained view is still held out next to the marked poses
    scene(kind)
    v4 = run_rv(os.path.join(root, kind + "_noheld"), "--views", "34", "--extend", base, "--anchors", spec, every="0")
    kinds4 = {v["name"]: v["kind"] for v in v4["views"]}
    n1 = len(v1["views"])
    new = v2["views"][n1:]
    marked = [v for v in new if v.get("picked_by") == "anchor"]
    own = [v for v in marked if v["kind"] == "anchor"]
    reports = [focus_report(new, v2["plan"], a["id"], bvh, bounds) for a in anchors]
    out[kind] = {
        "n1": n1, "n2": len(v2["views"]), "n_plain": len(v3["views"]), "added": len(new),
        "prefix_verbatim": all(a["matrix_world"] == b["matrix_world"] for a, b in zip(v1["views"], v2["views"])),
        "marked_first": [v.get("picked_by") for v in new[:len(marked)]] == ["anchor"] * len(marked),
        "n_marked": len(marked), "plan_anchors": v2["plan"]["anchors"]["n"], "asked": [r["asked"] for r in reports],
        "own_pose_verbatim": [[round(x, 3) for x in (v["matrix_world"][0][3], v["matrix_world"][1][3], v["matrix_world"][2][3])] for v in own]
                             == [a["position"] for a in anchors],
        "own_held_out": all(v["name"] in v2["heldout"] for v in own) and len(own) == len(anchors),
        "neighbours_trained": not any(v["name"] in v2["heldout"] for v in marked if v["kind"] == "anchor_nb"),
        "selected": v2["plan"]["selected"], "candidates": v2["plan"]["candidates"],
        "plain_marked": sum(1 for v in v3["views"] if v.get("picked_by") == "anchor"),
        "plain_has_anchor_key": "anchors" in v3["plan"], "plain_has_focus": v3["plan"]["candidates"].get("focus", 0) > 0
                                or "focus" in v3["plan"]["selected"],
        "reports": reports,
        "heldout_kinds_without_every": sorted(kinds4[n] for n in v4["heldout"]),
        "heldout_kinds": sorted({kinds[n] for n in v2["heldout"]}) if (kinds := {v["name"]: v["kind"] for v in v2["views"]}) else [],
    }
print("RESULT " + json.dumps(out))
