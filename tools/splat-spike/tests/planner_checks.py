# User intent: prove the importance planner (view_planner.py --planner importance + render_views.py) on synthetic scenes in
# seconds: views see the subject, a room keeps its non-context cameras inside, context and look-up floors hold, hero is
# view 0 and never held out, and the coverage planner's poses did not change. Prints one JSON line "RESULT {...}".
# Run: blender -b --factory-startup --python planner_checks.py   (env PLANNER_RV=<render_views.py> picks another script)
import hashlib
import json
import math
import os
import runpy
import sys
import tempfile
import time

import bpy
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
RV = os.environ.get("PLANNER_RV") or os.path.join(os.path.dirname(HERE), "render_views.py")


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    return bpy.context.scene


def box(name, center, size):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=center)
    ob = bpy.context.active_object
    ob.name = name
    ob.scale = size
    return ob


def camera(scene, loc, target):
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
    scene.collection.objects.link(cam)
    cam.location = loc
    cam.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    scene.camera = cam
    return cam


def floor_cube_scene():
    s = reset()
    box("Floor", (0, 0, -0.5), (480, 480, 1))
    box("Cube", (0, 0, 0.5), (1, 1, 1))
    camera(s, (10, 0, 1.5), (0, 0, 0.5))
    return s


def room_scene():
    s = reset()
    box("Ground", (0, 0, -0.05), (24, 24, 0.1))
    box("Ceil", (0, 0, 3.1), (6.4, 6.4, 0.2))
    box("WallW", (-3.1, 0, 1.5), (0.2, 6.4, 3))
    box("WallS", (0, -3.1, 1.5), (6.4, 0.2, 3))
    box("WallE", (3.1, 0, 1.5), (0.2, 6.4, 3))
    box("WallN", (0, 3.1, 1.5), (6.4, 0.2, 3))
    box("Table", (0, 1.5, 0.5), (1.2, 0.8, 1.0))
    camera(s, (0, -2.5, 1.5), (0, 1.5, 0.9))
    return s


def room_window_garden_scene():
    """Room whose north wall has a 1.5 m opening (wider than 2x clearance, so R leaks outdoors) and a garden behind it."""
    s = reset()
    box("Ground", (0, 0, -0.05), (40, 40, 0.1))
    box("Ceil", (0, 0, 3.1), (6.4, 6.4, 0.2))
    box("WallW", (-3.1, 0, 1.5), (0.2, 6.4, 3))
    box("WallS", (0, -3.1, 1.5), (6.4, 0.2, 3))
    box("WallE", (3.1, 0, 1.5), (0.2, 6.4, 3))
    box("WallNl", (-1.975, 3.1, 1.5), (2.45, 0.2, 3))
    box("WallNr", (1.975, 3.1, 1.5), (2.45, 0.2, 3))
    box("WallNb", (0, 3.1, 0.4), (1.5, 0.2, 0.8))
    box("WallNt", (0, 3.1, 2.6), (1.5, 0.2, 0.8))
    box("Table", (0, 1.5, 0.5), (1.2, 0.8, 1.0))
    for i, (x, y) in enumerate([(-4, 6), (0, 8), (4, 6), (-2, 11), (2, 12)]):  # garden: fine-detail objects beyond the wall
        box("Garden%d" % i, (x, y, 0.5 + 0.3 * i), (0.6, 0.6, 1.0 + 0.6 * i))
    camera(s, (0, -2.5, 1.5), (0, 1.5, 0.9))
    return s


LAST_OUT = [None]


def run_rv(*args):
    out = tempfile.mkdtemp(prefix="planner_checks_")
    LAST_OUT[0] = out
    argv = sys.argv
    sys.argv = ["blender", "--", "--out", out, "--dry-run", "--res", "256", "--points", "6000", *args]
    t0 = time.time()
    try:
        runpy.run_path(RV, run_name="render_views_check")
    finally:
        sys.argv = argv
    with open(os.path.join(out, "views.json")) as f:
        v = json.load(f)
    return v, round(time.time() - t0, 1)


def pose_hash(v):
    key = json.dumps([[v_["kind"], [[round(x, 5) for x in r] for r in v_["matrix_world"]], round(v_["hfov_deg"], 4)]
                      for v_ in v["views"]])
    return hashlib.sha1(key.encode()).hexdigest()[:16]


