# User intent: prove in real headless Blender, with no render at all (CPU, seconds), that the error-driven extra-views
# pass puts its views where the finished splat is weakest: a synthetic splat of a small scene with one face's splats
# removed, a fake prober that rasterises the complete splat instead of Cycles. Prints one line "RESULT {...}".
# Run: blender -b --factory-startup --python error_checks.py
import json
import math
import os
import sys

import bpy
import numpy as np
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import splat_error as se  # noqa: E402
import view_planner as vp  # noqa: E402

SPEC = "coverage,hero=0.4,points=4000,shell_dirs=40,hero_nb=60,interior=40,detail=80"
BOXES = (("Floor", (0, 0, -0.5), (8, 8, 1)), ("Cube", (0, 0, 0.5), (1, 1, 1)), ("Post", (1.5, 1.0, 1.0), (0.2, 0.2, 2.0)))
DAMAGED = (0.5, 0.0, 0.5)  # centre of the cube's +x face: the finished splat has nothing there


def scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = bpy.context.scene
    for name, loc, size in BOXES:
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc)
        bpy.context.active_object.name = name
        bpy.context.active_object.scale = size
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
    s.collection.objects.link(cam)
    cam.location = (-5, -4, 2.5)  # looks at the cube from -x/-y: the damaged +x face is out of the hero's sight
    cam.rotation_euler = (Vector((0, 0, 0.5)) - Vector(cam.location)).to_track_quat("-Z", "Y").to_euler()
    s.camera = cam
    return s


def box_splats(spacing=0.06):
    """Small isotropic splats on every face of the boxes (the floor's 3x sparser and larger), coloured by
    normal; returns positions, colours and per-splat sigma."""
    pts, cols, sig = [], [], []
    for name, loc, size in BOXES:
        c, h = np.array(loc, float), np.array(size, float) / 2
        for ax in range(3):
            for sgn in (-1, 1):
                u, v = [a for a in range(3) if a != ax]
                gu = np.arange(-h[u], h[u] + 1e-9, spacing if name != "Floor" else spacing * 3)
                gv = np.arange(-h[v], h[v] + 1e-9, spacing if name != "Floor" else spacing * 3)
                U, V = np.meshgrid(gu, gv)
                p = np.zeros((U.size, 3))
                p[:, ax] = c[ax] + sgn * h[ax]
                p[:, u] = c[u] + U.ravel()
                p[:, v] = c[v] + V.ravel()
                col = np.full((len(p), 3), 0.3)
                col[:, ax] = 0.5 + 0.4 * sgn
                pts.append(p)
                cols.append(col)
                sig.append(np.full(len(p), 0.7 * (spacing if name != "Floor" else spacing * 3)))
    return np.concatenate(pts), np.concatenate(cols), np.concatenate(sig)


def make(P, Cc, sig):
    n = len(P)
    return se.make_splats(P, np.full(n, 0.95), np.repeat(sig[:, None], 3, 1), np.tile([1.0, 0, 0, 0], (n, 1)), Cc)


class BrokenProber:
    calls, closed = 0, False

    def render(self, mw, hfov, size):
        raise RuntimeError("probe render failed")

    def close(self):
        self.closed = True


class FakeProber:
    def __init__(self, truth):
        self.truth, self.calls, self.closed = truth, 0, False

    def render(self, mw, hfov, size):
        self.calls += 1
        rgb, a, _ = se.rasterize(self.truth, se.camera(np.array(mw), hfov, size))
        return rgb, a

    def close(self):
        self.closed = True


def sees_damage(mw, hfov):
    return int(_sees(mw, hfov))


def _sees(mw, hfov):
    C = np.array(mw.to_translation())
    if C[0] <= 0.55:
        return False
    cam = se.camera(np.array(mw), hfov, 64)
    pc = (np.array(DAMAGED) - cam["C"]) @ cam["R"]
    if pc[2] >= 0:
        return False
    u, v = cam["cx"] + cam["f"] * pc[0] / -pc[2], cam["cy"] - cam["f"] * pc[1] / -pc[2]
    return 0 <= u < 64 and 0 <= v < 64


