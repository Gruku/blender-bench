# User intent: prove scene_model.py behaves on synthetic scenes (subject box, room leakage, context views, look-up
# views, determinism) in seconds, without a real scene.blend. Prints one JSON line "RESULT {...}".
# Run: blender -b --factory-startup --python scene_model_checks.py
import json
import math
import os
import sys
import time

import numpy as np

import bpy
from mathutils import Vector

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import scene_model as sm  # noqa: E402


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
    d = Vector(target) - Vector(loc)
    cam.location = loc
    cam.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()
    scene.camera = cam
    return cam


def build(scene, hero=True, **kw):
    bpy.context.view_layer.update()
    dg = bpy.context.evaluated_depsgraph_get()
    cam = vp_hero(scene) if hero else None
    t0 = time.time()
    m = sm.SceneModel(scene, dg, cam, 512, sm.parse_v_opts(kw.get("opts", "")), log=lambda *a: None)
    return m, round(time.time() - t0, 2)


def vp_hero(scene):
    return sm.vp.hero_camera(scene)


def floor_cube_scene():
    s = reset()
    box("Floor", (0, 0, -0.5), (480, 480, 1))
    box("Cube", (0, 0, 0.5), (1, 1, 1))
    camera(s, (10, 0, 1.5), (0, 0, 0.5))
    return s


def room_scene(window_open, slit=True):
    s = reset()
    box("Ground", (0, 0, -0.05), (24, 24, 0.1))
    box("Ceil", (0, 0, 3.1), (6.4, 6.4, 0.2))
    box("WallW", (-3.1, 0, 1.5), (0.2, 6.4, 3))
    box("WallS", (0, -3.1, 1.5), (6.4, 0.2, 3))
    # east wall in two pieces with a 5 cm slit between them (narrower than the erosion radius)
    if slit:
        box("WallE1", (3.1, -1.6125, 1.5), (0.2, 3.175, 3))
        box("WallE2", (3.1, 1.6125, 1.5), (0.2, 3.175, 3))
    else:
        box("WallE", (3.1, 0, 1.5), (0.2, 6.4, 3))

    # north wall with a 1 m window
    box("WallNl", (-1.8, 3.1, 1.5), (2.8 * 1.0 + 0.0, 0.2, 3))
    box("WallNr", (1.8, 3.1, 1.5), (2.8, 0.2, 3))
    box("WallNb", (0, 3.1, 0.5), (1.0, 0.2, 1.0))
    box("WallNt", (0, 3.1, 2.5), (1.0, 0.2, 1.0))
    if not window_open:
        box("WindowFill", (0, 3.1, 1.5), (1.0, 0.2, 1.0))
    box("Table", (0, 1.5, 0.5), (1.2, 0.8, 1.0))
    camera(s, (0, -2.5, 1.5), (0, 1.5, 0.9))
    return s


HERO_TARGET = (0, 1.1, 0.9)  # Table face the hero looks at


def outside_room(p):
    return abs(p[0]) > 3.0 or abs(p[1]) > 3.0 or p[2] > 3.0 or p[2] < 0.0


def los_independent(scene, p):
    dg = bpy.context.evaluated_depsgraph_get()
    for tgt in ((0, -2.5, 1.5), HERO_TARGET):
        d = Vector(tgt) - Vector(p)
        L = d.length
        ok, loc, *_ = scene.ray_cast(dg, Vector(p), d / L, distance=L - 0.1)
        if not ok:
            return True
    return False


def engine_scene():
    """Subject (4 m) on a 1.5 m stand above a large floor; hero looks at the object 2.35 m above the floor."""
    s = reset()
    box("Floor", (0, 0, -0.5), (200, 200, 1))
    box("Stand", (0, 0, 0.75), (2, 2, 1.5))
    box("Engine", (0, 0, 3.5), (3, 3, 4))
    camera(s, (13.5, 0, 2.35), (1.5, 0, 2.35))
    return s


def max_gap_deg(az):
    a = np.sort(np.mod(np.degrees(az), 360.0))
    return float(np.max(np.diff(np.r_[a, a[0] + 360.0])))


out = {}
# (a) floor + cube
s = floor_cube_scene()
m, t = build(s)
c, rad, b, info = m.subject_box()
P, W = m.patches.P, m.patches.weight
far_floor = float(W[(np.linalg.norm(P - m.O, axis=1) > 3 * m.d0) & (P[:, 2] < 0.02)].sum() / W.sum())
out["a"] = {"radius": rad, "d0": m.d0, "ratio": rad / m.d0, "far_floor_importance": far_floor, "method": info["method"],
            "hit_frac": info["hit_frac"], "hit_frac_all": info["hit_frac_all"], "box_mass": info["box_mass"], "n_patches": len(m.patches), "seconds": t,
            "timing": m.timing, "rays": m.rays_cast}
# (e) look-up views on the same scene: the whole V
vs = m.sample_v(400, 3)
pit = [sm.pitch_deg(v[1]) for v in vs]
out["e"] = {"n": len(vs), "pitch_gt5": sum(p > 5 for p in pit), "frac_gt5": sum(p > 5 for p in pit) / len(vs),
            "pitch_max": max(pit), "pitch_min": min(pit),
            "low_gt5": sum(sm.pitch_deg(v[1]) > 5 for v in vs if v[0] == "low"), "n_low": sum(v[0] == "low" for v in vs)}