def sees(scene, cam_mw, hfov_deg, target, name):
    """Independent of the planner: target in the frustum and the first hit towards it is the named object."""
    mw = Matrix(cam_mw)
    loc = mw.to_translation()
    pc = mw.inverted() @ Vector(target)
    t = math.tan(math.radians(hfov_deg) / 2)
    if pc.z >= 0 or abs(pc.x) > t * -pc.z or abs(pc.y) > t * -pc.z:
        return False
    d = (Vector(target) - loc)
    ok, _l, _n, _i, ob, _m = scene.ray_cast(bpy.context.evaluated_depsgraph_get(), loc, d.normalized(), distance=d.length + 1.0)
    return bool(ok and ob.name == name)


def outside_room(p):
    return abs(p[0]) > 3.0 or abs(p[1]) > 3.0 or p[2] > 3.0 or p[2] < 0.0


IMP = ["--planner", "importance,cands=300,detail=100", "--views", "80"]
out = {}

ONLY = os.environ.get("PLANNER_ONLY", "")  # "coverage": just the pose hash (used against the pre-change code)
if ONLY != "coverage":
    # (a) floor + cube
    s = floor_cube_scene()
    v, t = run_rv(*IMP)
    cube = (0, 0, 0.5)
    see = [sees(s, w["matrix_world"], w["hfov_deg"], cube, "Cube") for w in v["views"]]
    n_see = sum(see)
    see_by_kind = {k: [sum(x for x, w in zip(see, v["views"]) if w["kind"] == k), v["counts"][k]] for k in v["counts"]}
    p = v["plan"]
    out["a"] = {"seconds": t, "n": len(v["views"]), "see_frac": n_see / len(v["views"]), "see_by_kind": see_by_kind, "ratio": v["radius"] / p["hero_dist"],
                "radius": v["radius"], "method": v["subject"]["method"], "lookup_frac": p["lookup_frac"],
                "context_frac": p["context_frac"], "importance_covered": p["importance_covered"],
                "selected": p["selected"], "has_scene_keys": all(k in v for k in ("scene_center", "scene_radius", "scene_bounds", "scene_model", "viewer_dist")),
                "kinds": v["counts"], "hero_first": v["views"][0]["kind"] == "hero",
                "hero_heldout": v["views"][0]["name"] in v["heldout"], "n_heldout": len(v["heldout"]),
                "all_have_pitch": all("pitch_deg" in w and "render_s" in w and "component" in w for w in v["views"]),
                "pitch_gt5": sum(w["pitch_deg"] > 5 for w in v["views"]), "hero_dist": p["hero_dist"]}

    # (a2) phase 2 knobs: the default plan is pinned (pose hash), hero_cap caps the main-camera-anchored share,
    # --hires-frac re-sizes cameras without moving any pose
    out["a"]["pose_hash"] = pose_hash(v)
    anch = lambda vv: sum(w["kind"] in ("hero", "hero_nb", "idle") for w in vv["views"]) / len(vv["views"])  # noqa: E731
    out["a"]["anchored_frac"] = anch(v)
    if not os.environ.get("PLANNER_SKIP_KNOBS"):  # set when pointing PLANNER_RV at the pre-phase-2 planner
      out["a"]["res_need_ok"] = len(v["plan"]["res_need"]) == len(v["views"]) - 1 and all(0 <= x <= 1 for x in v["plan"]["res_need"])
      out["a"]["any_view_res_key"] = any("res" in w for w in v["views"])
      vc, _t = run_rv("--planner", "importance,cands=300,detail=100,hero_cap=0.35", "--views", "80")
      out["cap"] = {"anchored_frac": anch(vc), "plan_anchored_frac": vc["plan"]["hero_anchored_frac"], "n": len(vc["views"]),
                    "hero_first": vc["views"][0]["kind"] == "hero", "lookup_frac": vc["plan"]["lookup_frac"],
                    "context_frac": vc["plan"]["context_frac"]}
      vh, _t = run_rv(*IMP, "--hires-frac", "0.25", "--hires-res", "512")
      out["hires"] = {"pose_hash_same": pose_hash(vh) == pose_hash(v), "n": len(vh["views"]),
                      "n_hires": sum(w.get("res") == 512 for w in vh["views"]), "knobs": vh.get("render_knobs"),
                      "hero_res": vh["views"][0].get("res", 256),
                      "fx_scales": all(abs(w["fx"] - (w.get("res", 256) / 2) / math.tan(math.radians(w["hfov_deg"]) / 2)) < 1e-3
                                       for w in vh["views"])}

    # (b) sealed room
    s = room_scene()
    v, t = run_rv(*IMP)
    non = [w for w in v["views"] if w["kind"] != "context"]
    ctx = [w for w in v["views"] if w["kind"] == "context"]
    p = v["plan"]
    out["room"] = {"seconds": t, "n": len(v["views"]), "non_context_outside": sum(outside_room(Matrix(w["matrix_world"]).to_translation()) for w in non),
                   "context_inside": sum(not outside_room(Matrix(w["matrix_world"]).to_translation()) for w in ctx),
                   "n_context": len(ctx), "context_frac": p["context_frac"], "lookup_frac": p["lookup_frac"],
                   "outside_frac": p["outside_frac"], "enclosed": v["scene_model"]["enclosed"], "kinds": v["counts"],
                   "hero_first": v["views"][0]["kind"] == "hero"}

    # (b2) open window + garden: detail cameras stay where the viewer can be (R and line of sight to the hero)
    s = room_window_garden_scene()
    v, t = run_rv("--planner", "importance,cands=300,detail=800,detail_budget=0.4", "--views", "80")
    det = [w for w in v["views"] if w["kind"] == "detail"]
    hpos = Matrix(v["views"][0]["matrix_world"]).to_translation()
    htgt = Vector(v["hero_target"])

    def blind(w):  # independent of the planner: sees neither the hero position nor the hero target
        loc = Matrix(w["matrix_world"]).to_translation()
        dg = bpy.context.evaluated_depsgraph_get()
        for tgt in (hpos, htgt):
            d = tgt - loc
            ok, *_ = s.ray_cast(dg, loc, d.normalized(), distance=max(d.length - 0.1, 0.0))
            if not ok:
                return False
        return True
    out["window"] = {"seconds": t, "n_detail": len(det), "enclosed": v["scene_model"]["enclosed"],
                     "detail_beyond_wall": sum(Matrix(w["matrix_world"]).to_translation()[1] > 3.6 for w in det),
                     "unmet_context_only": v["plan"]["unmet_context_only"],
                     "detail_blind": sum(blind(w) for w in det),
                     "detail_outside_pos": [[round(x, 1) for x in Matrix(w["matrix_world"]).to_translation()] for w in det if outside_room(Matrix(w["matrix_world"]).to_translation())],
                     "unmet": v["plan"]["unmet_patches"], "kinds": v["counts"]}

    # (c) context=0 plans no context views
    v, t = run_rv("--planner", "importance,cands=200,detail=60,context=0", "--views", "50")
    out["noctx"] = {"n_context": v["counts"].get("context", 0), "context_frac": v["plan"]["context_frac"], "seconds": t}