s = scene()
dg = bpy.context.evaluated_depsgraph_get()
hero = vp.hero_camera(s)
hfov = 2 * math.atan(hero.data.sensor_width / 2 / hero.data.lens)
base_views, _m = vp.plan(s, dg, hero, 14, 64, SPEC)
existing = [(k, mw, h) for k, mw, h, _sx, _sy in base_views]
P, Cc, sig = box_splats()
truth = make(P, Cc, sig)
keep = ~((P[:, 0] > 0.45) & (np.abs(P[:, 1]) < 0.5) & (P[:, 2] > 0) & (P[:, 2] < 1.0))  # the cube's +x face
finished = make(P[keep], Cc[keep], sig[keep])
res = {"base": len(existing), "splats": [truth["n"], finished["n"]]}
for label, probes, minutes in (("cheap", 0, 5), ("probed", 24, 5), ("budget", 24, 1e-6), ("broken", 24, 5)):
    prober = (BrokenProber() if label == "broken" else FakeProber(truth)) if probes else None
    err = {"splats": finished, "frac": 0.5, "probe": prober, "probes": probes, "probe_res": 64, "probe_minutes": minutes}
    views, meta = vp.plan(s, dg, hero, 30, 64, SPEC, existing=existing, error=err)
    n_err = meta["error"]["n"]
    e_views, c_views = views[:n_err], views[n_err:]
    res[label] = {"n_err": n_err, "n_cov": len(c_views), "by": meta["error"]["by"],
                  "err_see_damage": sum(sees_damage(v[1], v[2]) for v in e_views),
                  "cov_see_damage": sum(sees_damage(v[1], v[2]) for v in c_views),
                  "base_see_damage": sum(sees_damage(mw, h) for _k, mw, h in existing),
                  "signals": meta["error"]["signals"], "probes": meta["error"].get("probes"),
                  "kinds": meta["error"]["kinds"], "selected": meta["selected"],
                  "prober_calls": prober.calls if prober else 0, "prober_closed": prober.closed if prober else None}
# a model.ply the reader rejects, and a crash inside the pass: coverage takes the whole share, nothing raises
import tempfile  # noqa: E402
tmp = tempfile.mkdtemp(prefix="error_checks_")
bad = os.path.join(tmp, "model.ply")
with open(bad, "wb") as f:
    f.write(b"ply\nformat ascii 1.0\nelement vertex 0\nend_header\n")
spl_bad, why = vp.load_error_splats(bad)
for label, err in (("badply", {"splats": spl_bad, "failed": why, "frac": 0.5, "probe": None, "probes": 0}),
                   ("crash", {"splats": {"n": 5}, "frac": 0.5, "probe": FakeProber(truth), "probes": 8, "probe_minutes": 5})):
    views, meta = vp.plan(s, dg, hero, 30, 64, SPEC, existing=existing, error=err)
    res[label] = {"n_views": len(views), "n_err": meta["error"]["n"], "failed": meta["error"].get("failed"),
                  "prober_closed": err["probe"].closed if err["probe"] else None}
# a resumed views stage reuses the saved picks: no probes, same views
cache = os.path.join(tmp, "error_picks.json")
runs = []
for _ in range(2):
    prober = FakeProber(truth)
    err = {"splats": finished, "frac": 0.5, "probe": prober, "probes": 24, "probe_res": 64, "probe_minutes": 5,
           "cache": cache, "cache_key": "k1"}
    views, meta = vp.plan(s, dg, hero, 30, 64, SPEC, existing=existing, error=err)
    runs.append(([vp._pose_key(v[1]) for v in views], prober.calls, meta["error"].get("resumed", False)))
err = {"splats": finished, "frac": 0.5, "probe": FakeProber(truth), "probes": 24, "probe_res": 64, "probe_minutes": 5,
       "cache": cache, "cache_key": "k2"}  # other settings: probes again
_v, _m2 = vp.plan(s, dg, hero, 30, 64, SPEC, existing=existing, error=err)
res["resume"] = {"same_views": runs[0][0] == runs[1][0], "calls": [runs[0][1], runs[1][1]],
                 "resumed": [runs[0][2], runs[1][2]], "other_key_calls": err["probe"].calls}
plain, _pm = vp.plan(s, dg, hero, 30, 64, SPEC, existing=existing)
res["plain_cov_see_damage"] = sum(sees_damage(v[1], v[2]) for v in plain)
res["plain_n"] = len(plain)
print("RESULT " + json.dumps(res, default=str))
