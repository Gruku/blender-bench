# User intent: pick splat training cameras by measured coverage instead of a fixed orbit/hero mix, so the
# periphery and thin foliage are seen by enough cameras at enough angles and distances (fewer floaters,
# sharper grass) while the hero view stays excellent. Same output contract as render_views.py.
# Turnaround scenes (a subject the viewer orbits): the subject must look right from every side, not only from the hero.
"""Coverage-driven camera planner for the Gaussian-splat spike (scene-loading-009).

Opt-in from render_views.py (which still writes the COLMAP model, views.json and renders):

    blender -b --factory-startup scene.blend --python render_views.py -- \
        --out DIR --views 200 --planner coverage[,k=4,hero=0.25,points=20000,...]
    ... --planner file:poses.json      # render exactly the poses of another views.json (eval/probe sets)

Standalone, to score the coverage of existing view sets on one shared point set (before/after):

    blender -b --factory-startup scene.blend --python view_planner.py -- \
        --score a/views.json b/views.json --out STATS_DIR [--opts k=4,...]

How it plans: area-weighted surface samples (with normals and a thin-geometry "detail" weight); a large
candidate set (shells at several radii around the hero target, hero-neighbourhood jitter, interior
free-space cameras aimed at surface clusters, near "detail" cameras on thin geometry); rejection of
cameras inside/behind geometry or with a near-plane hit; per-candidate visibility by frustum test +
BVH ray casts; then lazy-greedy selection maximising (a) coverage of points still below K observations,
(b) new viewing-direction bins per point and (c) new distance scales per point (finest scale weighted by
detail). The hero camera is always view 0 and a hero-near budget is filled from the hero neighbourhood
first. Everything is seeded and deterministic.

Turnaround ring (Model.setup_ring, opts ring*): area-weighted samples barely touch a subject that stands on a big floor
(corgi-beach-ball: 19 of 8,947 points), and the hero neighbourhood, the detail cameras and the focus weight all sit on
the hero's side, so the back of the subject was trained from a few far shells. When the hero camera looks at a
turnaround subject (a compact raised object standing apart, in the open, that cameras can circle: Model.setup_ring),
the planner adds ring_points dense samples on and around the subject and ring cameras around its centre at several
distances and elevations, then water-fills a ring share of the views (taken from the coverage share; the hero and
detail shares stay) over the sectors with the fewest near-subject views, so every side gets close views. Streets,
interiors, landscapes and dioramas, a bare ground or ring=0 get exactly the plan without it.

`--planner importance[,opts]` (scene-loading-012, WP-B) plans for what viewers will see instead: ImportanceModel takes
its points and weights from scene_model.SceneModel's importance patches and its candidates from the viewer distribution
V (reachable space plus context views), with floors for context, look-up and close detail views.
"""
import heapq
import json
import math
import os
import struct
import sys
import time
import zlib

import numpy as np

import bpy
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

DEFAULTS = {
    "subject_depth": 0.0,  # positive axial distance overrides a centre ray that hits the backdrop
    "k": 4,               # observations a point needs to count as covered
    "points": 20000,      # surface samples used for visibility/coverage
    "hero": 0.4,          # fraction of the views reserved for the hero neighbourhood
    "detail_budget": 0.1, # fraction reserved for near cameras on thin geometry (they see few samples, so
                          # pure coverage greed never picks them)
    "shell_dirs": 140,    # directions per shell radius
    "shells": "0.5,0.8,1.2,1.8,2.6",  # shell radii in hero distances
    "elev": "-10,75",     # shell elevation range (deg)
    "hero_nb": 360,       # hero-neighbourhood candidates
    "interior": 400,      # interior free-space candidates
    "detail": 600,        # near detail candidates
    "detail_dist": "0.1,0.3",  # detail camera distance range, in hero distances
    "w_dir": 0.5,         # gain for a new viewing-direction bin
    "w_scale": 0.3,       # gain for a new distance scale
    "w_fine": 1.0,        # extra gain for the finest scale on thin geometry (times detail)
    "focus": 1.0,         # extra point weight near the hero target (gaussian, sigma = hero distance)
    "fov_scale": 1.0,     # multiplies every candidate camera's field of view (capped at 120 deg): wider views cover
                          # more per image, to trade camera count for resolution at the same render time
    "focus_dirs": 160,    # most directions per operator-anchor focus region (anchors only; each gets 5 distances)
    "focus_k": 2.0,       # a focus region's points want focus_k * k observations (the anchor shows it is still weak)
    "ring": 0.3,          # turnaround ring: share of the views water-filled over the azimuth sectors around the subject,
                          # taken from the coverage share (hero and detail shares unchanged); 0 = off. Applies only to a
                          # turnaround (Model.setup_ring). The harness passes config.toml [splat] ring_share.
    "ring_points": 1000,  # extra surface samples on and around the subject (the area-weighted set barely sees it)
    "ring_sectors": 8,    # azimuth sectors around the subject, sector 0 centred on the hero camera
    "ring_min_sectors": 7,  # reachable sectors needed for the ring to apply (all three back ones among them)
    "seed": 11,
}

KINDS = ("shell", "hero_nb", "interior", "detail")
RING_DIST = (0.5, 0.8, 1.15)  # ring camera distances, in hero-camera-to-subject-centre distances
RING_ELEV_DEG = (3.0, 18.0, 35.0, 58.0)
RING_AZ_PER_SECTOR = 3  # 8 sectors x 3 x 4 elevations x 3 distances = 288 candidates tried (planning time)
RING_MIN_FREE = 0.35  # share of a sector's tried ring candidates that must be free for the sector to count as reachable
RING_MAX_SCENE = 0.8  # subject radius / scene radius above which the "subject" is the scene itself
RING_AROUND = 2.5     # the "apart" test looks this many subject radii around the subject centre
RING_MAX_AROUND = 0.2  # ...and allows at most this share of the raised surface there to be tall (above half the subject's
                       # height) and beyond 1.3 radii
RING_MAX_HERO = 0.45  # subject radius / hero-to-centre distance above which the hero stands inside what it frames
RING_MAX_EDGE = 0.35  # share of the hero frame's border that may show raised surface (a street or landscape runs past it)
RING_NEAR = 1.4       # a view is near the subject when the subject centre is in frame within this many of those distances
RING_MIN_CANDS = 4    # ring candidates a sector needs to count as reachable
ANCHOR_KINDS = ("anchor", "anchor_nb")  # operator-marked weak views: the marked pose itself, and its neighbours
FOCUS_DIRS_TOTAL = 480  # directions over all focus regions together (each region's candidates scale with its budget)
N_DIR_BINS = 48
N_SCALE_BINS = 4
GRAZING_COS = math.cos(math.radians(84))


def parse_opts(s):
    o = dict(DEFAULTS)
    for kv in (s or "").split(","):
        if "=" not in kv:
            continue
        k, v = (x.strip() for x in kv.split("=", 1))
        if k not in o:
            raise SystemExit("view_planner: unknown option %r (known: %s)" % (k, ", ".join(o)))
        o[k] = type(o[k])(v) if not isinstance(o[k], str) else v
    if not math.isfinite(o["subject_depth"]) or o["subject_depth"] < 0:
        raise SystemExit("subject_depth must be finite and non-negative")
    return o


# ---------------------------------------------------------------- geometry

def scene_mesh(depsgraph, max_tris=3_000_000, log=print, on_mesh=None):  # max_tris=None keeps every triangle (scene_model)
    """World-space vertices + triangles (+ owning object name per triangle) of everything renderable.

    Over `max_tris`, every object is kept but its triangles are randomly subsampled to a budget proportional to
    its surface area (min 64), instead of truncating in depsgraph order. Viewport-evaluated geometry (particle
    display %, viewport-disabled modifiers), not render geometry.
    """
    V, T, owner, names, areas, off = [], [], [], [], [], 0
    for inst in depsgraph.object_instances:
        ob = inst.object
        if ob.type not in {"MESH", "CURVE", "SURFACE", "META", "FONT"}:
            continue
        if getattr(ob.original, "hide_render", False):
            continue
        try:
            me = ob.to_mesh()
        except Exception:
            continue
        if me is None:
            continue
        me.calc_loop_triangles()
        nv, nt = len(me.vertices), len(me.loop_triangles)
        if nv and nt:
            if on_mesh is not None:
                on_mesh(ob, me, nt)
            co = np.empty(nv * 3, np.float32)
            me.vertices.foreach_get("co", co)
            M = np.array(inst.matrix_world, dtype=np.float64)
            co = co.reshape(-1, 3).astype(np.float64) @ M[:3, :3].T + M[:3, 3]
            tr = np.empty(nt * 3, np.int32)
            me.loop_triangles.foreach_get("vertices", tr)
            tr = tr.reshape(-1, 3)
            cr = np.cross(co[tr[:, 1]] - co[tr[:, 0]], co[tr[:, 2]] - co[tr[:, 0]])
            areas.append(float(np.linalg.norm(cr, axis=1).sum()))
            V.append(co)
            T.append(tr + off)
            owner.append(np.full(nt, len(names), np.int32))
            names.append(ob.original.name)
            off += nv
        ob.to_mesh_clear()
    if not T:
        raise SystemExit("view_planner: no renderable geometry")
    sizes = np.array([len(t) for t in T])
    total = int(sizes.sum())
    if max_tris is not None and total > max_tris:
        rng = np.random.default_rng(0)
        ar = np.asarray(areas) + 1e-12
        budget = np.minimum(sizes, np.maximum(64, (max_tris * ar / ar.sum()).astype(np.int64)))
        cut = [i for i in range(len(T)) if budget[i] < sizes[i]]
        for i in cut:
            keep = np.sort(rng.choice(sizes[i], size=int(budget[i]), replace=False))
            T[i], owner[i] = T[i][keep], owner[i][keep]
        kept = int(sum(len(t) for t in T))
        agg = {}
        for i in cut:
            agg[names[i]] = agg.get(names[i], 0) + int(sizes[i] - budget[i])
        top = sorted(agg.items(), key=lambda kv: -kv[1])[:10]
        log("[planner] WARNING scene has %d triangles > cap %d: subsampled %d objects (area-proportional), kept %d. "
            "Most thinned: %s" % (total, max_tris, len(cut), kept, ", ".join("%s -%d" % kv for kv in top)))
    return np.concatenate(V), np.concatenate(T), np.concatenate(owner), names


def sample_points(V, T, owner, n, rng, names=None, obj_out=None):
    """obj_out: a dict that receives "obj_inr", the feature size per owner index (for points sampled elsewhere)."""
    a, b, c = V[T[:, 0]], V[T[:, 1]], V[T[:, 2]]
    cr = np.cross(b - a, c - a)
    area2 = np.linalg.norm(cr, axis=1)
    ok = area2 > 1e-12
    idx_ok = np.nonzero(ok)[0]
    p = area2[ok] / area2[ok].sum()
    tri = idx_ok[rng.choice(len(idx_ok), size=n, p=p)]
    u, v = rng.random(n), rng.random(n)
    flip = u + v > 1
    u[flip], v[flip] = 1 - u[flip], 1 - v[flip]
    pts = a[tri] + (b[tri] - a[tri]) * u[:, None] + (c[tri] - a[tri]) * v[:, None]
    nrm = cr[tri] / area2[tri, None]
    # feature size per object: its area-weighted median triangle inradius. Grass blades and reeds are thin
    # everywhere; a bevelled roof has sliver triangles but is broad by area. Model turns it into a weight.
    per = (np.linalg.norm(b - a, axis=1) + np.linalg.norm(c - b, axis=1) + np.linalg.norm(a - c, axis=1))
    inr = area2 / np.maximum(per, 1e-12)  # = 2*area/perimeter

    def wmedian(sel):
        o = np.argsort(inr[sel])
        cw = np.cumsum(area2[sel][o])
        return inr[sel][o][np.searchsorted(cw, cw[-1] / 2)]
    ref = wmedian(np.nonzero(ok)[0])
    obj_inr = np.zeros(owner.max() + 1)
    if names is None:
        groups = {i: [i] for i in np.unique(owner).tolist()}
    else:  # one weighted median per object name (instances of one object share their feature size)
        groups = {}
        for i in np.unique(owner).tolist():
            groups.setdefault(names[i], []).append(i)
    # scene_mesh emits consecutive faces per instance. Index these ranges once
    # instead of scanning millions of faces again for every object.
    bounds = np.searchsorted(owner, np.arange(len(obj_inr) + 1))
    for ids in groups.values():
        sel = np.concatenate([np.arange(bounds[i], bounds[i + 1]) for i in ids])
        sel = sel[ok[sel]]
        obj_inr[ids] = wmedian(sel) if len(sel) else ref
    if obj_out is not None:
        obj_out["obj_inr"] = obj_inr
    return pts, nrm, obj_inr[owner[tri]], tri


def local_triangles(V, T, owner, centre, r, max_edge, max_depth=14):
    """The triangles that reach into the cube of half-size r around centre, big ones split 4-way (midpoints) until no edge
    is longer than max_edge, keeping only the pieces that still reach in: a 480 m floor becomes the patch under the subject.
    Returns corner arrays A, B, C and the owner index of each piece."""
    lo, hi = np.asarray(centre, float) - r, np.asarray(centre, float) + r

    def reach(a, b, c):
        mn = np.minimum(np.minimum(a, b), c)
        mx = np.maximum(np.maximum(a, b), c)
        return np.all((mx >= lo) & (mn <= hi), axis=1)
    a, b, c = V[T[:, 0]], V[T[:, 1]], V[T[:, 2]]
    m = reach(a, b, c)
    a, b, c, own = a[m], b[m], c[m], owner[m]
    for _ in range(max_depth):
        edge = np.maximum(np.maximum(np.linalg.norm(b - a, axis=1), np.linalg.norm(c - b, axis=1)), np.linalg.norm(a - c, axis=1))
        big = edge > max_edge
        if not big.any():
            break
        A, B, C, O_ = a[big], b[big], c[big], own[big]
        ab, bc, ca = (A + B) / 2, (B + C) / 2, (C + A) / 2
        na, nb, nc = np.concatenate([A, ab, ca, ab]), np.concatenate([ab, B, bc, bc]), np.concatenate([ca, bc, C, ca])
        no = np.concatenate([O_, O_, O_, O_])
        k = reach(na, nb, nc)
        a, b, c = np.concatenate([a[~big], na[k]]), np.concatenate([b[~big], nb[k]]), np.concatenate([c[~big], nc[k]])
        own = np.concatenate([own[~big], no[k]])
    return a, b, c, own