# (d) coverage planner poses (pinned against the pre-change code; ring=0 is the plan without the turnaround ring)
floor_cube_scene()
v, t = run_rv("--planner", "coverage,points=3000,shell_dirs=40,hero_nb=60,interior=60,detail=80,ring=0", "--views", "40")
v2, _ = run_rv("--planner", "coverage,points=3000,shell_dirs=40,hero_nb=60,interior=60,detail=80,ring=0", "--views", "40")
out["coverage"] = {"hash": pose_hash(v), "same_twice": pose_hash(v) == pose_hash(v2), "n": len(v["views"]),
                   "kinds": v["counts"], "new_view_keys": sorted(set(v["views"][1]) - {"name", "kind", "group", "matrix_world", "hfov_deg", "shift", "fx", "fy", "cx", "cy"}),
                   "has_subject": "subject" in v, "has_scene_model": "scene_model" in v, "seconds": t}


# (e) turnaround ring: a compact subject standing apart in the open gets close views from every side; streets, rooms,
# landscapes, walls and bare ground (where the rule does not apply) get a plan bit-identical to ring=0
COV = "coverage,points=3000,shell_dirs=40,hero_nb=60,interior=60,detail=80"


def near_sides(scene, v, target, names, max_dist):
    """Independent of the planner: views that see one of the named subject objects at target unoccluded within
    max_dist, by side relative to the hero camera (front |az| < 60, side 60..120, back > 120 deg)."""
    h = Matrix(v["views"][0]["matrix_world"]).to_translation()
    haz = math.atan2(h.y - target[1], h.x - target[0])
    out_ = {"front": 0, "side": 0, "back": 0}
    for w in v["views"]:
        loc = Matrix(w["matrix_world"]).to_translation()
        if (loc - Vector(target)).length > max_dist or not any(sees(scene, w["matrix_world"], w["hfov_deg"], target, n) for n in names):
            continue
        az = abs((math.degrees(math.atan2(loc.y - target[1], loc.x - target[0]) - haz) + 180) % 360 - 180)
        out_["front" if az < 60 else ("side" if az < 120 else "back")] += 1
    return out_


