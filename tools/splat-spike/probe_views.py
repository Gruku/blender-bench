# User intent: a fixed set of hard, scoring-only views (far edges seen from the viewer's orbit, grass/reed
# close-ups) so camera plans are compared where splats fail, not only on in-distribution held-out views.
"""blender -b --factory-startup scene.blend --python probe_views.py -- --out probes.json [--n-edge 6 --n-thin 6]
blender -b --factory-startup scene.blend --python probe_views.py -- --out probes.json --source v --n 50 --seed 4242
                                                                  [--free-space free_space.npz] [--frame N]

Writes a views.json-shaped pose list; render it with
    render_views.py -- --out DIR --no-hero --planner file:probes.json --views <n>
Default (--source edge): view_planner's geometry (surface samples, thin-geometry weight, inside/occluder
rejection) - far edges and thin close-ups. --source v: the benchmark's probe set drawn from the viewer
distribution V (scene_model.SceneModel.sample_v with this seed): the hero pose exactly once, the other
components in proportion to their V weights with at least 3 each (the scores group by component).
"""
import argparse
import json
import math
import os
import sys

import numpy as np

import bpy

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import view_planner as vp  # noqa: E402


def v_counts(components, weights, n, min_each=3):
    """Probe count per component: the hero exactly once, the rest proportional to their V weights with at
    least min_each, summing to n (the largest components give up the surplus)."""
    rest = [c for c in components if c != "hero"]
    w = {c: weights[c] for c in rest}
    total = sum(w.values())
    if n < (1 if "hero" in components else 0) + min_each * len(rest):
        raise SystemExit("probe_views: --n %d is too few for %d components (need >= %d)" % (
            n, len(components), (1 if "hero" in components else 0) + min_each * len(rest)))
    budget = n - (1 if "hero" in components else 0)
    counts = {c: max(min_each, int(round(budget * w[c] / total))) for c in rest}
    while sum(counts.values()) > budget:
        counts[max((c for c in rest if counts[c] > min_each), key=lambda c: counts[c])] -= 1
    while sum(counts.values()) < budget:
        counts[max(rest, key=lambda c: w[c] / counts[c])] += 1
    if "hero" in components:
        counts = {"hero": 1, **counts}
    return counts