def sample_triangles(a, b, c, n, rng):
    """n area-weighted surface samples on the triangles (a, b, c): points, unit normals, triangle index."""
    cr = np.cross(b - a, c - a)
    area2 = np.linalg.norm(cr, axis=1)
    ok = np.nonzero(area2 > 1e-12)[0]
    if not len(ok):
        return np.zeros((0, 3)), np.zeros((0, 3)), np.zeros(0, np.int64)
    tri = ok[rng.choice(len(ok), size=n, p=area2[ok] / area2[ok].sum())]
    u, v = rng.random(n), rng.random(n)
    flip = u + v > 1
    u[flip], v[flip] = 1 - u[flip], 1 - v[flip]
    pts = a[tri] + (b[tri] - a[tri]) * u[:, None] + (c[tri] - a[tri]) * v[:, None]
    return pts, cr[tri] / area2[tri, None], tri


def robust_bounds(pts, lo=0.02, hi=0.98):
    return np.quantile(pts, lo, axis=0), np.quantile(pts, hi, axis=0)


class Caster:
    def __init__(self, V, T):
        self.bvh = BVHTree.FromPolygons(V.tolist(), T.tolist(), all_triangles=True)
        self.n = 0

    def first_hit(self, origin, direction, maxd=1e7):
        self.n += 1
        loc, nrm, _i, d = self.bvh.ray_cast(Vector(origin), Vector(direction), maxd)
        return (d, nrm) if loc is not None else (None, None)


PROBES = [Vector(d).normalized() for d in [(1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1)]
          + [(x, y, z) for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)]]


def is_free(caster, p, clearance, vote=True):
    """Not inside a solid, and at least `clearance` from any surface.

    "Inside" is a majority vote of the probes: more than half hit a back face. A lone back-face hit (single-sided
    ceiling plane, one outward-normal wall) no longer rejects the camera, but an overhead back face with nothing
    below (under terrain or water) still does. `vote=False` skips both (clearance only).
    """
    back, up_back, down_hit = 0, False, False
    for d in PROBES:
        dist, nrm = caster.first_hit(p, d)
        if dist is None:
            continue
        if dist < clearance:
            return False
        if d.z < -0.99:
            down_hit = True
        if nrm.dot(d) > 0:
            back += 1
            up_back = up_back or d.z > 0.99
    if not vote:
        return True
    # below terrain/water: the underside is overhead and nothing is underneath (a ceiling has a floor below it)
    if up_back and not down_hit:
        return False
    return back * 2 <= len(PROBES)


# ---------------------------------------------------------------- cameras

def look_at(loc, target):
    loc, target = Vector(loc), Vector(target)
    fwd = (target - loc).normalized()
    rot = fwd.to_track_quat("-Z", "Y").to_matrix().to_4x4()
    return Matrix.Translation(loc) @ rot


def frame_ok(caster, mw, hfov, target_dist, near):
    """Reject cameras behind geometry or with something inside the near plane (9 frustum rays)."""
    loc = mw.to_translation()
    R = mw.to_3x3()
    t = math.tan(hfov / 2) * 0.9
    blocked = 0
    for x in (-t, 0.0, t):
        for y in (-t, 0.0, t):
            d = (R @ Vector((x, y, -1.0))).normalized()
            dist, _ = caster.first_hit(loc, d)
            if dist is None:
                continue
            if dist < near:
                return False
            if x == 0.0 and y == 0.0 and dist < 0.8 * target_dist:
                return False  # view axis blocked before the target: camera behind an occluder
            if dist < 0.25 * target_dist:
                blocked += 1
    return blocked <= 3


def fib_dirs(n, e_lo, e_hi):
    zlo, zhi = math.sin(math.radians(e_lo)), math.sin(math.radians(e_hi))
    g = math.pi * (3 - math.sqrt(5))
    i = np.arange(n)
    z = zlo + (zhi - zlo) * (i + 0.5) / n
    r = np.sqrt(np.maximum(0, 1 - z * z))
    return np.stack([r * np.cos(g * i), r * np.sin(g * i), z], axis=1)


def unit_sphere_bins(n):
    i = np.arange(n) + 0.5
    z = 1 - 2 * i / n
    r = np.sqrt(1 - z * z)
    g = math.pi * (3 - math.sqrt(5)) * np.arange(n)
    return np.stack([r * np.cos(g), r * np.sin(g), z], axis=1)


def hfov_of(cam_data):
    sensor = cam_data.sensor_height if cam_data.sensor_fit == "VERTICAL" else cam_data.sensor_width
    return 2 * math.atan(sensor / 2.0 / cam_data.lens)