def subject_scene():
    """Corgi-like: a 480 m floor and a 1.2 m subject (a body and a head), hero 10 m away."""
    s = reset()
    box("Floor", (0, 0, -0.5), (480, 480, 1))
    box("Body", (0, 0, 0.6), (1.2, 0.6, 0.6))
    box("Head", (0.7, 0, 1.0), (0.4, 0.4, 0.4))
    camera(s, (8, -6, 2.0), (0, 0, 0.6))
    return s


def plinth_scene():
    """A statue on a plinth in a plaza."""
    s = reset()
    box("Ground", (0, 0, -0.05), (80, 80, 0.1))
    box("Plinth", (0, 0, 0.5), (1.4, 1.4, 1.0))
    box("Statue", (0, 0, 1.9), (0.5, 0.5, 1.8))
    camera(s, (6, -5, 2.5), (0, 0, 1.6))
    return s


def two_subjects_scene():
    """Two objects side by side on a floor, both in the hero frame."""
    s = reset()
    box("Floor", (0, 0, -0.5), (200, 200, 1))
    box("Left", (-1.0, 0, 0.5), (0.8, 0.8, 1.0))
    box("Right", (1.0, 0.3, 0.4), (0.7, 0.7, 0.8))
    camera(s, (2, -8, 2.0), (0, 0, 0.5))
    return s


def wall_scene():
    """A building facade filling the hero frame: nothing to circle, cameras cannot get behind it."""
    s = reset()
    box("Ground", (0, 0, -0.05), (60, 60, 0.1))
    box("Facade", (0, 4, 5), (30, 8, 10))
    camera(s, (0, -8, 3), (0, 0, 3))
    return s


def ground_scene():
    """Only terrain at the hero target."""
    s = reset()
    box("Ground", (0, 0, -0.05), (200, 200, 0.1))
    camera(s, (0, -10, 4), (0, 0, 0))
    return s


def street_scene():
    """A street: two rows of houses, a stall in the middle the hero looks at."""
    s = reset()
    box("Road", (0, 0, -0.05), (12, 80, 0.1))
    for i in range(8):
        y = -28 + 8 * i
        box("HouseW%d" % i, (-4.5, y, 3), (3, 7, 6))
        box("HouseE%d" % i, (4.5, y, 2.5 + 0.3 * i), (3, 7, 5 + 0.6 * i))
    box("Stall", (0, 2, 0.8), (1.6, 1.0, 1.6))
    camera(s, (0, -6, 2.0), (0, 2, 0.8))
    return s


def landscape_scene():
    """A sloped hillside with a few rocks; the hero looks at the slope."""
    s = reset()
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=40, y_subdivisions=40, size=120)
    g = bpy.context.active_object
    g.name = "Hill"
    for vtx in g.data.vertices:
        x, y = vtx.co.x, vtx.co.y
        vtx.co.z = 0.35 * y + 3.0 * math.sin(x * 0.15) * math.cos(y * 0.11)
    for i, (x, y) in enumerate([(-3, 2), (2, 6), (5, -1)]):
        box("Rock%d" % i, (x, y, 0.35 * y + 0.4), (1.0, 0.8, 0.8))
    camera(s, (0, -14, 2.0), (0, 4, 1.4))
    return s


def hall_scene():
    """A statue in the middle of a large hall: apart from the walls, but under a ceiling."""
    s = reset()
    box("HallFloor", (0, 0, -0.05), (30, 30, 0.1))
    box("HallCeil", (0, 0, 8.05), (30, 30, 0.1))
    for i, (x, y, sx, sy) in enumerate([(-15, 0, 0.2, 30), (15, 0, 0.2, 30), (0, -15, 30, 0.2), (0, 15, 30, 0.2)]):
        box("HallWall%d" % i, (x, y, 4), (sx, sy, 8))
    box("Statue", (0, 0, 1.0), (0.8, 0.8, 2.0))
    camera(s, (5, -5, 2.0), (0, 0, 1.0))
    return s


def street_far_scene():
    """The street from far down the road with a long lens: the hero stands outside, but houses line the frame."""
    s = street_scene()
    cam = s.camera
    cam.location = (0, -30, 3.0)
    cam.rotation_euler = (Vector((0, 2, 0.8)) - Vector(cam.location)).to_track_quat("-Z", "Y").to_euler()
    cam.data.lens = 85
    return s