def probes_from_v(scene, hero, a):
    import scene_model as sm
    model = sm.SceneModel(scene, bpy.context.evaluated_depsgraph_get(), hero, 1024, sm.parse_v_opts(a.v_opts))
    if a.free_space:
        model.save_free_space(a.free_space)
    comps, _w = model._weights(None)
    counts = v_counts(comps, {c: model.o["w_" + c] for c in comps}, a.n)
    drawn = []
    for i, comp in enumerate(comps):
        drawn += model.sample_v(counts[comp], a.seed + 101 * i, [comp])
    if len(drawn) < a.n:  # a component came up short (no free voxels, rejected): top up from the hero neighbourhood
        drawn += model.sample_v(a.n - len(drawn), a.seed + 9973, ["hero_nb"])
    views = []
    for comp, mw, hfov in drawn:
        views.append({"name": "probe_%02d.png" % len(views), "kind": comp, "component": comp,
                      "matrix_world": [list(r) for r in mw], "hfov_deg": math.degrees(hfov), "shift": [0.0, 0.0],
                      "pitch_deg": round(sm.pitch_deg(mw), 2)})
    meta = model.meta()
    got = {c: sum(1 for v in views if v["kind"] == c) for c in comps}
    with open(a.out, "w") as f:
        json.dump({"res": 1024, "source": "v", "seed": a.seed, "views": views, "counts": got,
                   "hero_target": [float(x) for x in model.O], "hero_dist": float(model.d0),
                   "viewer_dist": meta["viewer_dist"], "subject": meta["subject"],
                   "scene_model": meta["scene_model"]}, f, indent=1)
    print("[probes] %d V probes %s -> %s" % (len(views), got, a.out))


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--n-edge", type=int, default=6)
    ap.add_argument("--n-thin", type=int, default=6)
    ap.add_argument("--seed", type=int, default=2026)
    ap.add_argument("--source", choices=("edge", "v"), default="edge")
    ap.add_argument("--n", type=int, default=50, help="--source v: probe count")
    ap.add_argument("--free-space", default=None, help="--source v: also write the scene model's free_space.npz")
    ap.add_argument("--v-opts", default="", help="--source v: scene_model V option overrides, k=v,...")
    ap.add_argument("--frame", type=int, default=None)
    a = ap.parse_args(argv)
    scene = bpy.context.scene
    if a.frame is not None:
        scene.frame_set(a.frame)
    hero = vp.hero_camera(scene)
    if a.source == "v":
        return probes_from_v(scene, hero, a)
    m = vp.Model(scene, bpy.context.evaluated_depsgraph_get(), hero, 1024, vp.parse_opts("seed=%d" % a.seed))
    rng, O, R = m.rng, m.O, m.R
    views = []

    def try_add(kind, loc, tgt, fov, clearance):
        before = len(m.cands)
        m._add(kind, loc, tgt, fov, clearance)
        if len(m.cands) > before:
            _k, mw, hf = m.cands[-1]
            views.append({"name": "probe_%02d.png" % len(views), "kind": kind,
                          "matrix_world": [list(r) for r in mw], "hfov_deg": math.degrees(hf), "shift": [0.0, 0.0],
                          "target": [float(x) for x in tgt]})
            return True
        return False

    # far edges: from the viewer's orbit (0.9-1.3 hero distances, low elevation), looking at the periphery
    hd = np.linalg.norm(m.P[:, :2] - O[:2], axis=1)
    far = np.nonzero((hd > 1.6 * R) & (hd < 2.6 * R))[0]
    az0 = rng.uniform(0, 2 * math.pi)
    i, tries = 0, 0
    while i < a.n_edge and tries < 4000:
        tries += 1
        az = az0 + 2 * math.pi * i / a.n_edge + rng.normal(0, 0.15)
        el = math.radians(rng.uniform(8, 30))
        loc = O + R * rng.uniform(0.9, 1.3) * np.array([math.cos(az) * math.cos(el), math.sin(az) * math.cos(el), math.sin(el)])
        out = (i % 2 == 0)  # alternate: look outward past the camera side, or across the scene
        want = np.array([math.cos(az), math.sin(az)]) * (1 if out else -1)
        dirs = (m.P[far, :2] - O[:2]) / hd[far, None]
        cand = far[dirs @ want > math.cos(math.radians(35))]
        if len(cand) == 0:
            continue
        if try_add("probe_edge", loc, m.P[rng.choice(cand)], math.radians(60), 0.02 * R):
            i += 1
    # thin-geometry close-ups (grass, reeds) near the subject, 0.12-0.25 hero distances away
    dO = np.linalg.norm(m.P - O, axis=1)
    thin = np.nonzero((m.detail > 0.6) & (dO < 1.3 * R))[0]
    toward = np.array(hero.matrix_world.to_translation()) if hero is not None else O + np.array([0, 0, R])
    owners = {}
    i, tries = 0, 0
    while i < a.n_thin and tries < 4000 and len(thin):
        tries += 1
        p = m.P[rng.choice(thin)]
        side = toward - p
        side[2] = 0
        side /= max(np.linalg.norm(side), 1e-9)
        az = math.atan2(side[1], side[0]) + rng.normal(0, 0.8)
        el = math.radians(rng.uniform(15, 45))
        loc = p + R * rng.uniform(0.12, 0.25) * np.array([math.cos(az) * math.cos(el), math.sin(az) * math.cos(el), math.sin(el)])
        if try_add("probe_thin", loc, p, math.radians(50), 0.01 * R):
            tri = m.ptri[np.argmin(np.linalg.norm(m.P - p, axis=1))]
            owners[views[-1]["name"]] = m.names[m.owner[tri]]
            i += 1
    with open(a.out, "w") as f:
        json.dump({"res": 1024, "views": views, "hero_target": [float(x) for x in O], "hero_dist": float(R),
                   "thin_owners": owners}, f, indent=1)
    print("[probes] %d edge + %d thin -> %s; thin owners %s" % (
        sum(v["kind"] == "probe_edge" for v in views), sum(v["kind"] == "probe_thin" for v in views), a.out, owners))


main()