# (g) determinism
v1 = m.sample_v(60, 9)
v2 = m.sample_v(60, 9)
v3 = m.sample_v(60, 10)
same = all(a[0] == b_[0] and np.allclose(np.array(a[1]), np.array(b_[1])) for a, b_ in zip(v1, v2)) and len(v1) == len(v2)
diff = any(not np.allclose(np.array(a[1]), np.array(b_[1])) for a, b_ in zip(v1, v3))
out["g"] = {"same_seed_identical": bool(same), "other_seed_differs": bool(diff), "n": len(v1)}
meta = m.meta()
out["meta_keys"] = sorted(meta)
json.dumps(meta)  # must be serialisable
fs = os.path.join(bpy.app.tempdir, "free_space.npz")
m.save_free_space(fs)
z = np.load(fs)
out["free_space"] = {"keys": sorted(z.files), "occ_voxels": int(np.unpackbits(z["occupied"]).sum()), "dims": z["dims"].tolist()}

# (b) + (f) room
room = {}
for name, is_open in (("sealed", False), ("open", True)):
    s = room_scene(is_open)
    m, t = build(s)
    vs = m.sample_v(300, 21)
    ctx = [v for v in vs if v[0] == "context"]
    non = [v for v in vs if v[0] != "context"]
    out_non = [v for v in non if outside_room(v[1].to_translation())]
    out_blind = [v for v in out_non if not los_independent(s, v[1].to_translation())]
    room[name] = {
        "enclosed": m.enclosed, "reachable_voxels": int(m.reachable.sum()), "n_context": len(ctx), "n_non_context": len(non),
        "non_context_outside": len(out_non), "non_context_outside_blind": len(out_blind),
        "context_inside": sum(not outside_room(v[1].to_translation()) for v in ctx),
        "outside_frac": m.outside_frac, "seconds": t, "d0": m.d0,
        "kinds": {k: sum(1 for v in vs if v[0] == k) for k in sm.COMPONENTS},
        "rejected": meta_rej if (meta_rej := m.meta()["viewer_dist"]["rejected"]) else {},
    }
out["room"] = room

# (h) engine on a stand: ground under the subject, low cameras, even orbit coverage
s = engine_scene()
m, t = build(s)
floor_z = 0.0
low = m.sample_v(60, 5, ["low"])
hts = [v[1].to_translation()[2] - floor_z for v in low]
lp = [sm.pitch_deg(v[1]) for v in low]
H = float(m.prov_box[1][2] - floor_z)
orb = m.sample_v(64, 3, ["orbit"])
O = m.O
az = np.array([math.atan2(v[1].to_translation()[1] - O[1], v[1].to_translation()[0] - O[0]) for v in orb])
us = []
for v in orb:
    d = np.array(v[1].to_translation()) - O
    dist = float(np.linalg.norm(d))
    e_max = math.radians(m.o["orbit_emax"])
    e_min = math.asin(max(-1.0, min(1.0, (m.ground_z + m.o["support_margin"] * m.d0 - O[2]) / dist)))
    e_min = min(max(e_min, math.radians(-30.0)), e_max - 1e-3)
    s_el = d[2] / dist
    us.append((s_el - math.sin(e_min)) / (math.sin(e_max) - math.sin(e_min)))
hist = np.histogram(us, bins=4, range=(0, 1))[0].tolist()
ctxv = m.sample_v(40, 4, ["context"])
cc = m._scene[0]
caz = np.array([math.atan2(v[1].to_translation()[1] - cc[1], v[1].to_translation()[0] - cc[0]) for v in ctxv])
idl = m.sample_v(48, 6, ["idle"])
iaz = np.array([math.atan2(v[1].to_translation()[1] - O[1], v[1].to_translation()[0] - O[0]) for v in idl])
out["h"] = {"ground_z": m.ground_z, "ground_method": m.ground_method, "f_cell": m.f_cell, "d0": m.d0,
            "subject_height": H, "n_low": len(low),
            "low_h_max": max(hts), "low_h_min": min(hts), "low_h_frac_max": max(hts) / H,
            "low_pitch_min": min(lp), "low_pitch_max": max(lp), "low_in_band": sum(8 <= p <= 38 for p in lp),
            "orbit_n": len(orb), "orbit_max_gap": max_gap_deg(az), "orbit_u_hist": hist,
            "ctx_n": len(ctxv), "ctx_max_gap": max_gap_deg(caz), "idle_n": len(idl), "idle_max_gap": max_gap_deg(iaz),
            "viewer_dist_ground": m.meta()["viewer_dist"].get("ground_z")}

# (c) hero looks at the sky
s = reset()
box("Ground", (0, 0, -0.5), (50, 50, 1))
camera(s, (0, 0, 1.5), (0.0, 0.2, 30.0))
m, t = build(s)
out["c"] = {"method": m.subject_box()[3]["method"], "hit_frac": m.hit_frac, "seconds": t}

# (d) no hero
s = floor_cube_scene()
s.camera = None
m, t = build(s, hero=False)
c, rad, b, info = m.subject_box()
out["d"] = {"method": info["method"], "radius": rad, "components": sorted({v[0] for v in m.sample_v(60, 1)}), "seconds": t}
print("RESULT " + json.dumps(out))