def rocks_scene():
    """A subject among low rocks and a pond rim (otter-like): low clutter does not stop the ring."""
    s = reset()
    box("Floor", (0, 0, -0.5), (200, 200, 1))
    box("Body", (0, 0, 0.6), (1.2, 0.6, 0.6))
    box("Head", (0.7, 0, 1.0), (0.4, 0.4, 0.4))
    for i in range(10):
        a = 2 * math.pi * i / 10
        box("Rock%d" % i, (2.2 * math.cos(a), 2.2 * math.sin(a), 0.12), (0.6, 0.5, 0.24))
    camera(s, (8, -6, 2.0), (0, 0, 0.6))
    return s


def ring_case(fn, views=40):
    s = fn()
    va, ta = run_rv("--planner", COV, "--views", str(views))
    vb, tb = run_rv("--planner", COV + ",ring=0", "--views", str(views))
    rg = va["plan"]["ring"]
    return s, va, vb, {"applied": rg["applied"], "reason": rg.get("reason"), "same_as_off": pose_hash(va) == pose_hash(vb),
                       "kinds": va["counts"], "hero_nb": [va["counts"].get("hero_nb", 0), vb["counts"].get("hero_nb", 0)],
                       "seconds": [ta, tb],
                       "meta": {k: rg.get(k) for k in ("near_before", "near_final", "candidates_per_sector", "radius",
                                                       "around_frac", "enclosure", "scene_radius")}}


s, vr, v0, out["ring"] = ring_case(subject_scene, 60)
d = 1.6 * (Vector((8, -6, 2.0)) - Vector((0, 0, 0.6))).length
out["ring"].update({"sides": near_sides(s, vr, (0, 0, 0.6), ["Body", "Head"], d),
                    "sides_off": near_sides(s, v0, (0, 0, 0.6), ["Body", "Head"], d),
                    "subject_cov": vr["plan"]["coverage"].get("subject", {}).get("seen_ge_k"),
                    "hero_first": vr["views"][0]["kind"] == "hero"})
vr2, _ = run_rv("--planner", COV, "--views", "60")
out["ring"]["same_twice"] = pose_hash(vr2) == pose_hash(vr)

s, vp_, vp0, out["ring_plinth"] = ring_case(plinth_scene, 60)
d = 1.6 * (Vector((6, -5, 2.5)) - Vector((0, 0, 1.6))).length
out["ring_plinth"]["sides"] = near_sides(s, vp_, (0, 0, 1.9), ["Statue"], d)
out["ring_plinth"]["sides_off"] = near_sides(s, vp0, (0, 0, 1.9), ["Statue"], d)

out["ring_rocks"] = ring_case(rocks_scene)[3]

# extending a set planned before the ring: the ring takes at most its share of the added views, the hero share of the
# added views is unchanged
subject_scene()
vb_, _ = run_rv("--planner", COV + ",ring=0", "--views", "40")
vx, _ = run_rv("--planner", COV, "--views", "70", "--extend", os.path.join(LAST_OUT[0], "views.json"))
vx0, _ = run_rv("--planner", COV + ",ring=0", "--views", "70", "--extend", os.path.join(LAST_OUT[0], "views.json"))
added = len(vx["views"]) - len(vb_["views"])
out["ring_extend"] = {"added": added, "ring": vx["counts"].get("ring", 0), "applied": vx["plan"]["ring"]["applied"],
                      "hero_nb_added": vx["counts"].get("hero_nb", 0) - vb_["counts"].get("hero_nb", 0),
                      "hero_nb_added_off": vx0["counts"].get("hero_nb", 0) - vb_["counts"].get("hero_nb", 0),
                      "base_kept": [w["matrix_world"] for w in vx["views"][:len(vb_["views"])]] == [w["matrix_world"] for w in vb_["views"]]}
s, vt, vt0, out["ring_two"] = ring_case(two_subjects_scene, 60)
d = 1.6 * (Vector((2, -8, 2.0)) - Vector((0, 0, 0.5))).length
out["ring_two"]["sides_left"] = near_sides(s, vt, (-1.0, 0, 0.5), ["Left"], d)
out["ring_two"]["sides_right"] = near_sides(s, vt, (1.0, 0.3, 0.4), ["Right"], d)
out["ring_two"]["sides_left_off"] = near_sides(s, vt0, (-1.0, 0, 0.5), ["Left"], d)
out["ring_two"]["sides_right_off"] = near_sides(s, vt0, (1.0, 0.3, 0.4), ["Right"], d)

for name, fn in (("wall", wall_scene), ("ground", ground_scene), ("room", room_scene), ("street", street_scene),
                 ("landscape", landscape_scene), ("hall", hall_scene),
                 ("street_far", street_far_scene)):
    out["ring_" + name] = ring_case(fn)[3]
print("RESULT " + json.dumps(out))