class Model:
    """Point set + candidate cameras + per-candidate visibility (flat arrays)."""

    def __init__(self, scene, depsgraph, hero, res, opts, log=print):
        self.o, self.res, self.log = opts, res, log
        t0 = time.time()
        self.rng = np.random.default_rng(opts["seed"])
        depth = opts.get("subject_depth", 0.0)
        if depth and hero is None:
            raise SystemExit("subject_depth requires a hero camera")
        # A huge ground plane can shrink a dense subject to just 64 triangles
        # under the global area cap, leaving holes in the visibility tests.
        V, T, self.owner, self.names = scene_mesh(depsgraph, max_tris=None if depth else 3_000_000, log=log)
        self.V, self.T = V, T
        self.caster = Caster(V, T)
        objs = {}
        self.P, self.N, feat, self.ptri = sample_points(V, T, self.owner, opts["points"], self.rng, self.names, objs)
        self.obj_inr = objs["obj_inr"]
        self.n_global = len(self.P)  # points past this index are the turnaround ring's subject samples (setup_ring)
        self.ring = None           # setup_ring's verdict and numbers
        self.ring_sector = {}      # ring candidate index -> its azimuth sector
        self.mn, self.mx = robust_bounds(self.P)
        center = (self.mn + self.mx) / 2
        self.hero = hero
        self.near = 0.1
        if hero is not None:
            self.near = max(hero.data.clip_start, 1e-3)
            hpos = np.array(hero.matrix_world.to_translation())
            hfwd = np.array((hero.matrix_world.to_3x3() @ Vector((0, 0, -1))).normalized())
            d, _ = self.caster.first_hit(hpos, hfwd)
            self.R = depth or (d if d is not None else float(np.linalg.norm(center - hpos)))
            self.O = hpos + hfwd * self.R
            self.hero_hfov = hfov_of(hero.data)
        else:
            self.O = center
            self.R = max(float(np.linalg.norm(self.mx - self.mn)) / 2, 0.25)
            self.hero_hfov = math.radians(50)
        if depth:
            # Keep global bounds but give the planner actual foreground observations.
            a, b, c, ids = local_triangles(V, T, np.arange(len(T)), self.O, depth, depth / 5)
            pts, normals, tri = sample_triangles(a, b, c, opts["points"] // 3, self.rng)
            k = len(pts)
            self.P[:k], self.N[:k], self.ptri[:k] = pts, normals, ids[tri]
            feat[:k] = self.obj_inr[self.owner[self.ptri[:k]]]
        # thin-geometry weight: features ~1 px wide at the hero distance (grass blades) score 1, 4 px and up 0
        self.detail = self.detail_of(feat)
        dobj = {}
        for t_, d_ in zip(self.owner[self.ptri].tolist(), self.detail.tolist()):
            dobj[self.names[t_]] = round(d_, 2)
        top = sorted(((v, k) for k, v in dobj.items() if v > 0), reverse=True)
        self.detail_objects = {k: v for v, k in top}
        log("[planner] thin geometry (%d objects > 0): %s" % (len(top), ", ".join("%s %.2f" % (k, v) for v, k in top[:12])))
        self.w = self.weight_of(self.P)
        self.t_setup = time.time() - t0
        self.cands = []      # (kind, Matrix, hfov)
        self.rejected = {}
        self.regions = []    # focus regions of the operator's anchors (set_regions); none = a plain plan
        self.focus_of = {}   # candidate index -> index of the region it was generated for
        self.kp = None       # per-point observation target while a focus region is planned (State.gain); None = o["k"]
        # calibrate the inside test on the hero camera: it is known to be a valid viewpoint
        self.vote = True
        if hero is not None and not is_free(self.caster, hpos.tolist(), 0.0, True):
            self.vote = False
            self.log("[planner] WARNING hero camera fails the inside-geometry vote (single-sided / outward-normal "
                     "room?): back-face test disabled, clearance only")

    def detail_of(self, feat):
        f_hero = self.R * 2 * math.tan(self.hero_hfov / 2) / self.res
        return np.clip(np.log2(4 * f_hero / np.maximum(feat, 1e-9)) / 2.0, 0.0, 1.0)

    def weight_of(self, P):
        dO = np.linalg.norm(P - self.O, axis=1)
        return 1.0 + self.o["focus"] * np.exp(-0.5 * (dO / self.R) ** 2)

    # ------------------------------------------------ candidate generation
    def _add(self, kind, loc, target, hfov, clearance):
        loc, target = np.asarray(loc, float), np.asarray(target, float)
        td = float(np.linalg.norm(target - loc))
        if td < 1e-6:
            return
        if not is_free(self.caster, loc, clearance, self.vote):
            self.rejected[kind + ":inside"] = self.rejected.get(kind + ":inside", 0) + 1
            return
        hfov = min(hfov * self.o.get("fov_scale", 1.0), math.radians(120.0))
        mw = look_at(loc, target)
        if not frame_ok(self.caster, mw, hfov, td, self.near * 3):
            self.rejected[kind + ":frame"] = self.rejected.get(kind + ":frame", 0) + 1
            return
        self.cands.append((kind, mw, hfov))

    def clusters(self, cell):
        """Surface clusters: per occupied voxel, the sample nearest the voxel mean (a point ON the surface)."""
        key = np.floor(self.P / cell).astype(np.int64)
        _u, inv, cnt = np.unique(key, axis=0, return_inverse=True, return_counts=True)
        inv = inv.reshape(-1)
        sums = np.zeros((len(cnt), 3))
        np.add.at(sums, inv, self.P)
        mean = sums / cnt[:, None]
        d = np.linalg.norm(self.P - mean[inv], axis=1)
        order = np.lexsort((d, inv))
        first = order[np.r_[0, np.nonzero(np.diff(inv[order]))[0] + 1]]
        return self.P[first], cnt[inv[first]]

    def generate(self):
        o, rng, O, R = self.o, self.rng, self.O, self.R
        t0 = time.time()
        cl, ccnt = self.clusters(max(R * 0.2, 1e-3))
        self.n_clusters = len(cl)

        def pick_cluster(loc, maxd):
            d = np.linalg.norm(cl - loc, axis=1)
            ok = np.nonzero((d < maxd) & (d > 0.05 * R))[0]
            if len(ok) == 0:
                return O
            pw = ccnt[ok] / ccnt[ok].sum()
            return cl[ok[rng.choice(len(ok), p=pw)]]

        e_lo, e_hi = (float(x) for x in o["elev"].split(","))
        for k in (float(x) for x in o["shells"].split(",")):
            for dv in fib_dirs(o["shell_dirs"], e_lo, e_hi):
                dv = dv + rng.normal(0, 0.03, 3)
                loc = O + dv / np.linalg.norm(dv) * R * k
                fov = math.radians(rng.choice([45.0, 55.0, 65.0]))
                self._add("shell", loc, O + rng.normal(0, 0.12, 3) * R, fov, 0.02 * R)
                self._add("shell", loc, pick_cluster(loc, 2.5 * R), fov, 0.02 * R)
        if self.hero is not None:
            hpos = np.array(self.hero.matrix_world.to_translation())
            for _ in range(o["hero_nb"]):
                loc = hpos + rng.normal(0, 1, 3) * np.array([1, 1, 0.6]) * 0.25 * R
                tgt = O + rng.normal(0, 1, 3) * np.array([1, 1, 0.5]) * 0.2 * R
                fov = min(math.radians(80), self.hero_hfov * rng.uniform(0.85, 1.35))
                self._add("hero_nb", loc, tgt, fov, 0.03 * R)
        lo = np.maximum(self.mn, O - 2.5 * R)
        hi = np.minimum(self.mx, O + 2.5 * R)
        span = hi - lo
        for _ in range(o["interior"]):
            loc = lo + span * np.array([rng.uniform(0.05, 0.95), rng.uniform(0.05, 0.95), rng.uniform(0.1, 0.7)])
            self._add("interior", loc, pick_cluster(loc, 1.5 * R), math.radians(rng.uniform(55, 75)), 0.04 * R)
        # near "detail" cameras on thin geometry (and some on anything), within reach of the hero target
        dO = np.linalg.norm(self.P - O, axis=1)
        pw = (0.2 + self.detail) * np.exp(-0.5 * (dO / (1.5 * R)) ** 2)
        pw /= pw.sum()
        dd_lo, dd_hi = (float(x) for x in o["detail_dist"].split(","))
        toward = np.array(self.hero.matrix_world.to_translation()) if self.hero is not None else O + np.array([0, 0, R])
        for i in rng.choice(len(self.P), size=o["detail"], p=pw):
            p, n = self.P[i], self.N[i]
            if np.dot(n, toward - p) < 0:
                n = -n  # thin/two-sided geometry: approach from the side facing the viewer region
            u = n + rng.normal(0, 0.6, 3)
            u[2] = abs(u[2]) * 0.8 + 0.1  # from above the horizon
            u /= np.linalg.norm(u)
            dist = R * rng.uniform(dd_lo, dd_hi)
            self._add("detail", p + u * dist, p, math.radians(rng.uniform(45, 60)), min(0.01 * R, 0.3 * dist))
        self.generate_focus()
        self.t_generate = time.time() - t0
        self.log("[planner] candidates %s rejected %s clusters %d (%.1fs)" % (
            {k: sum(1 for c in self.cands if c[0] == k) for k in ("shell", "hero_nb", "interior", "detail")},
            self.rejected, self.n_clusters, self.t_generate))

    # ------------------------------------------------ focus regions (operator anchors)
    def set_regions(self, items, counts=None):
        """One focus region per anchor {id, position, target, fov_deg} (Blender world): the surface its camera sees, found
        with the planner's own visibility test (frustum, facing, BVH occlusion), each point weighted toward the frame
        centre and the look-at target (anchor_views.frustum_weights) and the weights summarised as a centre, a radius
        and the hemisphere of directions to cover it from (anchor_views.summarize). Falls back to the surface nearest
        the target when the frame shows (almost) nothing. counts: the views each anchor will get (anchor_views.budget),
        which sizes its candidate set (generate_focus)."""
        import anchor_views as av
        for ri, it in enumerate(items):
            pos, tgt = np.asarray(it["position"], float), np.asarray(it["target"], float)
            hfov = math.radians(float(it["fov_deg"]))
            dist = float(np.linalg.norm(tgt - pos))
            mw = look_at(pos, tgt)
            idx = self.observe(mw, hfov)[0]
            t = math.tan(hfov / 2)
            w = np.zeros(len(self.P))
            if len(idx):
                pc = (self.P[idx] - pos) @ np.array(mw.to_3x3())
                depth = -pc[:, 2]
                ratio = np.maximum(np.abs(pc[:, 0]), np.abs(pc[:, 1])) / (t * depth)
                gap = np.linalg.norm(self.P[idx] - tgt, axis=1) / (dist * t)
                w[idx] = av.frustum_weights(depth, ratio, dist, gap)
            seen = int((w > 0).sum())
            fallback = seen < 12
            if fallback:  # nothing (or a sliver) in the frame: the surface around the look-at target
                near = np.argsort(np.linalg.norm(self.P - tgt, axis=1))[:max(40, len(self.P) // 200)]
                w = np.zeros(len(self.P))
                w[near] = 1.0
            s = av.summarize(self.P[w > 0], self.N[w > 0], w[w > 0], pos)
            s.update({"points_seen": seen, "fallback": fallback})
            self.regions.append({"id": it["id"], "pos": pos, "tgt": tgt, "hfov": hfov, "dist": dist, "w": w, "summary": s,
                                 "want": int(counts[ri]) if counts is not None and ri < len(counts) else None})

    def generate_focus(self):
        """Candidate cameras for every focus region (kind "focus"): directions over the region's viewing hemisphere
        (a flat face: its front hemisphere, grazing to frontal; anything else: the arc around the anchor's side of it),
        at several distances that frame the region (anchor_views.focus_distances), each aimed at a region surface point
        that faces it. The same rejections as any candidate: inside geometry, near-plane hit, occluded axis; plus the
        scene bounds. Seeded per anchor with its own generator, so the plain candidates and their order never change."""
        import anchor_views as av
        o = self.o
        # candidates scale with the views an anchor will get (about 2.4 directions per wanted view, 5 distances each, about
        # half survive), at most focus_dirs per anchor and FOCUS_DIRS_TOTAL over all of them: twelve anchors cost no more
        # planning time than three
        dirs = [int(o["focus_dirs"]) if reg["want"] is None else int(min(o["focus_dirs"], max(24, math.ceil(2.4 * reg["want"]))))
                for reg in self.regions]
        if sum(dirs) > FOCUS_DIRS_TOTAL:
            dirs = [max(24, int(d * FOCUS_DIRS_TOTAL / sum(dirs))) for d in dirs]
        for ri, reg in enumerate(self.regions):
            n_dirs = dirs[ri]
            s, w = reg["summary"], reg["w"]
            rng = np.random.default_rng((zlib.crc32(str(reg["id"]).encode()) + int(o["seed"])) % (2 ** 32))
            c, rad = np.asarray(s["center"]), max(s["radius"], 0.06 * reg["dist"])
            core = np.nonzero(w >= av.CORE * w.max())[0]
            Pc, Nc, wc = self.P[core], self.N[core], w[core]
            e_lo, e_hi = (-10.0, 85.0) if s["flat"] else (float(x) for x in o["elev"].split(","))
            min_d = max(self.near * 8, 0.04 * reg["dist"])
            n0 = len(self.cands)
            for d in av.cap_dirs(s["axis"], s["half_deg"], n_dirs, (e_lo, e_hi)):
                fov = math.radians(float(rng.choice([45.0, 55.0, 65.0])))
                for dist in av.focus_distances(rad, fov, reg["dist"], min_d):
                    loc = c + (d + rng.normal(0, 0.02, 3)) * dist
                    if not av.inside(loc, (self.mn, self.mx)):
                        self.rejected["focus:bounds"] = self.rejected.get("focus:bounds", 0) + 1
                        continue
                    rel = loc - Pc
                    dd = np.linalg.norm(rel, axis=1)
                    ok = np.nonzero((np.abs(np.einsum("ij,ij->i", rel, Nc)) > 0.15 * dd) & (dd > 0.5 * min_d))[0]
                    if not len(ok):
                        self.rejected["focus:nothing_facing"] = self.rejected.get("focus:nothing_facing", 0) + 1
                        continue
                    aim = Pc[ok[rng.choice(len(ok), p=wc[ok] / wc[ok].sum())]]
                    k0 = len(self.cands)
                    self._add("focus", loc, aim, fov, min(0.01 * self.R, 0.3 * dist))
                    if len(self.cands) > k0:
                        self.focus_of[k0] = ri
            reg["candidates"] = len(self.cands) - n0

    # ------------------------------------------------ turnaround ring
    def _ground_split(self, pts, nrm, band):
        """Ground level zg under the target (lowest near-horizontal level open to the sky, so a slab floor's underside is
        not it) and the masks: ground (near-horizontal at zg) and above (everything else above zg - band)."""
        ray, up, eps = self.caster.bvh.ray_cast, Vector((0.0, 0.0, 1.0)), 1e-3 * band
        open_up = np.array([ray(Vector((p[0], p[1], p[2] + eps)), up, 1e7)[0] is None for p in pts.tolist()], bool)
        zg = float(np.quantile(pts[open_up, 2], 0.02)) if open_up.any() else float(np.quantile(pts[:, 2], 0.02))
        ground = (np.abs(nrm[:, 2]) > 0.9) & (np.abs(pts[:, 2] - zg) < band)
        return zg, ground, ~ground & (pts[:, 2] > zg - band)

    def _frame_edge_raised(self, hpos, zg, band, reach):
        """Share of rays through the hero frame's border (32, just inside it) whose first hit within reach is raised
        surface (not the ground level, not sky or far background)."""
        ray = self.caster.bvh.ray_cast
        mw = self.hero.matrix_world
        Rm = mw.to_3x3()
        t = math.tan(self.hero_hfov / 2) * 0.95
        pts = []
        for i in range(8):
            u = -t + 2 * t * (i + 0.5) / 8
            pts += [(u, t), (u, -t), (t, u), (-t, u)]
        hits = 0
        for x, y in pts:
            d = (Rm @ Vector((x, y, -1.0))).normalized()
            loc, nrm, _i, dist = ray(Vector(hpos), d, reach)
            if loc is None:
                continue
            if abs(nrm.z) > 0.9 and abs(loc.z - zg) < band:
                continue  # the ground level
            if loc.z <= zg - band:
                continue
            hits += 1
        return hits / len(pts)

    def _enclosed(self, Cs, rs, reach):
        """Something overhead and around: the ray straight up from just above the subject and most of 8 rays 30 deg above
        the horizon hit geometry within reach (a ceiling, walls, a canopy). Interiors are not turnarounds."""
        ray = self.caster.bvh.ray_cast
        top = Vector((float(Cs[0]), float(Cs[1]), float(Cs[2] + 1.05 * rs)))
        up_hit = ray(top, Vector((0.0, 0.0, 1.0)), reach)[0] is not None
        side = 0
        for i in range(8):
            a = 2 * math.pi * i / 8
            side += ray(top, Vector((math.cos(a) * 0.866, math.sin(a) * 0.866, 0.5)), reach)[0] is not None
        return up_hit and side >= 5, int(up_hit), side

    def setup_ring(self):
        """Decide whether the scene is a turnaround and, if so, add the ring: ring_points dense samples on and around the
        subject (appended after the area-weighted set, so its indices and the plain candidates never move) and "ring"
        candidates around the subject centre at RING_DIST x the hero-to-centre distance and RING_ELEV_DEG,
        RING_AZ_PER_SECTOR azimuths per sector, each framing the subject whole or in part. Seeded with its own generator.

        A turnaround is a compact raised object standing apart from the rest of the scene that cameras can circle:
          subject   surface above the ground level in what the hero frames around its target (2x the frame half-width);
          compact   its radius is under RING_MAX_SCENE of the scene radius and RING_MAX_HERO of the hero's distance to it
                    (a hero inside a street, a room or a diorama frames surroundings, not an object);
          apart     the hero frame's border shows mostly ground, sky or far background (RING_MAX_EDGE), and at most
                    RING_MAX_AROUND of the raised surface within RING_AROUND subject radii is tall and beyond 1.3 of them
                    (a street, a landscape or a room continues around it; rocks and grass do not);
          open      not enclosed (_enclosed: ceiling or canopy plus walls);
          circled   at least ring_min_sectors of ring_sectors azimuth sectors (and every back one) keep RING_MIN_FREE of
                    their ring candidates free (not inside geometry, nothing in front of the subject).
        When it is not, nothing is added and the candidates it tried are dropped with their counts: the plan is the plain one."""
        o = self.o
        info = {"applied": False}
        self.ring = info
        if float(o["ring"]) <= 0:
            info["reason"] = "off (ring=0)"
            return
        if self.hero is None:
            info["reason"] = "no hero camera"
            return
        rng = np.random.default_rng(int(o["seed"]) + 7919)
        hpos = np.array(self.hero.matrix_world.to_translation())
        r0 = max(2.0 * self.R * math.tan(self.hero_hfov / 2), 1e-3)
        A, B, C, own = local_triangles(self.V, self.T, self.owner, self.O, r0, r0 / 6)
        pts, nrm, tri = sample_triangles(A, B, C, 4000, rng)
        keep = np.linalg.norm(pts - self.O, axis=1) <= r0
        pts, nrm, tri = pts[keep], nrm[keep], tri[keep]
        if len(pts) < 100:
            info["reason"] = "too little surface around the hero target (%d samples)" % len(pts)
            return
        band = 0.04 * r0
        zg, ground, subj = self._ground_split(pts, nrm, band)
        info["ground_frac"] = round(float(ground.mean()), 3)
        if subj.mean() < 0.01 or subj.sum() < 40:
            info["reason"] = "nothing stands above the ground at the hero target"
            return
        lo, hi = np.quantile(pts[subj], 0.02, axis=0), np.quantile(pts[subj], 0.98, axis=0)
        Cs = (lo + hi) / 2
        rs = max(float(np.quantile(np.linalg.norm(pts[subj] - Cs, axis=1), 0.95)), 1e-3)
        Rs = max(float(np.linalg.norm(hpos - Cs)), 2 * rs)
        scene_r = max(float(np.linalg.norm(self.mx - self.mn)) / 2, 1e-3)
        info.update({"centre": [round(float(x), 3) for x in Cs], "radius": round(rs, 3), "dist": round(Rs, 3),
                     "scene_radius": round(scene_r, 3),
                     "flat_frac": round(float((np.abs(nrm[subj, 2]) > 0.7).mean()), 3)})
        if rs > RING_MAX_SCENE * scene_r:
            info["reason"] = "the subject is most of the scene (radius %.2f of scene %.2f)" % (rs, scene_r)
            return
        if rs > RING_MAX_HERO * Rs:
            info["reason"] = "the hero stands inside or at the edge of what it frames (subject radius %.2f, hero %.2f away)" % (rs, Rs)
            return
        # apart, 1: the hero frame's border shows ground, sky or distant background, not more raised scene
        edge = self._frame_edge_raised(hpos, zg, band, 3 * Rs)
        info["edge_frac"] = round(edge, 3)
        if edge > RING_MAX_EDGE:
            info["reason"] = "the scene runs past the hero frame (%.0f%% of its border is raised surface)" % (100 * edge)
            return
        # apart, 2: no tall surface around the subject (low clutter such as rocks or grass does not block an orbit)
        A2, B2, C2, _o2 = local_triangles(self.V, self.T, self.owner, Cs, RING_AROUND * rs, rs / 3)
        p2, n2, _t2 = sample_triangles(A2, B2, C2, 4000, rng)
        d2 = np.linalg.norm(p2 - Cs, axis=1)
        p2, n2, d2 = p2[d2 <= RING_AROUND * rs], n2[d2 <= RING_AROUND * rs], d2[d2 <= RING_AROUND * rs]
        raised = ~((np.abs(n2[:, 2]) > 0.9) & (np.abs(p2[:, 2] - zg) < band)) & (p2[:, 2] > zg - band)
        top = float(np.quantile(pts[subj, 2], 0.98))
        tall = raised & (d2 > 1.3 * rs) & (p2[:, 2] > zg + 0.5 * (top - zg))
        around = float(tall.sum()) / max(float(raised.sum()), 1.0)
        info["around_frac"] = round(around, 3)
        if around > RING_MAX_AROUND:
            info["reason"] = "the scene continues around the subject (%.0f%% of the raised surface near it is tall and beyond it)" % (100 * around)
            return
        enclosed, up_hit, side_hits = self._enclosed(Cs, rs, 4 * Rs)
        info["enclosure"] = {"up": up_hit, "side": side_hits}
        if enclosed:
            info["reason"] = "enclosed (ceiling or canopy and walls around the subject)"
            return
        self.ring_c, self.ring_rs, self.ring_Rs = Cs, rs, Rs
        self.ring_haz = math.atan2(hpos[1] - Cs[1], hpos[0] - Cs[0])
        nsec = int(o["ring_sectors"])
        n0, rej0, ray0 = len(self.cands), dict(self.rejected), self.caster.n
        tried = RING_AZ_PER_SECTOR * len(RING_ELEV_DEG) * len(RING_DIST)
        for s in range(nsec):
            for j in range(RING_AZ_PER_SECTOR):
                az = self.ring_haz + 2 * math.pi * (s + (j + 0.5) / RING_AZ_PER_SECTOR - 0.5) / nsec
                for el_deg in RING_ELEV_DEG:
                    for k in RING_DIST:
                        d = max(k * Rs, 1.25 * rs + 3 * self.near)
                        el = math.radians(el_deg + rng.uniform(-4.0, 4.0))
                        loc = Cs + d * np.array([math.cos(el) * math.cos(az), math.cos(el) * math.sin(az), math.sin(el)])
                        fov = min(max(2 * math.atan(float(rng.choice([0.8, 1.25])) * rs / d), math.radians(20.0)), math.radians(90.0))
                        tgt = Cs + rng.normal(0, 0.12, 3) * rs
                        c0 = len(self.cands)
                        self._add("ring", loc, tgt, fov, 0.02 * self.R)
                        if len(self.cands) > c0:
                            self.ring_sector[c0] = s
        per = [0] * nsec
        for s in self.ring_sector.values():
            per[s] += 1
        alive = [s for s in range(nsec) if per[s] >= max(RING_MIN_CANDS, RING_MIN_FREE * tried)]
        back = [s for s in range(nsec) if abs(s - nsec / 2) <= 1]
        info["candidates_per_sector"] = per
        if len(alive) < int(o["ring_min_sectors"]) or not all(s in alive for s in back):
            del self.cands[n0:]
            self.rejected, self.caster.n, self.ring_sector = rej0, ray0, {}
            info["reason"] = "cameras cannot circle the subject (%d of %d sectors keep %d of %d candidates free)" % (
                len(alive), nsec, max(RING_MIN_CANDS, math.ceil(RING_MIN_FREE * tried)), tried)
            return
        for c in [c for c, s in self.ring_sector.items() if s not in alive]:  # a sector that cannot be circled plans nothing
            del self.ring_sector[c]
        # subject samples, drawn again around the subject itself: the subject and the ground ring around it
        A, B, C, own = local_triangles(self.V, self.T, self.owner, Cs, 1.5 * rs, rs / 4)
        pts, nrm, tri = sample_triangles(A, B, C, int(o["ring_points"]) * 2, rng)
        near = np.nonzero((np.linalg.norm(pts - Cs, axis=1) <= 1.5 * rs) & (pts[:, 2] > zg - band))[0]
        n_add = min(int(o["ring_points"]), len(near))
        sel = np.sort(rng.choice(near, size=n_add, replace=False))
        P2, N2 = pts[sel], nrm[sel]
        self.P = np.concatenate([self.P, P2])
        self.N = np.concatenate([self.N, N2])
        self.detail = np.concatenate([self.detail, self.detail_of(self.obj_inr[own[tri[sel]]])])
        self.w = np.concatenate([self.w, self.weight_of(P2)])
        for reg in self.regions:  # focus regions were measured on the area-weighted set
            reg["w"] = np.concatenate([reg["w"], np.zeros(n_add)])
        info.update({"applied": True, "alive_sectors": alive, "points": n_add})
        self.log("[planner] turnaround ring: subject centre %s radius %.2f, hero %.2f away, %d ring candidates %s, %d subject samples" % (
            info["centre"], rs, Rs, len(self.ring_sector), per, n_add))

    def ring_sector_of(self, mw, hfov):
        """Azimuth sector of a view that sees the subject up close (centre in frame, within RING_NEAR ring distances, and
        nothing in front of the subject on the way to its centre), else -1."""
        C = np.array(mw.to_translation())
        d = self.ring_c - C
        dist = float(np.linalg.norm(d))
        if dist < 1e-9 or dist > RING_NEAR * self.ring_Rs:
            return -1
        f = np.array((mw.to_3x3() @ Vector((0, 0, -1))).normalized())
        if math.acos(max(-1.0, min(1.0, float(f @ d) / dist))) > 0.9 * hfov / 2:
            return -1
        hit = self.caster.bvh.ray_cast(Vector(C), Vector(d / dist), dist)[3]
        if hit is not None and hit < dist - 1.3 * self.ring_rs:
            return -1  # occluded before it reaches the subject
        nsec = int(self.o["ring_sectors"])
        az = math.atan2(C[1] - self.ring_c[1], C[0] - self.ring_c[0]) - self.ring_haz
        return int(round(az / (2 * math.pi / nsec))) % nsec

    # ------------------------------------------------ visibility
    def observe(self, mw, hfov):
        """Visible point indices + unit view dirs (point->camera) + pixel footprint (m/px) for one camera."""
        C = np.array(mw.to_translation())
        Rm = np.array(mw.to_3x3())
        rel = self.P - C
        pc = rel @ Rm  # camera coords (x right, y up, -z forward)
        depth = -pc[:, 2]
        t = math.tan(hfov / 2)
        dist = np.linalg.norm(rel, axis=1)
        vdir = -rel / np.maximum(dist, 1e-12)[:, None]
        facing = np.abs(np.einsum("ij,ij->i", vdir, self.N)) > GRAZING_COS
        m = (depth > self.near * 1.5) & (np.abs(pc[:, 0]) < t * depth) & (np.abs(pc[:, 1]) < t * depth) & facing
        idx = np.nonzero(m)[0]
        ray = self.caster.bvh.ray_cast
        Cv = Vector(C)
        ds = dist[idx]
        lim = (ds * (1 - 2e-3) - 1e-4).tolist()
        keep = [False] * len(idx)
        for j, (r, d, lo) in enumerate(zip(rel[idx].tolist(), (ds * 1.01 + 1e-4).tolist(), lim)):
            hd = ray(Cv, r, d)[3]
            keep[j] = hd is None or hd >= lo
        self.caster.n += len(idx)
        idx = idx[np.array(keep, bool)]
        foot = dist[idx] * 2 * t / self.res
        return idx, vdir[idx], foot

    def visibility(self):
        t0 = time.time()
        bins = unit_sphere_bins(N_DIR_BINS)
        idx_l, dir_l, foot_l = [], [], []
        for _kind, mw, hfov in self.cands:
            idx, vd, ft = self.observe(mw, hfov)
            idx_l.append(idx)
            dir_l.append(np.argmax(vd @ bins.T, axis=1).astype(np.uint8))
            foot_l.append(ft)
        self.off = np.r_[0, np.cumsum([len(x) for x in idx_l])]
        self.c_idx = np.concatenate(idx_l) if idx_l else np.zeros(0, np.int64)
        self.c_dir = np.concatenate(dir_l) if dir_l else np.zeros(0, np.uint8)
        foot = np.concatenate(foot_l) if foot_l else np.zeros(0)
        fmin = np.full(len(self.P), np.inf)
        np.minimum.at(fmin, self.c_idx, foot)
        self.fmin = fmin
        self.c_scale = np.clip(np.floor(np.log2(foot / fmin[self.c_idx])), 0, N_SCALE_BINS - 1).astype(np.uint8)
        self.domain = np.isfinite(fmin)  # points some candidate can see: the coverage denominator
        self.bins = bins
        self.t_visibility = time.time() - t0
        self.log("[planner] visibility: %d obs over %d candidates, %d/%d points in domain (%.1fs)" % (
            len(self.c_idx), len(self.cands), self.domain.sum(), len(self.P), self.t_visibility))

    def observe_binned(self, mw, hfov):
        idx, vd, ft = self.observe(mw, hfov)
        d = np.argmax(vd @ self.bins.T, axis=1).astype(np.uint8)
        fm = np.where(np.isfinite(self.fmin[idx]), self.fmin[idx], ft)
        s = np.clip(np.floor(np.log2(ft / np.minimum(fm, ft))), 0, N_SCALE_BINS - 1).astype(np.uint8)
        return idx, d, s


class State:
    def __init__(self, n_points):
        self.cnt = np.zeros(n_points, np.int32)
        self.dmask = np.zeros(n_points, np.uint64)
        self.smask = np.zeros(n_points, np.uint8)

    def gain(self, m, idx, d, s):
        o = m.o
        kp = getattr(m, "kp", None)
        under = self.cnt[idx] < (o["k"] if kp is None else kp[idx])
        newd = ((self.dmask[idx] >> d.astype(np.uint64)) & np.uint64(1)) == 0
        news = ((self.smask[idx] >> s) & 1) == 0
        g = under + o["w_dir"] * newd + news * (o["w_scale"] + o["w_fine"] * m.detail[idx] * (s == 0))
        return float(np.dot(m.w[idx], g))

    def add(self, idx, d, s):
        np.add.at(self.cnt, idx, 1)
        np.bitwise_or.at(self.dmask, idx, np.left_shift(np.uint64(1), d.astype(np.uint64)))
        np.bitwise_or.at(self.smask, idx, np.left_shift(np.uint8(1), s))


def lazy_greedy(m, st, pool, n, chosen, cap=None):
    """Pick n candidates from pool maximising State.gain (submodular -> lazy evaluation is exact).
    cap = {"members": set of candidate indices, "left": int}: at most cap["left"] more members may be picked
    (shared across calls; ruling 10's hero_cap), the rest of them are skipped."""
    def obs(c):
        a, b = m.off[c], m.off[c + 1]
        return m.c_idx[a:b], m.c_dir[a:b], m.c_scale[a:b]
    heap = [(-st.gain(m, *obs(c)), c) for c in pool if c not in chosen]
    heapq.heapify(heap)
    picked = []
    while heap and len(picked) < n:
        _g, c = heapq.heappop(heap)
        if cap is not None and c in cap["members"] and cap["left"] <= 0:
            continue
        g = st.gain(m, *obs(c))
        if heap and g < -heap[0][0] - 1e-9:
            heapq.heappush(heap, (-g, c))
            continue
        if cap is not None and c in cap["members"]:
            cap["left"] -= 1
        st.add(*obs(c))
        chosen.add(c)
        picked.append((c, g))
    return picked


# ---------------------------------------------------------------- stats + coverage map

def popcount64(x):
    x = x.astype(np.uint64)
    c = np.zeros(len(x), np.int32)
    for _ in range(N_DIR_BINS):
        c += (x & np.uint64(1)).astype(np.int32)
        x = x >> np.uint64(1)
    return c


def coverage_stats(m, st):
    k = m.o["k"]
    dom = m.domain
    dO = np.linalg.norm(m.P - m.O, axis=1)
    hero_vis = getattr(m, "hero_vis", np.zeros(len(m.P), bool))
    subject = np.arange(len(m.P)) >= getattr(m, "n_global", len(m.P))  # the turnaround ring's subject samples
    subsets = {
        "all": dom,
        "hero_visible": dom & hero_vis,
        "thin_detail": dom & (m.detail > 0.5),
        "periphery": dom & (dO > 1.5 * m.R),
        "subject": dom & subject,
    }
    ndir = popcount64(st.dmask)
    nscale = popcount64(st.smask.astype(np.uint64))
    out = {"k": k, "domain_points": int(dom.sum()), "points": len(m.P)}
    for name, sel in subsets.items():
        n = int(sel.sum())
        if n == 0:
            continue
        c = st.cnt[sel]
        nd = ndir[sel]
        out[name] = {
            "n": n,
            "seen_ge_k": round(float((c >= k).mean()), 4),
            "seen_ge_1": round(float((c >= 1).mean()), 4),
            "unseen": round(float((c == 0).mean()), 4),
            "median_obs": float(np.median(c)),
            "dir_bins_hist": {str(b): round(float((np.minimum(nd, 6) == b).mean()), 4) for b in range(7)},
            "dir_bins_mean": round(float(nd.mean()), 2),
            "finest_scale_seen": round(float(((st.smask[sel] & 1) > 0).mean()), 4),
            "scales_mean": round(float(nscale[sel].mean()), 2),
        }
    return out


def _png(path, rgb):
    h, w, _ = rgb.shape
    raw = b"".join(b"\x00" + rgb[y].tobytes() for y in range(h))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def _colour(cnt, ndir, k):
    """0 obs red, below K orange->yellow, covered green brightening with angle diversity."""
    col = np.zeros((len(cnt), 3))
    col[cnt == 0] = (200, 30, 30)
    part = (cnt > 0) & (cnt < k)
    f = (cnt[part] / k)[:, None]
    col[part] = (1 - f) * np.array([230, 110, 20]) + f * np.array([235, 215, 40])
    cov = cnt >= k
    g = np.clip((ndir[cov] - 1) / 7.0, 0, 1)[:, None]
    col[cov] = (1 - g) * np.array([40, 120, 50]) + g * np.array([120, 240, 140])
    return col.astype(np.uint8)


def coverage_map(m, st, path, title_views=None, size=640):
    """Two panels: top-down XY of the domain, and the hero image plane; each point coloured by coverage."""
    k = m.o["k"]
    ndir = popcount64(st.dmask)
    col = _colour(st.cnt, ndir, k)
    img = np.full((size, size * 2 + 8, 3), 24, np.uint8)
    dom = m.domain
    P = m.P[dom]
    lo, hi = P[:, :2].min(0), P[:, :2].max(0)
    sc = (size - 20) / max(hi - lo)
    order = np.argsort(m.P[dom][:, 2])  # draw low points first
    xy = ((P[order, :2] - lo) * sc + 10).astype(int)
    c = col[dom][order]
    img[size - 1 - xy[:, 1], xy[:, 0]] = c
    for dx, dy in ((1, 0), (0, 1), (1, 1)):
        img[np.clip(size - 1 - xy[:, 1] - dy, 0, size - 1), np.clip(xy[:, 0] + dx, 0, size - 1)] = c
    # mark the hero target and selected camera positions
    if title_views:
        for loc in title_views:
            u, v = ((np.array(loc[:2]) - lo) * sc + 10).astype(int)
            if 0 <= u < size and 0 <= v < size:
                img[max(0, size - 1 - v - 1):size - v + 1, max(0, u - 1):u + 2] = (90, 160, 255)
    u, v = ((m.O[:2] - lo) * sc + 10).astype(int)
    img[max(0, size - 1 - v - 3):size - v + 3, max(0, u - 3):u + 4] = (255, 255, 255)
    if m.hero is not None:
        idx, _vd, _f = m.observe(m.hero.matrix_world, m.hero_hfov)
        mw = m.hero.matrix_world
        rel = m.P[idx] - np.array(mw.to_translation())
        pc = rel @ np.array(mw.to_3x3())
        t = math.tan(m.hero_hfov / 2)
        x = ((pc[:, 0] / -pc[:, 2]) / t * 0.5 + 0.5) * (size - 1)
        y = ((pc[:, 1] / -pc[:, 2]) / t * 0.5 + 0.5) * (size - 1)
        order = np.argsort(pc[:, 2])  # far first (more negative z = farther), near drawn last
        x, y = x[order].astype(int), y[order].astype(int)
        cc = col[idx][order]
        for dx in (0, 1, 2):
            for dy in (0, 1, 2):
                img[np.clip(size - 1 - y - dy, 0, size - 1), np.clip(size + 8 + x + dx, 0, img.shape[1] - 1)] = cc
    _png(path, img)


# ---------------------------------------------------------------- importance planner (scene-loading-012)

IMP_DEFAULTS = {
    "k": 4,                # good observations (footprint <= 2 x required) a patch needs to count as covered
    "cands": 1200,         # V candidate cameras
    "detail": 400,         # close candidates aimed at patches no V candidate resolves
    "w_dir": 0.5,          # gain for a new wanted viewing-direction bin
    "w_coarse": 0.3,       # gain for the first observation of a patch at any footprint
    "context_budget": 0.10,  # floor: fraction of views from context candidates (ruling 7)
    "fly_budget": 0.0,       # floor: fraction of views from fly candidates, i.e. from inside the scene looking around.
                             # Coverage gain alone picks few of them, yet a viewer walking through the scene stands
                             # exactly there (night-market rankings by eye, 2026-11-27). They are picked for spread:
                             # each one is the fly candidate farthest from every camera chosen so far. 0 = off.
    "fly_cands": 400,        # extra fly candidates drawn for that budget (the V draw alone has too few to spread)
    "mix_coverage": 0.0,     # fused plan: this share of the views comes from the coverage planner's shell, interior
                             # and detail cameras (its hero neighbourhood is left to this planner). The coverage planner
                             # won a walled alley by eye, this one won an object scene; a mix hedges both (2026-11-28).
    "lookup_floor": 0.15,    # floor: fraction of views looking up, pitch > +5 deg (ruling 5)
    "detail_budget": 0.1,    # floor: fraction of views from detail candidates
    "hero_cap": 1.0,         # ceiling: share of the views anchored on the main camera (hero, hero_nb, idle); 1 = no cap
                             # (today's plan). Ruling 10's benchmark value is 0.35.
    "ground_w": 1.0,         # weight x for floor patches within ground_r d0 (horizontal) of the pivot; 1 = off
    "ground_r": 1.5,
    "ground_steep": 0.0,     # > 0: those floor patches also want the direction bins at least this many degrees above
                             # the floor, so steep top-down views of them score (0 = off)
}
ANCHORED_KINDS = ("hero_nb", "idle")  # V components that sit about the hero camera (the hero view itself counts too)
LOOKUP_PITCH = 5.0


def ground_ring(P, N, O, d0, ground_z, r):
    """Floor patches near the subject: upward-facing, at the ground height, within r x d0 of the pivot horizontally.
    The floor right around the subject is in nearly every hero, orbit and low view, so it matters like the subject."""
    near_z = np.abs(P[:, 2] - ground_z) <= 0.03 * d0 + 1e-3
    up = N[:, 2] >= 0.8
    rh = np.linalg.norm(P[:, :2] - np.asarray(O)[:2], axis=1) <= r * d0
    return near_z & up & rh


def add_steep_bins(want, mask, steep_deg):
    """want_dir with every direction bin at least steep_deg above the horizon OR-ed in for the masked patches."""
    if steep_deg <= 0 or not mask.any():
        return want
    bins = unit_sphere_bins(N_DIR_BINS)
    steep = np.uint64(0)
    for i in np.nonzero(bins[:, 2] >= math.sin(math.radians(steep_deg)))[0]:
        steep |= np.left_shift(np.uint64(1), np.uint64(i))
    out = want.copy()
    out[mask] |= steep
    return out


def parse_importance_opts(rest):
    """"k=v,..." -> (planner opts, V option spec for scene_model.parse_v_opts). `context=F` sets both the V
    weight and the context floor (context=0 plans without context views, the I5 A/B)."""
    from scene_model import V_DEFAULTS
    o, v = dict(IMP_DEFAULTS), []
    for kv in (rest or "").split(","):
        if "=" not in kv:
            continue
        k, val = (x.strip() for x in kv.split("=", 1))
        if k == "context":
            o["context_budget"] = float(val)
            v.append("w_context=" + val)
        elif k in IMP_DEFAULTS:
            o[k] = type(IMP_DEFAULTS[k])(val)
        elif k in V_DEFAULTS:
            v.append(kv)
        else:
            raise SystemExit("view_planner: unknown importance option %r (planner: %s, context, or a V option: %s)" % (
                k, ", ".join(IMP_DEFAULTS), ", ".join(V_DEFAULTS)))
    return o, ",".join(v)


class ImportanceModel(Model):
    """Patches (SceneModel.patches) as the points, V cameras as candidates; visibility keeps whether each
    observation resolves the patch (footprint <= 2 x req_foot) instead of a distance scale."""

    def __init__(self, sm, hero, res, opts, log=print):
        self.sm, self.o, self.res, self.log, self.hero = sm, opts, res, log, hero
        t0 = time.time()
        self.rng = np.random.default_rng([int(sm.o["seed"]), 4099])
        self.caster, self.near, self.vote = sm.caster, sm.near, sm.vote
        pa = sm.patches
        if len(pa) == 0:
            raise SystemExit("view_planner: importance planner found no surface in view of V (no patches)")
        self.P, self.N, self.req = pa.P, pa.N, pa.req_foot
        self.want = pa.want_dir
        w = pa.weight
        self.ground_ring = ground_ring(self.P, self.N, sm.O, sm.d0, sm.ground_z, opts["ground_r"])
        self.want = add_steep_bins(self.want, self.ground_ring, opts["ground_steep"])
        w = np.where(self.ground_ring, w * opts["ground_w"], w)
        self.w = w / max(float(w.mean()), 1e-30)  # mean 1: keeps the lazy-greedy epsilon meaningful
        self.O, self.R, self.hero_hfov = sm.O, sm.d0, sm.hero_hfov
        self.detail = np.zeros(len(self.P))
        self.cands, self.rejected = [], {}
        self._off, self._idx, self._dir, self._good, self._good2 = [0], [], [], [], []
        self.t_setup = time.time() - t0

    # candidates -----------------------------------------------------------------
    def generate(self):
        """V candidates (reachable + line of sight is already enforced by sample_v; context is exempt), then visibility,
        then detail candidates for the patches no V candidate resolves, then visibility of those."""
        t0 = time.time()
        sm, o = self.sm, self.o
        comps = ["hero_nb", "idle", "orbit", "low", "fly"] + (["context"] if sm.o["w_context"] > 0 else [])
        for comp, mw, hf in sm.sample_v(int(o["cands"]), int(sm.o["seed"]) + 1, comps):
            self.cands.append((comp, mw, hf))
        if o["fly_budget"] > 0 and o["fly_cands"] > 0:
            for comp, mw, hf in sm.sample_v(int(o["fly_cands"]), int(sm.o["seed"]) + 2, ["fly"]):
                self.cands.append((comp, mw, hf))
        self.n_v = len(self.cands)
        self.visibility()
        good = np.zeros(len(self.P), bool)
        good[self.c_idx[self._cg > 0]] = True
        # patches only context cameras see (garden through a window, outside walls) get no detail cameras: ruling 4
        nc = np.zeros(len(self.P), bool)
        for j in range(self.n_v):
            if self.cands[j][0] != "context":
                nc[self._idx[j]] = True
        unmet = np.nonzero(~good & nc)[0]
        self.n_unmet = int(len(unmet))
        self.n_unmet_ctx = int((~good & ~nc).sum())
        if len(unmet) and o["detail"] > 0:
            pw = self.w[unmet] / self.w[unmet].sum()
            toward = np.asarray(sm.hpos if sm.hero is not None else self.O)
            for i in self.rng.choice(unmet, size=int(o["detail"]), p=pw):
                p, n = self.P[i], self.N[i]
                if np.dot(n, toward - p) < 0:
                    n = -n
                u = n + self.rng.normal(0, 0.6, 3)
                u /= np.linalg.norm(u)
                fov = math.radians(self.rng.uniform(45, 60))
                dist = self.req[i] * self.res / (2 * math.tan(fov / 2)) * self.rng.uniform(0.6, 1.0)
                dist = max(dist, 1.5 * sm.clear, 4 * self.near)
                loc = p + u * dist
                if not sm.in_R(loc) or not sm.los_ok(loc):  # same rule as V samples (I2, I4)
                    self.rejected["detail:R"] = self.rejected.get("detail:R", 0) + 1
                    continue
                self._add("detail", loc, p, fov, min(sm.clear, 0.3 * dist))
            self.visibility()
        self.t_generate = time.time() - t0
        self.log("[planner] importance candidates: %d V + %d detail (%d unmet patches), rejected %s (%.1fs)" % (
            self.n_v, len(self.cands) - self.n_v, self.n_unmet, self.rejected, self.t_generate))

    def res_need(self, c):
        """Share of the importance weight candidate c sees that it resolves only at twice the resolution
        (footprint between 2x and 4x the required one): how much a 2048 render of it would add over 1024."""
        a, b = self.off[c], self.off[c + 1]
        if b <= a:
            return 0.0
        w = self.w[self.c_idx[a:b]]
        gain = w[(self._cg[a:b] == 0) & (self._cg2[a:b] > 0)].sum()
        return float(gain / max(float(w.sum()), 1e-30))

    def visibility(self):
        """Observe every candidate not seen yet; flat arrays as Model.visibility, c_scale = resolves-the-patch flag."""
        t0 = time.time()
        bins = unit_sphere_bins(N_DIR_BINS)
        for _kind, mw, hfov in self.cands[len(self._off) - 1:]:
            idx, vd, ft = self.observe(mw, hfov)
            self._idx.append(idx)
            self._dir.append(np.argmax(vd @ bins.T, axis=1).astype(np.uint8))
            self._good.append((ft <= 2.0 * self.req[idx]).astype(np.uint8))
            self._good2.append((ft <= 4.0 * self.req[idx]).astype(np.uint8))  # would resolve at twice the resolution
            self._off.append(self._off[-1] + len(idx))
        self.off = np.asarray(self._off)
        z = lambda l, t: np.concatenate(l) if l else np.zeros(0, t)  # noqa: E731
        self.c_idx, self.c_dir, self._cg = z(self._idx, np.int64), z(self._dir, np.uint8), z(self._good, np.uint8)
        self.c_scale = self._cg
        self._cg2 = z(self._good2, np.uint8)
        self.domain = np.zeros(len(self.P), bool)
        self.domain[self.c_idx] = True
        self.bins = bins
        self.t_visibility = getattr(self, "t_visibility", 0.0) + time.time() - t0


class ImportanceState(State):
    """cnt = good observations (footprint <= 2 x req_foot); smask bit 0 = seen at any footprint."""

    def gain(self, m, idx, d, good):
        o = m.o
        under = (self.cnt[idx] < o["k"]) & (good > 0)
        wanted = (m.want[idx] >> d.astype(np.uint64)) & np.uint64(1)
        newd = (wanted > 0) & (((self.dmask[idx] >> d.astype(np.uint64)) & np.uint64(1)) == 0)
        first = (self.smask[idx] & 1) == 0
        return float(np.dot(m.w[idx], under + o["w_dir"] * newd + o["w_coarse"] * first))

    def add(self, idx, d, good):
        np.add.at(self.cnt, idx, good.astype(np.int32))
        np.bitwise_or.at(self.dmask, idx, np.left_shift(np.uint64(1), d.astype(np.uint64)))
        self.smask[idx] |= 1


def _pitch(mw):
    from scene_model import pitch_deg
    return pitch_deg(mw)


def importance_stats(m, st, views, n_views):
    k, w = m.o["k"], m.w
    kinds = [v[0] for v in views]
    pitches = [_pitch(v[1]) for v in views]
    nc = [v for v in views if v[0] != "context"]
    up = sum(1 for v in nc if m.caster.first_hit(np.array(v[1].to_translation()), (0, 0, 1))[0] is None)
    per = {}
    for c in dict.fromkeys(kinds):
        pc = [p for kd, p in zip(kinds, pitches) if kd == c]
        per[c] = {"n": len(pc), "pitch_mean": round(float(np.mean(pc)), 1), "lookup": sum(p > LOOKUP_PITCH for p in pc)}
    tot = len(views)
    return {
        "importance_covered": round(float(w[st.cnt >= k].sum() / w.sum()), 4),
        "importance_seen": round(float(w[(st.smask & 1) > 0].sum() / w.sum()), 4),
        "importance_unseen": round(float(w[(st.smask & 1) == 0].sum() / w.sum()), 4),
        "per_component": per,
        "lookup_frac": round(sum(p > LOOKUP_PITCH for p in pitches) / max(tot, 1), 4),
        "context_frac": round(kinds.count("context") / max(tot, 1), 4),
        "outside_frac": round(up / max(len(nc), 1), 4),
        "n_views": tot, "asked": n_views,
    }


def plan_importance(scene, depsgraph, hero, n_views, res, rest, out_dir, log, scene_model=None):
    from scene_model import SceneModel, parse_v_opts
    opts, vspec = parse_importance_opts(rest)
    t0 = time.time()
    sm = scene_model or SceneModel(scene, depsgraph, hero, res, parse_v_opts(vspec), log=log)
    m = ImportanceModel(sm, hero, res, opts, log)
    m.generate()
    st = ImportanceState(len(m.P))
    chosen, picked = set(), []
    if hero is not None:
        idx, vd, ft = m.observe(hero.matrix_world, m.hero_hfov)
        st.add(idx, np.argmax(vd @ m.bins.T, axis=1).astype(np.uint8), (ft <= 2.0 * m.req[idx]).astype(np.uint8))
        m.hero_vis = np.zeros(len(m.P), bool)
        m.hero_vis[idx] = True
    n_rest = n_views - (1 if hero is not None else 0)
    pitches = [_pitch(c[1]) for c in m.cands]
    kinds = [c[0] for c in m.cands]
    hero_up = 1 if hero is not None and _pitch(hero.matrix_world) > LOOKUP_PITCH else 0

    cap = None
    if opts["hero_cap"] < 1.0:
        allowed = int(math.floor(opts["hero_cap"] * n_views + 1e-9)) - (1 if hero is not None else 0)
        cap = {"members": {i for i, kd in enumerate(kinds) if kd in ANCHORED_KINDS}, "left": max(0, allowed)}

    def pick(pool, n):
        got = lazy_greedy(m, st, pool, max(0, min(n, n_rest - len(picked))), chosen, cap)
        picked.extend(got)
        return got

    def spread(pool, n):
        """Farthest-point picks: each is the pool camera farthest from every camera chosen so far (hero included),
        so they fill the places a viewer can stand that no other view is near. Cameras that see nothing are skipped."""
        pos = lambda c: np.array(m.cands[c][1].to_translation())  # noqa: E731
        pool = [c for c in pool if c not in chosen and m.off[c + 1] > m.off[c]]
        n = max(0, min(n, n_rest - len(picked), len(pool)))
        if n == 0:
            return
        pp = np.array([pos(c) for c in pool])
        have = [pos(c) for c, _g in picked] + ([np.array(hero.matrix_world.to_translation())] if hero is not None else [])
        d = np.full(len(pool), np.inf)
        for h in have:
            d = np.minimum(d, np.linalg.norm(pp - h, axis=1))
        for _ in range(n):
            j = int(np.argmax(d))
            c = pool[j]
            a, b = m.off[c], m.off[c + 1]
            obs = (m.c_idx[a:b], m.c_dir[a:b], m.c_scale[a:b])
            g = st.gain(m, *obs)
            st.add(*obs)
            chosen.add(c)
            picked.append((c, g))
            d = np.minimum(d, np.linalg.norm(pp - pp[j], axis=1))
            d[j] = -1.0

    n_ctx = int(math.ceil(opts["context_budget"] * n_views - 1e-9))
    pick([i for i, kd in enumerate(kinds) if kd == "context"], n_ctx)
    spread([i for i, kd in enumerate(kinds) if kd == "fly"], int(math.ceil(opts["fly_budget"] * n_views - 1e-9)))
    n_up = int(math.ceil(opts["lookup_floor"] * n_views - 1e-9)) - hero_up - sum(1 for c, _g in picked if pitches[c] > LOOKUP_PITCH)
    got_up = pick([i for i, p in enumerate(pitches) if p > LOOKUP_PITCH], n_up)
    if len(got_up) < n_up:
        log("[planner] WARNING look-up floor short: %d of %d (candidates with pitch > %g: %d)" % (
            len(got_up), n_up, LOOKUP_PITCH, sum(p > LOOKUP_PITCH for p in pitches)))
    pick([i for i, kd in enumerate(kinds) if kd == "detail"], int(round(opts["detail_budget"] * n_rest)))
    pick(range(len(m.cands)), n_rest - len(picked))
    views = [(m.cands[c][0], m.cands[c][1], m.cands[c][2], 0.0, 0.0) for c, _g in picked]
    allv = ([("hero", hero.matrix_world, m.hero_hfov)] if hero is not None else []) + views
    stats = importance_stats(m, st, allv, n_views)
    shortfall = len(views) < n_rest
    if shortfall:
        log("[planner] WARNING selected only %d views of %d asked (%d candidates, rejected %s)" % (
            len(views), n_views, len(m.cands), m.rejected))
    meta = {
        "planner": "importance", "opts": opts,
        "shortfall": {"selected": len(views), "asked": n_views, "candidates": len(m.cands),
                      "rejected_total": sum(m.rejected.values()), "warn": shortfall, "inside_vote": m.vote},
        "hero_target": [float(x) for x in m.O], "hero_dist": float(m.R),
        "candidates": {k: kinds.count(k) for k in dict.fromkeys(kinds)},
        "selected": {k: sum(1 for v in views if v[0] == k) for k in dict.fromkeys(v[0] for v in views)},
        "unmet_patches": m.n_unmet, "unmet_context_only": m.n_unmet_ctx, "patches": len(m.P),
        "ground_ring": {"patches": int(m.ground_ring.sum()),
                        "covered": round(float((st.cnt[m.ground_ring] >= m.o["k"]).mean()), 4) if m.ground_ring.any() else None},
        "gains": [round(g, 2) for _c, g in picked], "rays": m.caster.n,
        "res_need": [round(m.res_need(c), 4) for c, _g in picked],
        "hero_anchored_frac": round((sum(1 for v in allv if v[0] == "hero" or v[0] in ANCHORED_KINDS)) / max(len(allv), 1), 4),
        "timing_s": {"setup": round(m.t_setup, 2), "candidates": round(m.t_generate, 2),
                     "visibility": round(m.t_visibility, 2), "total": round(time.time() - t0, 2)},
        **stats,
    }
    log("[planner] importance: selected %s; covered %.3f lookup %.3f context %.3f outside %.3f (%.1fs)" % (
        meta["selected"], stats["importance_covered"], stats["lookup_frac"], stats["context_frac"],
        stats["outside_frac"], meta["timing_s"]["total"]))
    if out_dir:
        coverage_map(m, st, os.path.join(out_dir, "coverage_map.png"), [list(v[1].to_translation()) for v in views])
        with open(os.path.join(out_dir, "coverage.json"), "w") as f:
            json.dump(meta, f, indent=1)
    return views, meta


# ---------------------------------------------------------------- error-driven extra views (splat-upgrade)

ORBIT_AZ = 24
ORBIT_ELEV_DEG = (-15.0, 0.0, 15.0)
ORBIT_DIST = (1.0, 0.7)
ERROR_SHARE_CHEAP = 0.7  # cheap score = 0.7 surface defects + 0.3 floaters (each scaled to its max over the pool)
MAX_REACH_R = 4.0         # splats reaching farther than this many hero distances are background for the cheap score
FLOOR_PROBES = 6         # finished views probed too: the rasteriser-vs-Cycles error where the splat is known good


def viewer_candidates(m):
    """The poses people look from in the viewer (kind "orbit"): rings around the hero target at the hero camera's
    distance and at 0.7 of it, at its elevation and +-15 deg, every 15 deg of azimuth, aimed at the target with the
    hero FOV. Only the error-driven pass adds them, so a plain plan's candidates (and pose hash) never change."""
    O = np.asarray(m.O, float)
    if m.hero is not None:
        rel = np.array(m.hero.matrix_world.to_translation()) - O
    else:
        rel = np.array([0.0, -2.0, 1.2]) * m.R
    dist = max(float(np.linalg.norm(rel)), 1e-6)
    el0 = math.asin(float(np.clip(rel[2] / dist, -1.0, 1.0)))
    az0 = math.atan2(rel[1], rel[0])
    n0 = len(m.cands)
    for k in ORBIT_DIST:
        for de in ORBIT_ELEV_DEG:
            el = min(max(el0 + math.radians(de), math.radians(-10.0)), math.radians(80.0))
            for i in range(ORBIT_AZ):
                az = az0 + 2 * math.pi * i / ORBIT_AZ
                d = np.array([math.cos(el) * math.cos(az), math.cos(el) * math.sin(az), math.sin(el)])
                m._add("orbit", O + d * dist * k, O, m.hero_hfov, 0.02 * m.R)
    m.log("[planner] viewer orbit candidates: %d of %d" % (len(m.cands) - n0, ORBIT_AZ * len(ORBIT_DIST) * len(ORBIT_ELEV_DEG)))


def _pose(m, mw, idx=None):
    C = np.array(mw.to_translation())
    F = np.array((mw.to_3x3() @ Vector((0, 0, -1))).normalized())
    if idx is not None and len(idx):
        D = float(np.median(np.linalg.norm(m.P[idx] - C, axis=1)))
    else:
        D = float(np.linalg.norm(np.asarray(m.O) - C)) or m.R
    return C, F, D


def load_error_splats(path, log=print):
    """(splats, None) or (None, reason): a model.ply the reader rejects (or no memory for it) never fails the views
    stage; plan() then gives the error share to the coverage planner and records the reason."""
    import splat_error as se
    t0 = time.time()
    try:
        spl = se.read_splats(path)
    except Exception as exc:  # noqa: BLE001 - any reader failure means "no error pass", never a failed stage
        reason = ("%s: %s" % (type(exc).__name__, exc)).replace(str(path), os.path.basename(path))
        log("[error] WARNING cannot read %s (%s); the coverage planner takes the error share" % (os.path.basename(path), reason))
        return None, reason[:300]
    log("[error] %s: %d splats (%d in the file) read in %.1fs" % (os.path.basename(path), spl["n"], spl["n_file"],
                                                                 time.time() - t0))
    return spl, None


def _cached_picks(m, pool, error):
    """The picks an earlier run of this same pass saved (error["cache"], matched on error["cache_key"]): a views stage
    resumed after a kill takes them instead of probing again, as long as every one is still a free candidate."""
    path, key = error.get("cache"), error.get("cache_key")
    if not path or not key or not os.path.isfile(path):
        return None
    try:
        with open(path) as f:
            saved = json.load(f)
    except (OSError, ValueError):
        return None
    if saved.get("key") != key:
        return None
    by_pose = {_pose_key(mw): c for c, (_k, mw, _h) in enumerate(m.cands)}
    picks = [by_pose.get(tuple(p)) for p in saved.get("picks", [])]
    free = set(int(c) for c in pool)
    if any(c is None or c not in free for c in picks):
        return None
    return [(c, float(s)) for c, s in zip(picks, saved.get("scores", [0.0] * len(picks)))], saved.get("meta") or {}


def _save_picks(m, picked, meta, error):
    path, key = error.get("cache"), error.get("cache_key")
    if not path or not key:
        return
    tmp = path + ".partial"
    with open(tmp, "w") as f:
        json.dump({"key": key, "picks": [list(_pose_key(m.cands[c][1])) for c, _s in picked],
                   "scores": [s for _c, s in picked], "meta": meta}, f)
    os.replace(tmp, path)


def choose_error_views(m, st, chosen, n, error, base, log=print):
    """Pick n of the planner's candidates where the finished splat is weakest. base: [(C, F, D, mw, hfov)] of the
    finished set's views (already observed into st). error: {"splats": splat_error.read_splats(model.ply),
    "probe": None | object with render(mw, hfov, size) -> (premultiplied rgb, alpha) and close(), "probes": max count,
    "probe_res", "probe_minutes": wall budget for the whole pass, cheap score included; "cache" / "cache_key": where
    the picks are saved so a resumed views stage reuses them (_cached_picks)}.
    1. cheap score per candidate (CPU, no render): surface defects (holes, blur) at the points it sees, each point
       weighted by the planner's focus and by how large it looks from the viewer (R / distance)^2, counted more where
       the candidate sees it from a direction no finished view had; plus the floaters it sees in front of its subject;
    2. probes, when a renderer is given and within the budget: finished views first (the floor), then candidates in
       order of cheap score with diversity (every third an orbit pose): Cycles at probe_res against the CPU
       rasteriser of the splat, per-view error; error_field spreads the measured errors to the unprobed candidates;
    3. pick_diverse by estimated error (cheap score when nothing was probed), the finished views counting as taken.
    Returns ([(candidate, score)], meta)."""
    import splat_error as se
    t0 = time.time()
    spl = error["splats"]
    nc = len(m.cands)
    pool = np.array([c for c in range(nc) if c not in chosen], np.int64)
    meta = {"asked": int(n), "frac": error.get("frac"), "splats": int(spl["n"])}
    if n <= 0 or not len(pool):
        return [], {**meta, "picked": 0}
    cached = _cached_picks(m, pool, error)
    if cached is not None:
        picks, cmeta = cached
        if error.get("probe") is not None:
            error["probe"].close()
        log("[error] resumed: %d picks saved by the interrupted run of this pass (no new probes)" % len(picks))
        return picks, {**cmeta, "resumed": True}
    C, F, D = np.zeros((nc, 3)), np.zeros((nc, 3)), np.zeros(nc)
    for c, (_k, mw, _h) in enumerate(m.cands):
        C[c], F[c], D[c] = _pose(m, mw, m.c_idx[m.off[c]:m.off[c + 1]])
    eye = np.array(m.hero.matrix_world.to_translation()) if m.hero is not None else np.asarray(m.O) + np.array([0, -2.0, 1.2]) * m.R
    px_at = 2 * math.tan(m.hero_hfov / 2) / m.res

    def need_at(pts):
        return np.linalg.norm(np.asarray(pts, float) - eye, axis=1) * px_at

    dom = np.nonzero(m.domain)[0]  # points no candidate sees never score
    hole, blur = np.zeros(len(m.P)), np.zeros(len(m.P))
    hole[dom], blur[dom] = se.surface_defects(spl, m.P[dom], need_at(m.P[dom]), max_reach=MAX_REACH_R * m.R)
    defect = np.maximum(hole, blur)
    # The samples are area-weighted, so a huge floor holds most of them; what a viewer sees of a surface falls with
    # its distance squared, so each point counts (R / distance to the viewer)^2 (at most 1) on top of the focus weight.
    wv = m.w * np.minimum(1.0, (m.R / np.maximum(np.linalg.norm(m.P - eye, axis=1), 1e-9)) ** 2)
    bvh = m.caster.bvh

    def surface_dist(pts):
        out = np.full(len(pts), np.inf)
        for i, p in enumerate(pts.tolist()):
            hit = bvh.find_nearest(p)
            if hit[0] is not None:
                out[i] = hit[3]
        return out

    fl = se.floaters(spl, surface_dist, need_at)
    s_def, s_fl = np.zeros(nc), np.zeros(nc)
    for c in pool:
        a, b = m.off[c], m.off[c + 1]
        idx, d = m.c_idx[a:b], m.c_dir[a:b]
        newd = ((st.dmask[idx] >> d.astype(np.uint64)) & np.uint64(1)) == 0
        s_def[c] = float(np.dot(wv[idx], defect[idx] * (0.4 + 0.6 * newd)))
        s_fl[c] = se.floater_load(fl, se.camera(np.array(m.cands[c][1]), m.cands[c][2], 256), D[c])
    norm = lambda x: x / max(float(x[pool].max()), 1e-12)  # noqa: E731
    cheap = ERROR_SHARE_CHEAP * norm(s_def) + (1 - ERROR_SHARE_CHEAP) * norm(s_fl)
    meta["signals"] = {"hole_points": int((hole[dom] > 0.5).sum()), "blur_points": int((blur[dom] > 0.5).sum()),
                       "domain_points": int(len(dom)), "floaters": int(round(fl["n"] * fl["scale"])),
                       "seconds": round(time.time() - t0, 1)}
    taken = [(c_, f_, d_) for c_, f_, d_, _mw, _h in base]
    score, probed, errs = cheap, [], []
    prober = error.get("probe")
    max_probes = int(error.get("probes") or 0)
    if prober is not None and max_probes > 0:
        res = int(error.get("probe_res") or 192)
        budget = float(error.get("probe_minutes") or 6.0) * 60
        orbit = pool[[m.cands[c][0] == "orbit" for c in pool]]
        main = se.pick_diverse(cheap, C, F, D, max_probes, pool, taken)
        side = se.pick_diverse(cheap, C, F, D, max_probes // 3, orbit, taken) if len(orbit) else []
        order = []
        for i, c in enumerate(main):  # every third probe from the orbit list (people look from there)
            if i % 3 == 2 and side:
                o = side.pop(0)
                if o not in order:
                    order.append(o)
            if c not in order:
                order.append(c)
        order = order[:max_probes]
        nb = len(base)  # the finished views without the hero (render_views passes them so)
        floor_ix = [int(i * nb / FLOOR_PROBES) for i in range(min(FLOOR_PROBES, nb))]
        t_render = t_raster = 0.0
        floor, stopped, t_p, truncated = [], None, time.time(), 0
        jobs = [("floor", j) for j in floor_ix] + [("cand", c) for c in order]
        try:
            for i, (what, j) in enumerate(jobs):
                # the budget covers the whole pass: the cheap score already spent part of it
                per = (time.time() - t_p) / i if i else 0.0
                if time.time() - t0 + per > budget:
                    stopped = "budget"
                    break
                mw, hfov = (base[j][3], base[j][4]) if what == "floor" else (m.cands[j][1], m.cands[j][2])
                t1 = time.time()
                ref_rgb, ref_a = prober.render(mw, hfov, res)
                t2 = time.time()
                est_rgb, est_a, r_info = se.rasterize(spl, se.camera(np.array(mw), hfov, res))
                t_render += t2 - t1
                t_raster += time.time() - t2
                if r_info["truncated"]:  # hit the fragment budget: an incomplete render would read as a big error
                    truncated += 1
                    continue
                e = se.view_error(est_rgb, est_a, ref_rgb, ref_a)["err"]
                if what == "floor":
                    floor.append(e)
                else:
                    probed.append(j)
                    errs.append(e)
                if i % 8 == 0:
                    log("[error] probe %d/%d %s err %.4f (%.0fs of %.0fs)" % (i + 1, len(jobs), what, e,
                                                                         time.time() - t_p, budget))
        except Exception as exc:  # a broken probe never fails the upgrade: the cheap score decides instead
            log("[error] WARNING probing failed (%s: %s); picking by the cheap score" % (type(exc).__name__, exc))
            stopped, probed, errs = "error: %s" % exc, [], []
        finally:
            prober.close()
        if len(probed) >= 4:
            score = se.error_field(probed, errs, cheap, C, F, D)
        e_ = np.asarray(errs) if errs else np.zeros(1)
        meta["probes"] = {"candidates": len(probed), "floor_views": len(floor), "res": res,
                          "samples": error.get("probe_samples"), "budget_s": round(budget),
                          "render_s": round(t_render, 1), "raster_s": round(t_raster, 1), "stopped": stopped,
                          "truncated": truncated,
                          "floor_err": round(float(np.median(floor)), 4) if floor else None,
                          "cand_err": {"median": round(float(np.median(e_)), 4), "p90": round(float(np.quantile(e_, 0.9)), 4),
                                       "max": round(float(e_.max()), 4)} if errs else None}
    elif max_probes > 0:
        meta["probes"] = {"candidates": 0, "skipped": "no renderer (dry run)", "would_probe": max_probes}
    picked = se.pick_diverse(score, C, F, D, n, pool, taken)
    pset = set(probed)
    meta.update({"picked": len(picked), "picked_probed": sum(1 for c in picked if c in pset),
                 "by": "probed error" if len(probed) >= 4 else "cheap score",
                 "kinds": {k: sum(1 for c in picked if m.cands[c][0] == k) for k in dict.fromkeys(m.cands[c][0] for c in picked)},
                 "seconds": round(time.time() - t0, 1)})
    log("[error] picked %d views by %s %s; signals %s; %.0fs" % (len(picked), meta["by"], meta["kinds"],
                                                                  meta["signals"], meta["seconds"]))
    out = [(int(c), float(score[c])) for c in picked]
    _save_picks(m, out, meta, error)
    return out, meta


# ---------------------------------------------------------------- entry points

def hero_camera(scene):
    cam = scene.camera
    if cam is None or cam.type != "CAMERA" or cam.data.type != "PERSP":
        return None
    return cam


def build(scene, depsgraph, hero, res, opts, log=print, viewer=False, anchors=None, counts=None):
    m = Model(scene, depsgraph, hero, res, opts, log)
    if anchors:
        m.set_regions(anchors, counts)
    m.generate()
    if viewer:
        viewer_candidates(m)
    m.setup_ring()
    m.visibility()
    if hero is not None:
        idx, _d, _s = m.observe_binned(hero.matrix_world, m.hero_hfov)
        m.hero_vis = np.zeros(len(m.P), bool)
        m.hero_vis[idx] = True
    for reg in m.regions:  # a focus region counts only where some candidate can see (the coverage domain)
        w = reg["w"] * m.domain
        reg["w"] = w if w.max() > 0 else reg["w"]
    return m


def _pose_key(mw):
    """Candidate identity for matching a finished set's views back to this planner's candidates (both seeded)."""
    t = mw.to_translation()
    f = mw.to_3x3() @ Vector((0, 0, -1))
    return tuple(round(float(x), 4) for x in (*t, *f))


def plan_anchor_views(m, st, anchors, n_rest, chosen, log=print):
    """Cameras for the operator's anchors, planned like the main ones. The budget (anchor_views.budget) is shared evenly;
    each anchor first gets its own pose verbatim (kind "anchor": rendered and held out, so it is not observed into `st`),
    then its share of the coverage greedy (lazy_greedy over the anchor's "focus" candidates, generate_focus) run as a
    focused pass: points are weighted by the anchor's region (Model.set_regions) and every region point wants
    focus_k * k observations from distinct directions and scales, so the cameras spread over the region's viewing
    hemisphere with the planner's usual spacing, reach and visibility rules. The picks (kind "anchor_nb") count as
    observed in `st` and join `chosen`, so later shares plan around them. Returns ([(kind, Matrix, hfov, 0, 0)], meta);
    meta["order"] has the anchor id of every view."""
    import anchor_views
    items = anchors["items"]
    counts = anchor_views.budget(n_rest, len(items), float(anchors.get("frac", 0.65)), int(anchors.get("per_max", 100)))
    k_mult = float(m.o["focus_k"])
    base_w = m.w
    views, order, per = [], [], []
    try:
        for ri, (reg, n) in enumerate(zip(m.regions, counts)):
            row = {"id": reg["id"], "asked": int(n), "n": 0, "candidates": reg.get("candidates", 0), "region": reg["summary"]}
            per.append(row)
            if n <= 0:
                continue
            h = reg["hfov"]
            views.append(("anchor", Matrix(anchor_views.look_at(reg["pos"], reg["tgt"])), h, 0.0, 0.0))
            order.append(reg["id"])
            m.w = reg["w"] * 10.0 + 0.02 * base_w
            m.kp = np.where(reg["w"] > 0.1 * reg["w"].max(), k_mult * m.o["k"], float(m.o["k"]))
            pool = [c for c, r in m.focus_of.items() if r == ri]  # the region's own candidates: its hemisphere, reach and bounds
            picked = lazy_greedy(m, st, pool, n - 1, chosen)
            for c, _g in picked:
                views.append(("anchor_nb", m.cands[c][1], m.cands[c][2], 0.0, 0.0))
                order.append(reg["id"])
            row["n"] = 1 + len(picked)
    finally:
        m.w, m.kp = base_w, None
    chosen.update(m.focus_of)  # the later shares plan from the plain candidates only
    log("[planner] anchors: %d views for %d marked views %s" % (len(views), len(items), [(p["id"], p["n"], p["asked"]) for p in per]))
    for p in per:
        r = p["region"]
        log("[planner]   anchor %s region: %d pts, centre %s, radius %.2f, %s (coherence %.2f), cameras over %d deg around %s, %d focus candidates" % (
            p["id"], r["n"], [round(x, 2) for x in r["center"]], r["radius"], "flat" if r["flat"] else "subject", r["coherence"],
            r["half_deg"], [round(x, 2) for x in r["axis"]], p["candidates"]))
    return views, {"frac": anchors.get("frac"), "n": len(views), "items": per, "order": order}


def _waterfill(have, n, cap):
    """Give n views one at a time to the sector with the fewest near-subject views so far (have + given), never more
    than a sector's cap (its unpicked ring candidates); ties go to the lower sector."""
    alloc = {s: 0 for s in cap}
    for _ in range(n):
        open_ = [s for s in cap if alloc[s] < cap[s]]
        if not open_:
            break
        s = min(open_, key=lambda s_: (have[s_] + alloc[s_], s_))
        alloc[s] += 1
    return alloc


def plan_ring(m, st, chosen, n_ring, existing, hero, planned, room, log=print):
    """The turnaround ring's share (Model.setup_ring applied): count the near-subject views per azimuth sector among the
    hero, a finished set's trained views (existing) and the views planned so far, water-fill n_ring (at most room) over
    the reachable sectors so the thinnest sides fill first, and pick each sector's allocation with the coverage greedy
    over its ring candidates. Held-out anchor poses are not counted (they train nothing)."""
    nsec = int(m.o["ring_sectors"])
    alive = m.ring["alive_sectors"]
    have = [0] * nsec

    def count(mw, hfov):
        s = m.ring_sector_of(mw, hfov)
        if s >= 0:
            have[s] += 1
    if hero is not None:
        count(hero.matrix_world, m.hero_hfov)
    for k_, mw, hfov in (existing or []):
        if k_ != "anchor":
            count(mw, hfov)
    for _k, mw, hfov in planned:
        count(mw, hfov)
    have0 = list(have)
    n_ring = min(n_ring, room)
    pools = {s: [] for s in alive}
    for c, s in m.ring_sector.items():
        if s in pools and c not in chosen:
            pools[s].append(c)
    alloc = _waterfill(have, n_ring, {s: len(p) for s, p in pools.items()})
    picked, got = [], [0] * nsec
    for s in alive:
        p = lazy_greedy(m, st, pools[s], alloc[s], chosen)
        got[s] = len(p)
        picked += p
    for c, _g in picked:
        count(m.cands[c][1], m.cands[c][2])
    log("[planner] ring: %d views over sectors %s; near-subject views per sector before %s after %s" % (
        len(picked), got, have0, have))
    return picked, {"asked": n_ring, "picked": len(picked), "per_sector": got, "near_before": have0,
                    "near_after": have}


def plan(scene, depsgraph, hero, n_views, res, spec, out_dir=None, log=print, scene_model=None, existing=None,
         error=None, anchors=None):
    """render_views.py hook. Returns (views, meta); views excludes the hero (render_views adds it as view 0).
    `scene_model`: an already built scene_model.SceneModel for the importance planner (no second build).
    `existing` (coverage only): [(kind, Matrix, hfov)] of a finished set's non-hero views; the plan then returns only
    the views to add so that the set grows to n_views, chosen given those (they count as already observed), with the
    same hero / detail / free shares a fresh plan of n_views would have. The existing views are never moved.
    `error` (with existing only): round(error["frac"] * views to add) of them are picked where the finished splat is
    weakest (choose_error_views; viewer orbit poses join the candidates), the coverage planner fills the rest given
    them; those views come first in the returned list and meta["error"]["n"] says how many.
    `anchors` (with existing only): {"items": [anchor_views anchors], "frac", "per_max"}: the operator's marked weak views.
    Each defines a focus region (Model.set_regions: the surface its camera sees) and gets round(frac * views to add) / n
    cameras, first, before the error-driven and coverage shares: its own pose (held out), then a focused run of this same
    coverage greedy over the region (plan_anchor_views). They head the returned list (kinds "anchor" / "anchor_nb")
    and meta["anchors"] says how many, which anchor each belongs to and how its region was estimated."""
    if spec.startswith("file:"):
        with open(spec[5:]) as f:
            src = json.load(f)
        views = [(v["kind"], Matrix(v["matrix_world"]), math.radians(v["hfov_deg"]), v["shift"][0], v["shift"][1])
                 for v in src["views"]]
        if hero is not None and views and views[0][0] == "hero":
            views = views[1:]  # render_views re-adds the live hero camera as view 0
        return views, {"planner": "file", "source": spec[5:], "n": len(views)}
    name, _, rest = spec.partition(",")
    if name == "importance":
        mix = parse_importance_opts(rest)[0]["mix_coverage"]
        n_cov = int(round(min(max(mix, 0.0), 0.9) * n_views))
        views, meta = plan_importance(scene, depsgraph, hero, n_views - n_cov, res, rest, out_dir, log, scene_model)
        if n_cov > 0:
            # the coverage planner returns n - 1 views when there is a hero (the hero slot is already ours)
            cov, cmeta = plan(scene, depsgraph, hero, n_cov + (1 if hero is not None else 0), res, "coverage,hero=0,ring=0", None, log)
            views = views + cov
            meta["gains"] = meta.get("gains", []) + cmeta.get("gains", [])
            meta["res_need"] = meta.get("res_need", []) + [0.0] * len(cov)
            meta["mix"] = {"coverage_views": len(cov), "coverage_selected": cmeta.get("selected")}
            log("[planner] fused: %d importance + %d coverage views %s" % (len(views) - len(cov), len(cov), cmeta.get("selected")))
        return views, meta
    if name != "coverage":
        raise SystemExit("view_planner: unknown planner %r (coverage | importance | file:<views.json>)" % name)
    if existing is not None and spec.startswith("file:"):
        raise SystemExit("view_planner: existing views need the coverage planner")
    if error is not None and existing is None:
        raise SystemExit("view_planner: the error-driven pass needs the finished set's views (existing)")
    opts = parse_opts(rest)
    t0 = time.time()
    a_items, a_counts = None, None
    if anchors and anchors.get("items"):
        import anchor_views
        a_items = anchors["items"]
        n_rest0 = max(0, n_views - (1 if hero is not None else 0) - (len(existing) if existing is not None else 0))
        a_counts = anchor_views.budget(n_rest0, len(a_items), float(anchors.get("frac", 0.65)), int(anchors.get("per_max", 100)))
    m = build(scene, depsgraph, hero, res, opts, log, viewer=error is not None, anchors=a_items, counts=a_counts)
    st = State(len(m.P))
    chosen = set()
    if hero is not None:
        st.add(*m.observe_binned(hero.matrix_world, m.hero_hfov))
    ring_on = bool(m.ring and m.ring.get("applied"))
    n_rest = n_views - (1 if hero is not None else 0)
    n_hero = int(round(opts["hero"] * n_rest)) if hero is not None else 0
    n_detail = int(round(opts["detail_budget"] * n_rest))
    n_ring = int(round(opts["ring"] * n_rest)) if ring_on else 0
    n_base, matched = 0, 0
    if existing is not None:
        # The finished set's own phase budgets came from its size; only the difference is planned now.
        n_base = len(existing)
        by_pose = {_pose_key(c[1]): i for i, c in enumerate(m.cands)}
        base_poses = []
        for _kind, mw, hfov in existing:
            obs = m.observe_binned(mw, hfov)
            st.add(*obs)
            base_poses.append((*_pose(m, mw, obs[0]), mw, hfov))
            c = by_pose.get(_pose_key(mw))
            if c is not None:
                chosen.add(c)
                matched += 1
        n_hero = max(0, n_hero - (int(round(opts["hero"] * n_base)) if hero is not None else 0))
        n_detail = max(0, n_detail - int(round(opts["detail_budget"] * n_base)))
        n_rest = max(0, n_rest - n_base)
        n_hero = min(n_hero, n_rest)
        n_detail = min(n_detail, n_rest - n_hero)
        # its share of the views added now, whether or not the finished set was planned with the ring (it never
        # makes up for the base set's missing ring views beyond that share)
        n_ring = min(int(round(opts["ring"] * n_rest)), n_rest - n_hero - n_detail) if ring_on else 0
    anc_views, anc_meta = [], None
    if anchors and anchors.get("items"):
        if existing is None:
            raise SystemExit("view_planner: anchors need the finished set's views (existing)")
        anc_views, anc_meta = plan_anchor_views(m, st, anchors, n_rest, chosen, log)
        keep = 1.0 - len(anc_views) / max(n_rest, 1)  # the other shares shrink in proportion
        n_rest -= len(anc_views)
        n_hero, n_detail, n_ring = int(round(n_hero * keep)), int(round(n_detail * keep)), int(round(n_ring * keep))
    err_picked, err_meta = [], None
    if error is not None:
        n_err = int(round(min(max(float(error.get("frac") or 0.0), 0.0), 1.0) * n_rest))
        try:
            if error.get("splats") is None:
                raise RuntimeError(error.get("failed") or "no splats")
            err_picked, err_meta = choose_error_views(m, st, chosen, n_err, error, base_poses, log)
        except Exception as exc:  # noqa: BLE001 - the error pass is an extra: coverage takes its share, never a failed stage
            reason = error.get("failed") or ("%s: %s" % (type(exc).__name__, exc))[:300]
            log("[error] WARNING the error-driven pass failed (%s); the coverage planner picks all %d views" % (reason, n_rest))
            if error.get("probe") is not None:
                try:
                    error["probe"].close()
                except Exception:  # noqa: BLE001
                    pass
            err_picked, err_meta = [], {"asked": n_err, "frac": error.get("frac"), "picked": 0, "failed": reason}
        for c, _s in err_picked:
            a_, b_ = m.off[c], m.off[c + 1]
            st.add(m.c_idx[a_:b_], m.c_dir[a_:b_], m.c_scale[a_:b_])
            chosen.add(c)
        keep = 1.0 - len(err_picked) / max(n_rest, 1)  # the coverage phases shrink in proportion
        n_rest -= len(err_picked)
        n_hero, n_detail, n_ring = int(round(n_hero * keep)), int(round(n_detail * keep)), int(round(n_ring * keep))
        err_meta["n"] = len(err_picked)
    hero_pool = [i for i, c in enumerate(m.cands) if c[0] == "hero_nb"]
    picked = lazy_greedy(m, st, hero_pool, n_hero, chosen)
    ring_meta = None
    if ring_on:
        picked_ring, ring_meta = plan_ring(m, st, chosen, n_ring, existing, hero,
                                           [v[:3] for v in anc_views if v[0] != "anchor"]  # held-out poses train nothing
                                           + [m.cands[c] for c, _g in err_picked + picked],
                                           max(0, n_rest - len(picked) - n_detail), log)
        picked += picked_ring
    picked += lazy_greedy(m, st, [i for i, c in enumerate(m.cands) if c[0] == "detail"], n_detail, chosen)
    # ring candidates are the ring's share only (exactly its configured share of the views); none exist without the ring
    rest_pool = [i for i in range(len(m.cands)) if i not in m.ring_sector] if ring_on else range(len(m.cands))
    picked += lazy_greedy(m, st, rest_pool, n_rest - len(picked), chosen)
    views = anc_views + [(m.cands[c][0], m.cands[c][1], m.cands[c][2], 0.0, 0.0) for c, _g in err_picked + picked]
    stats = coverage_stats(m, st)
    if ring_meta is not None:  # near-subject views per sector over the whole set, after every phase
        fin = [0] * int(opts["ring_sectors"])
        for mw, hfov in ([(hero.matrix_world, m.hero_hfov)] + [(e[1], e[2]) for e in (existing or []) if e[0] != "anchor"]
                         + [(v[1], v[2]) for v in views if v[0] != "anchor"]):
            s_ = m.ring_sector_of(mw, hfov)
            if s_ >= 0:
                fin[s_] += 1
        ring_meta["near_final"] = fin
        log("[planner] ring: near-subject views per sector in the final set %s" % fin)
    n_cand = len(m.cands)
    n_rej = sum(m.rejected.values())
    shortfall = n_base + len(views) < n_views - 1
    if shortfall:
        log("[planner] WARNING selected only %d views of %d asked: %d candidates survived, %d rejected %s" % (
            len(views), n_views, n_cand, n_rej, m.rejected))
    meta = {
        "shortfall": {"selected": len(views), "asked": n_views, "candidates": n_cand, "rejected_total": n_rej,
                      "warn": shortfall, "inside_vote": m.vote},
        "planner": "coverage", "opts": opts, "hero_target": [float(x) for x in m.O], "hero_dist": float(m.R),
        "candidates": {k: sum(1 for c in m.cands if c[0] == k)
                       for k in KINDS + (("focus",) if m.regions else ()) + (("orbit",) if error is not None else ())
                       + (("ring",) if ring_on else ())},
        "rejected": m.rejected, "clusters": m.n_clusters,
        "selected": {k: sum(1 for v in views if v[0] == k)
                     for k in KINDS + (("orbit",) if error is not None else ()) + (ANCHOR_KINDS if anc_meta else ())
                     + (("ring",) if ring_on else ())},
        "gains": [round(g, 2) for _c, g in picked],
        "rays": m.caster.n, "coverage": stats,
        **({"extended": {"base_views": n_base, "matched_candidates": matched, "added": len(views)}}
           if existing is not None else {}),
        **({"error": err_meta} if err_meta is not None else {}),
        **({"anchors": anc_meta} if anc_meta is not None else {}),
        "ring": m.ring if ring_meta is None else {**m.ring, **ring_meta},
        "timing_s": {"setup": round(m.t_setup, 2), "candidates": round(m.t_generate, 2),
                     "visibility": round(m.t_visibility, 2), "total": round(time.time() - t0, 2)},
    }
    log("[planner] selected %s in %.1fs; coverage>=K all=%.3f hero=%.3f thin=%.3f periphery=%.3f" % (
        meta["selected"], meta["timing_s"]["total"], stats["all"]["seen_ge_k"],
        stats.get("hero_visible", {}).get("seen_ge_k", -1), stats.get("thin_detail", {}).get("seen_ge_k", -1),
        stats.get("periphery", {}).get("seen_ge_k", -1)))
    if out_dir:
        coverage_map(m, st, os.path.join(out_dir, "coverage_map.png"),
                     [list(mw.to_translation()) for _k, mw, _h in (existing or [])]
                     + [list(v[1].to_translation()) for v in views])
        with open(os.path.join(out_dir, "coverage.json"), "w") as f:
            json.dump(meta, f, indent=1)
    return views, meta


def score_sets(scene, depsgraph, paths, out_dir, opts, log=print):
    """Coverage of existing views.json sets, all on one shared point set + candidate domain."""
    hero = hero_camera(scene)
    res = json.load(open(paths[0])).get("res", 1024)
    m = build(scene, depsgraph, hero, res, opts, log)
    os.makedirs(out_dir, exist_ok=True)
    report = {}
    sets = []
    for p in paths:
        src = json.load(open(p))
        st = State(len(m.P))
        locs = []
        for v in src["views"]:
            mw = Matrix(v["matrix_world"])
            st.add(*m.observe_binned(mw, math.radians(v["hfov_deg"])))
            locs.append(list(mw.to_translation()))
        sets.append((p, src, st, locs))
    # one shared denominator: points any candidate OR any scored set's view can see (candidates alone favour the planner)
    m.domain = m.domain.copy()
    for _p, _src, st, _locs in sets:
        m.domain |= st.cnt > 0
    log("[planner] domain = union of candidates and scored sets: %d/%d points" % (m.domain.sum(), len(m.P)))
    for p, src, st, locs in sets:
        tag = os.path.basename(os.path.dirname(os.path.abspath(p)))
        stats = coverage_stats(m, st)
        stats["n_views"] = len(src["views"])
        stats["domain"] = "union(candidates, all scored sets)"
        report[tag] = stats
        coverage_map(m, st, os.path.join(out_dir, "coverage_map_%s.png" % tag), locs)
        log("[planner] %s: %s" % (tag, json.dumps({s_: stats[s_]["seen_ge_k"] for s_ in stats if isinstance(stats[s_], dict)})))
    with open(os.path.join(out_dir, "coverage_compare.json"), "w") as f:
        json.dump(report, f, indent=1)
    return report


def _main():
    import argparse
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--score", nargs="+", required=True, help="views.json files to score")
    ap.add_argument("--out", required=True)
    ap.add_argument("--opts", default="")
    a = ap.parse_args(argv)
    score_sets(bpy.context.scene, bpy.context.evaluated_depsgraph_get(), a.score, a.out, parse_opts(a.opts))


if __name__ == "__main__":
    _main()
