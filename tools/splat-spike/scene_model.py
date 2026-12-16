# User intent: model the scene the way a viewer will see it (hero-centred viewer distribution V, free space reachable
# by a visitor, importance of surface patches under V) so splat capture cameras are planned for what viewers see.
"""Oracle scene model + viewer distribution V for splat capture (scene-loading-012, WP-A).

Runs inside Blender (headless). Reuses view_planner.py (scene_mesh, Caster, is_free, look_at, frame_ok, ...).
Design: docs/design/2026-11-24-splat-active-capture.md; contract: docs/superpowers/plans/2026-11-24-splat-active-capture-phase1.md.

    model = SceneModel(scene, depsgraph, hero, res, parse_v_opts("seed=5"))
    views = model.sample_v(300, seed=1)          # [(component, Matrix, hfov)]
    model.patches                                # importance patches (P, N, weight, req_foot, want_dir, tri)
    center, radius, bounds, info = model.subject_box()
    model.save_free_space(out_dir + "/free_space.npz")

V's ranges are chosen constants (V_DEFAULTS): the web viewer is clamp-free (lib/splatNav.ts). What is exact is the
pivot (heroPivotDistance: the hero target on the view axis) and the idle path (autoOrbitStep: yaw about world up
through the pivot, pitch and distance kept, 6 deg/s).
"""
import math
import os
import sys
import time

import numpy as np

import bpy
from mathutils import Matrix, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import view_planner as vp  # noqa: E402

V_DEFAULTS = {
    # component weights (sum 1; hero is dropped and the rest renormalised when the scene has no hero camera)
    "w_hero": 0.15, "w_hero_nb": 0.30, "w_idle": 0.15, "w_orbit": 0.10, "w_low": 0.10, "w_fly": 0.10, "w_context": 0.10,
    # hero_nb: about the pivot, yaw/pitch sigma in degrees, zoom exp(N(0, zoom_sigma)) clipped, pan sigma in d0
    "nb_yaw": 30.0, "nb_pitch": 15.0, "zoom_sigma": 0.35, "zoom_min": 0.35, "zoom_max": 2.5, "pan_sigma": 0.1,
    # orbit: distance d0 x exp(U(ln lo, ln hi)), elevation up to orbit_emax; look-at jitter sigma in d0
    "orbit_lo": 0.5, "orbit_hi": 2.0, "orbit_emax": 75.0, "orbit_jitter": 0.1, "support_margin": 0.05,
    # low: horizontal distance (d0), camera height (x subject height above the ground), aim pitch band (deg)
    "low_dist_lo": 0.6, "low_dist_hi": 1.5, "low_h_lo": 0.04, "low_h_hi": 0.16, "low_pitch_lo": 8.0, "low_pitch_hi": 38.0, "low_dist_floor": 0.2,
    # fly: within this geodesic distance (in d0) of the hero, pitch +-fly_pitch degrees
    "fly_reach": 2.0, "fly_pitch": 30.0,
    # walk rule, > 0 = on: a viewer position must be reachable from the hero camera without climbing more than walk_head
    # d0 above it, by a path at most walk_detour x the direct one (in grid steps). In a walled scene open to the sky (an
    # alley) the flood otherwise goes over the walls and most cameras end up outside them, looking at the walls' backs
    # (night-market, 2026-11-28). Positions above that height stay valid over walkable ground or in sight of the hero.
    "walk_detour": 0.0, "walk_head": 0.25,
    # mesh density, > 0 = on: what the viewer sees on finely triangulated geometry counts up to (1 + density_w) x.
    # Dense mesh is where the modeller put the detail, so views and seed points should lean there. Density is
    # measured on screen, so a huge floor triangle cannot set the scale: no boost for triangles 64 px across or
    # more in the sample view that hit them, full boost at 4 px and below.
    "density_w": 0.0,
    # context: distance range in scene radii, elevation range in degrees
    "ctx_lo": 1.2, "ctx_hi": 2.0, "ctx_emin": 10.0, "ctx_emax": 60.0,
    # > 0: the scene radius context distances scale with is at most this many d0, and those cameras then circle the
    # hero target. A huge floor otherwise sends them hundreds of d0 away, where they show nothing of the subject
    # (engine-cutaway, 2026-11-27). 0 = off.
    "ctx_cap": 0.0,
    # grids and sampling
    "fine_dims": 160, "coarse_dims": 128, "raster": 64, "v_samples": 300, "patches": 20000,
    "clearance": 0.03,       # x d0
    "scene_cap": 20.0,       # scene box capped to this many d0 about the hero target
    "focus": 2.0,            # hit weight x 1/(1+(r/(focus d0))^2), r = distance from the pivot (0 = off)
    "tries": 20,
    "seed": 5,
}
COMPONENTS = ("hero", "hero_nb", "idle", "orbit", "low", "fly", "context")
NON_CONTEXT = ("hero", "hero_nb", "idle", "orbit", "low", "fly")


def parse_v_opts(spec):
    """"k=v,k=v" over V_DEFAULTS (same style as view_planner.parse_opts)."""
    o = dict(V_DEFAULTS)
    for kv in (spec or "").split(","):
        if "=" not in kv:
            continue
        k, v = (x.strip() for x in kv.split("=", 1))
        if k not in o:
            raise SystemExit("scene_model: unknown option %r (known: %s)" % (k, ", ".join(o)))
        o[k] = type(o[k])(v)
    return o


def pitch_deg(mw):
    fwd = mw.to_3x3() @ Vector((0.0, 0.0, -1.0))
    return math.degrees(math.asin(max(-1.0, min(1.0, fwd.normalized().z))))


def _dir(az, el):
    return np.array([math.cos(el) * math.cos(az), math.cos(el) * math.sin(az), math.sin(el)])


def wquantile(vals, w, qs):
    o = np.argsort(vals)
    cw = np.cumsum(w[o])
    cw = cw / cw[-1]
    return [float(vals[o][min(np.searchsorted(cw, q), len(vals) - 1)]) for q in qs]


class Patches:
    """Surface patches (voxel x normal hemisphere) carrying what the planner needs."""
    def __init__(self, P, N, weight, req_foot, want_dir, tri):
        self.P, self.N, self.weight, self.req_foot, self.want_dir, self.tri = P, N, weight, req_foot, want_dir, tri

    def __len__(self):
        return len(self.P)


def build_patches(P, N, w, foot, dbin, tri, max_patches, cell0):
    mn = P.min(axis=0)
    cell = cell0
    h = np.argmax(np.abs(N), axis=1) * 2 + (N[np.arange(len(N)), np.argmax(np.abs(N), axis=1)] < 0)
    for _ in range(40):
        ix = np.floor((P - mn) / cell).astype(np.int64)
        ny, nz = int(ix[:, 1].max()) + 1, int(ix[:, 2].max()) + 1
        key = ((ix[:, 0] * ny + ix[:, 1]) * nz + ix[:, 2]) * 6 + h
        uniq, inv = np.unique(key, return_inverse=True)
        if len(uniq) <= max_patches:
            break
        cell *= 1.5
    inv = inv.reshape(-1)
    g = len(uniq)
    cnt = np.bincount(inv, minlength=g)
    weight = np.bincount(inv, weights=w, minlength=g)
    mean = np.stack([np.bincount(inv, weights=P[:, a], minlength=g) / cnt for a in range(3)], axis=1)
    d = np.linalg.norm(P - mean[inv], axis=1)
    order = np.lexsort((d, inv))
    starts = np.r_[0, np.cumsum(cnt)[:-1]]
    rep = order[starts]
    of = np.lexsort((foot, inv))
    req = foot[of[starts + np.floor(0.1 * (cnt - 1)).astype(np.int64)]]
    want = np.zeros(g, np.uint64)
    np.bitwise_or.at(want, inv, np.left_shift(np.uint64(1), dbin.astype(np.uint64)))
    return Patches(P[rep], N[rep], weight, req, want, tri[rep]), cell


def _dilate(b, r):
    out = b.copy()
    for _ in range(r):
        n = out.copy()
        n[1:] |= out[:-1]
        n[:-1] |= out[1:]
        n[:, 1:] |= out[:, :-1]
        n[:, :-1] |= out[:, 1:]
        n[:, :, 1:] |= out[:, :, :-1]
        n[:, :, :-1] |= out[:, :, 1:]
        out = n
    return out


def _flood(free, seed_ijk):
    """6-neighbour flood fill of a bool grid from a voxel; returns geodesic layer index per voxel (-1 unreached)."""
    nx, ny, nz = free.shape
    flat = free.ravel()
    geo = np.full(flat.shape, -1, np.int32)
    s = (seed_ijk[0] * ny + seed_ijk[1]) * nz + seed_ijk[2]
    geo[s] = 0
    front = np.array([s], np.int64)
    layer = 0
    while front.size:
        layer += 1
        x, rem = np.divmod(front, ny * nz)
        y, z = np.divmod(rem, nz)
        cand = []
        for ax, (c, n) in enumerate(((x, nx), (y, ny), (z, nz))):
            for dlt in (-1, 1):
                cc = c + dlt
                ok = (cc >= 0) & (cc < n)
                xyz = [x, y, z]
                xyz[ax] = cc
                cand.append(((xyz[0] * ny + xyz[1]) * nz + xyz[2])[ok])
        cand = np.unique(np.concatenate(cand))
        cand = cand[flat[cand] & (geo[cand] < 0)]
        geo[cand] = layer
        front = cand
    return geo.reshape(free.shape)


class SceneModel:
    def __init__(self, scene, depsgraph, hero, res, opts, log=print):
        t_all = time.time()
        self.o, self.res, self.log, self.hero = opts, res, log, hero
        self.timing = {}
        t0 = time.time()
        V, T, self.owner, self.names = vp.scene_mesh(depsgraph, max_tris=None, log=log)
        self.tri_cap_hit = len(T) > 3_000_000
        self.caster = vp.Caster(V, T)
        tv = V[T]
        self.tri_edge = np.sqrt(np.linalg.norm(np.cross(tv[:, 1] - tv[:, 0], tv[:, 2] - tv[:, 0]), axis=1))  # ~edge length
        rng0 = np.random.default_rng(o_seed(opts))
        pts, _n, _f, _t = vp.sample_points(V, T, self.owner, 20000, rng0, self.names)
        self.mn, self.mx = vp.robust_bounds(pts)
        self.timing["mesh_bvh"] = round(time.time() - t0, 2)
        centre = (self.mn + self.mx) / 2
        self.near = 0.1
        if hero is not None:
            self.near = max(hero.data.clip_start, 1e-3)
            self.hpos = np.array(hero.matrix_world.to_translation())
            hfwd = np.array((hero.matrix_world.to_3x3() @ Vector((0, 0, -1))).normalized())
            d, _ = self.caster.first_hit(self.hpos, hfwd)
            self.d0 = float(d) if d is not None else float(np.linalg.norm(centre - self.hpos))
            self.d0 = max(self.d0, 1e-3)
            self.O = self.hpos + hfwd * self.d0
            self.hero_hfov = vp.hfov_of(hero.data)
            self.hero_hit = d is not None
        else:
            self.hpos = None
            self.d0 = max(float(np.linalg.norm(self.mx - self.mn)) / 2, 0.25)
            self.O = centre
            self.hero_hfov = math.radians(50)
            self.hero_hit = False
            self.hpos_dir = _dir(math.radians(-45), math.radians(20))
        v0 = (self.hpos - self.O) if hero is not None else self.hpos_dir * self.d0
        self.az0 = math.atan2(v0[1], v0[0])
        self.el0 = math.asin(max(-1.0, min(1.0, v0[2] / max(np.linalg.norm(v0), 1e-9))))
        self.clear = opts["clearance"] * self.d0
        # LOS to the hero only guards against flood leaks through the openings of a roofed space; in the open it would
        # reject every camera behind the subject (the pivot is on its near face) and leave a hole in the coverage.
        hit_up, _ = self.caster.first_hit(self.hpos if hero is not None else self.O, (0, 0, 1))
        self.roofed = hero is not None and hit_up is not None
        self.vote = True
        if hero is not None and not vp.is_free(self.caster, self.hpos.tolist(), 0.0, True):
            self.vote = False
            log("[scene_model] hero camera fails the inside-geometry vote: back-face test disabled")
        # scene box (ruling 7): robust area bounds capped to scene_cap x d0 about the hero target
        cap = opts["scene_cap"] * self.d0
        lo = np.maximum(self.mn, self.O - cap)
        hi = np.minimum(self.mx, self.O + cap)
        hi = np.maximum(hi, lo + 1e-3)
        self._scene = ((lo + hi) / 2, float(np.linalg.norm(hi - lo)) / 2, (lo, hi))
        self.content = self._content_flags()
        t0 = time.time()
        self._build_grids()
        self.timing["grids"] = round(time.time() - t0, 2)
        self.rejected = {c: [0, 0] for c in COMPONENTS}   # [tries, failed]
        self.pulled = 0
        self.ground_z, self.ground_method, self.ground_hits = self._find_ground()
        walkable = self.walk_ok if self.walk_ok is not None else True
        self._fly_vox = np.argwhere(self.reachable & walkable & (self.geodesic * self.f_cell <= o_fly(self.o, self.d0)) & (self.geodesic >= 0))
        self.prov_box = self.O - 0.25 * self.d0, self.O + 0.25 * self.d0
        self.prov_box = self._provisional_box()
        self.rejected = {c: [0, 0] for c in COMPONENTS}
        self.pulled = 0
        t0 = time.time()
        self._build_importance()
        self.timing["importance"] = round(time.time() - t0, 2)
        self.timing["total"] = round(time.time() - t_all, 2)
        log("[scene_model] ready: d0 %.3f, enclosed %s, reachable %d voxels, %d patches, %s s" % (
            self.d0, self.enclosed, self.reachable.sum(), len(self.patches), self.timing))

    # ------------------------------------------------------------ content flags
    def _content_flags(self):
        out = {k: set() for k in ("volume", "glass", "emission", "particles", "animated")}

        def linked(node, name):
            s = node.inputs.get(name)
            return s is not None and s.is_linked

        def nonzero(node, name):
            s = node.inputs.get(name)
            if s is None:
                return False
            if s.is_linked:
                return True
            v = s.default_value
            return (sum(v[:3]) > 1e-6) if hasattr(v, "__len__") else v > 1e-6

        def mat_flags(mat):
            f = set()
            if mat is None or not mat.use_nodes or mat.node_tree is None:
                return f
            for n in mat.node_tree.nodes:
                if n.bl_idname == "ShaderNodeOutputMaterial" and linked(n, "Volume"):
                    f.add("volume")
                if n.bl_idname in ("ShaderNodeBsdfGlass", "ShaderNodeBsdfRefraction"):
                    f.add("glass")
                if n.bl_idname == "ShaderNodeBsdfPrincipled":
                    if nonzero(n, "Transmission Weight"):
                        f.add("glass")
                    if nonzero(n, "Emission Strength") and nonzero(n, "Emission Color"):
                        f.add("emission")
                if n.bl_idname == "ShaderNodeEmission":
                    if nonzero(n, "Strength") and nonzero(n, "Color"):
                        f.add("emission")
            return f

        flagged = {}
        for mat in bpy.data.materials:
            if mat.users:
                flagged[mat.name] = mat_flags(mat)
        TIME_MODS = {"CLOTH", "SOFT_BODY", "FLUID", "OCEAN", "DYNAMIC_PAINT", "PARTICLE_SYSTEM"}
        for ob in bpy.data.objects:
            if getattr(ob, "hide_render", False):
                continue
            for slot in getattr(ob, "material_slots", []):
                if slot.material is not None:
                    for k in flagged.get(slot.material.name, ()):
                        out[k].add(ob.name)
            if ob.type == "CURVES" or len(getattr(ob, "particle_systems", [])):
                out["particles"].add(ob.name)
            ad = ob.animation_data
            if ad is not None and (ad.action is not None or len(ad.drivers)):
                out["animated"].add(ob.name)
            for md in ob.modifiers:
                if md.type in TIME_MODS and md.type != "PARTICLE_SYSTEM":
                    out["animated"].add(ob.name)
                if md.type == "NODES" and md.node_group is not None:
                    if any(n.bl_idname == "GeometryNodeInputSceneTime" for n in md.node_group.nodes):
                        out["animated"].add(ob.name)
        w = bpy.context.scene.world
        if w is not None and w.use_nodes and w.node_tree is not None:
            for n in w.node_tree.nodes:
                if n.bl_idname == "ShaderNodeOutputWorld" and linked(n, "Volume"):
                    out["volume"].add("<world>")
        return {k: sorted(v) for k, v in out.items()}

    # ------------------------------------------------------------ grids
    def _occupancy(self, origin, cell, dims):
        """Cells with a surface within their half diagonal; empty 8^3 blocks are skipped with one query."""
        occ = np.zeros(dims, bool)
        fn = self.caster.bvh.find_nearest
        B = 8
        half_c = cell * 0.8660254
        half_b = cell * B * 0.8660254
        for bx in range(0, dims[0], B):
            for by in range(0, dims[1], B):
                for bz in range(0, dims[2], B):
                    bc = origin + (np.array([bx, by, bz]) + B / 2.0) * cell
                    if fn(Vector(bc.tolist()), half_b)[0] is None:
                        continue
                    for x in range(bx, min(bx + B, dims[0])):
                        for y in range(by, min(by + B, dims[1])):
                            for z in range(bz, min(bz + B, dims[2])):
                                c = origin + (np.array([x, y, z]) + 0.5) * cell
                                if fn(Vector(c.tolist()), half_c)[0] is not None:
                                    occ[x, y, z] = True
        return occ

    def _flag_mask(self, names, origin, cell, dims):
        m = np.zeros(dims, bool)
        for nm in names:
            ob = bpy.data.objects.get(nm)
            if ob is None:
                continue
            M = np.array(ob.matrix_world)
            bb = np.array([M @ np.r_[np.array(c), 1.0] for c in ob.bound_box])[:, :3]
            lo = np.floor((bb.min(axis=0) - origin) / cell).astype(int)
            hi = np.floor((bb.max(axis=0) - origin) / cell).astype(int)
            lo, hi = np.maximum(lo, 0), np.minimum(hi, np.array(dims) - 1)
            if np.all(hi >= lo):
                m[lo[0]:hi[0] + 1, lo[1]:hi[1] + 1, lo[2]:hi[2] + 1] = True
        return m

    def _voxel(self, p):
        return np.floor((np.asarray(p) - self.f_origin) / self.f_cell).astype(int)

    def _build_grids(self):
        o = self.o
        fd = int(o["fine_dims"])
        self.f_dims = (fd, fd, fd)
        self.f_cell = 6.0 * self.d0 / fd
        self.f_origin = self.O - 3.0 * self.d0
        self.occupied = self._occupancy(self.f_origin, self.f_cell, self.f_dims)
        cd = int(o["coarse_dims"])
        sc, sr, _b = self._scene
        self.c_dims = (cd, cd, cd)
        self.c_cell = 2.0 * sr / cd
        self.c_origin = sc - sr
        self.c_occupied = self._occupancy(self.c_origin, self.c_cell, self.c_dims)
        r = max(1, int(math.ceil(max(self.clear, self.f_cell) / self.f_cell - 1e-9)))
        free = ~_dilate(self.occupied, r)
        seed = self._find_seed(free)
        self.seed_failed = seed is None
        if seed is None:
            self.log("[scene_model] WARNING no free voxel for the hero seed: reachable = all unoccupied")
            self.reachable = ~self.occupied
            self.geodesic = np.zeros(self.f_dims, np.int32)
            self.hero_seed = self.O
        else:
            self.geodesic = _flood(free, seed)
            self.reachable = self.geodesic >= 0
            self.hero_seed = self.f_origin + (np.array(seed) + 0.5) * self.f_cell
        self.walk_ok, self.walk_cap_z = None, None
        if o["walk_detour"] > 0 and seed is not None and self.hero is not None:
            top = max(float(self.hpos[2]), float(self.O[2])) + o["walk_head"] * self.d0
            kc = int(np.clip(math.floor((top - self.f_origin[2]) / self.f_cell), seed[2], fd - 1))
            slab = free.copy()
            slab[:, :, kc + 1:] = False
            kk = np.minimum(np.arange(fd), kc)       # a voxel above the cap is judged by its column at the cap
            walk = _flood(slab, seed)[:, :, kk]
            ii, jj = np.meshgrid(np.arange(fd), np.arange(fd), indexing="ij")
            direct = (np.abs(ii - seed[0]) + np.abs(jj - seed[1]))[:, :, None] + np.abs(kk - seed[2])[None, None, :]
            self.walk_ok = (walk >= 0) & (walk <= o["walk_detour"] * direct + 4)
            self.walk_cap_z = float(self.f_origin[2] + (kc + 1) * self.f_cell)
        R = self.reachable
        self.enclosed = bool(self.reachable.any() and not (
            R[0].any() or R[-1].any() or R[:, 0].any() or R[:, -1].any() or R[:, :, 0].any() or R[:, :, -1].any()))
        self.volume_mask = self._flag_mask(self.content["volume"], self.f_origin, self.f_cell, self.f_dims)
        self.particle_mask = self._flag_mask(self.content["particles"], self.f_origin, self.f_cell, self.f_dims)

    def _find_seed(self, free):
        dims = np.array(self.f_dims)

        def ok(p):
            ijk = self._voxel(p)
            return bool(np.all(ijk >= 0) and np.all(ijk < dims) and free[tuple(ijk)])
        start = self.hpos if self.hero is not None else self.O
        if ok(start):
            return tuple(self._voxel(start))
        if self.hero is not None:
            fwd = (self.O - self.hpos) / self.d0
            for s in np.arange(0.0, 3.0 * self.d0, self.f_cell * 0.5):
                p = self.hpos + fwd * s
                if ok(p):
                    return tuple(self._voxel(p))
        idx = np.argwhere(free)
        if len(idx) == 0:
            return None
        c = self.f_origin + (idx + 0.5) * self.f_cell
        return tuple(idx[int(np.argmin(np.linalg.norm(c - start, axis=1)))])

    def in_R(self, p):
        ijk = self._voxel(p)
        if np.any(ijk < 0) or np.any(ijk >= np.array(self.f_dims)):
            return False
        if not self.reachable[tuple(ijk)]:
            return False
        if self.walk_ok is None or self.walk_ok[tuple(ijk)]:
            return True
        return bool(p[2] > self.walk_cap_z and self._sees(p, self.hpos))

    def _sees(self, p, tgt):
        p = np.asarray(p, float)
        d = np.asarray(tgt, float) - p
        L = float(np.linalg.norm(d))
        if L < 1e-9:
            return True
        hit, _ = self.caster.first_hit(p, d / L, L + 1.0)
        return hit is None or hit >= L - (0.02 * self.d0 + 1e-3)

    def los_ok(self, p):
        """The camera sees the hero position or the hero target (I2); always true without a hero."""
        if self.hero is None or not self.roofed:
            return True
        p = np.asarray(p, float)
        tol = 0.02 * self.d0 + 1e-3
        for tgt in (self.hpos, self.O):
            d = tgt - p
            L = float(np.linalg.norm(d))
            if L < 1e-9:
                return True
            hit, _ = self.caster.first_hit(p, d / L, L + 1.0)
            if hit is None or hit >= L - tol:
                return True
        return False

    # ------------------------------------------------------------ V sampling
    def _weights(self, components):
        comps = [c for c in (components or COMPONENTS) if c != "hero" or self.hero is not None]
        w = np.array([self.o["w_" + c] for c in comps], float)
        return comps, w / w.sum()

    def _counts(self, n, comps, w):
        raw = w * n
        c = np.floor(raw).astype(int)
        rem = n - c.sum()
        for i in np.argsort(-(raw - c), kind="stable")[:rem]:
            c[i] += 1
        return dict(zip(comps, c.tolist()))

    def _cam_ok(self, loc, mw, hfov):
        d = mw.to_3x3() @ Vector((0.0, 0.0, -1.0))
        hit, _ = self.caster.first_hit(loc, d)
        td = float(hit) if hit is not None else self.d0
        return vp.frame_ok(self.caster, mw, hfov, max(td, 1e-3), self.near * 3)

    def _pull_in(self, loc, start=None):
        """Along the boom start (default O) -> loc, the last reachable point before the boom first leaves R."""
        start = self.O if start is None else np.asarray(start)
        seg = np.asarray(loc) - start
        n = max(8, int(np.linalg.norm(seg) / (self.f_cell * 0.5)))
        last = None
        for i in range(1, n + 1):
            p = start + seg * (i / n)
            if self.in_R(p):
                last = p
            elif last is not None:
                break
        return last

    def _find_ground(self):
        """Ground under the subject: rays dropped from rings around the pivot (16 azimuths at 0.5 and 0.8 d0, from the
        pivot height), 25 % quantile of the hits. O sits ON the subject, so a ray from O finds the subject, not the floor."""
        top = float(self.O[2] + 0.05 * self.d0)
        zs = []
        for ring, rad in enumerate((0.5, 0.8)):
            for k in range(16):
                a = 2 * math.pi * (k + 0.5 * ring) / 16
                p = (self.O[0] + rad * self.d0 * math.cos(a), self.O[1] + rad * self.d0 * math.sin(a), top)
                hit, _ = self.caster.first_hit(p, (0, 0, -1))
                if hit is not None:
                    zs.append(top - float(hit))
        if len(zs) >= 4:
            return float(np.quantile(zs, 0.25)), "ring-q25", len(zs)
        return float(max(self.mn[2], self.O[2] - 2 * self.d0)), "scene-bottom", len(zs)

    def _provisional_box(self):
        """Subject box from a few hero-anchored views (cheap); low cameras aim at its lower half. The final box
        (subject_box) comes from the full importance pass, which needs these cameras first."""
        views = [("hero", self.hero.matrix_world.copy(), self.hero_hfov)] if self.hero is not None else []
        views += self.sample_v(32, int(self.o["seed"]) + 17, ["hero_nb"])
        r = 24
        xs = (np.arange(r) + 0.5) / r * 2 - 1
        gx, gy = np.meshgrid(xs, xs)
        gx, gy = gx.ravel(), gy.ravel()
        pts = []
        for _c, mw, hf in views:
            t = math.tan(hf / 2)
            dirs = np.stack([gx * t, gy * t, -np.ones_like(gx)], axis=1) @ np.array(mw.to_3x3()).T
            dirs /= np.linalg.norm(dirs, axis=1)[:, None]
            C = Vector(mw.to_translation())
            for d in dirs.tolist():
                loc, _n, _i, dist = self.caster.bvh.ray_cast(C, d, 1e7)
                if loc is not None:
                    pts.append(loc[:])
        rho = 0.3 * self.d0
        top = self.O[2] + 0.25 * self.d0
        if len(pts) >= 20:
            P = np.array(pts)
            col = P[np.linalg.norm(P[:, :2] - self.O[:2], axis=1) < rho]  # the column of surface above/below the pivot
            if len(col) >= 5:
                top = float(np.quantile(col[:, 2], 0.995))
        # Box = that column from the ground to its top. Pixel-weighted quantiles would be set by the floor around a
        # small subject, which is not its height.
        top = max(top, self.ground_z + 0.05 * self.d0)
        lo = np.array([self.O[0] - rho, self.O[1] - rho, self.ground_z])
        return lo, np.array([self.O[0] + rho, self.O[1] + rho, top])

    def _strat(self, comp, n, rng):
        """Stratum of every sample of a component that must cover evenly: Fibonacci azimuth + equal-area elevation
        fraction u (orbit, context), stratified azimuth (idle, low), Latin-hypercube distance; random spin."""
        spin = rng.uniform(0, 2 * math.pi)
        i = np.arange(n)
        st = {"n": n, "dist": (rng.permutation(n) + 0.5) / n, "u": None}
        if comp in ("orbit", "context"):
            st["az"] = spin + i * math.pi * (3 - math.sqrt(5))
            st["u"] = (i + 0.5) / n
        else:
            st["az"] = spin + 2 * math.pi * (i + 0.5) / n
        return st

    def _jit(self, st, j, rng, attempt):
        """(az, u, dist01) of sample j, jittered inside its stratum; the jitter widens on every retry."""
        n, f = st["n"], min(1.0, 0.3 + 0.1 * attempt)
        az = st["az"][j] + (rng.random() - 0.5) * (2 * math.pi / n) * f
        u = None if st["u"] is None else float(np.clip(st["u"][j] + (rng.random() - 0.5) / n * f, 0.0, 1.0))
        return az, u, float(np.clip(st["dist"][j] + (rng.random() - 0.5) / n * f, 0.0, 1.0))

    def _orbit_cam(self, rng, az, el, dist, jitter, hfov, pan=0.0):
        loc = self.O + _dir(az, el) * dist
        tgt = self.O + (rng.normal(0, jitter * self.d0, 3) if jitter else 0.0)
        mw = vp.look_at(loc, tgt)
        if pan:
            sh = mw.col[0].to_3d() * float(rng.normal(0, pan * self.d0)) + mw.col[1].to_3d() * float(rng.normal(0, pan * self.d0))
            mw = Matrix.Translation(sh) @ mw
        return mw, hfov

    def _draw(self, comp, rng, st, j, attempt):
        o, d0, O = self.o, self.d0, self.O
        hf = self.hero_hfov
        if comp == "hero":
            return self.hero.matrix_world.copy(), hf
        if comp == "hero_nb":
            az = self.az0 + math.radians(rng.normal(0, o["nb_yaw"]))
            el = float(np.clip(self.el0 + math.radians(rng.normal(0, o["nb_pitch"])), -1.4, 1.4))
            zoom = float(np.clip(math.exp(rng.normal(0, o["zoom_sigma"])), o["zoom_min"], o["zoom_max"]))
            return self._orbit_cam(rng, az, el, d0 * zoom, 0.0, hf, o["pan_sigma"])
        az, u, dj = self._jit(st, j, rng, attempt) if st is not None else (0.0, None, 0.0)
        if comp == "idle":
            return self._orbit_cam(rng, az, self.el0, d0, 0.0, hf)
        if comp == "orbit":
            dist = d0 * math.exp(math.log(o["orbit_lo"]) + dj * (math.log(o["orbit_hi"]) - math.log(o["orbit_lo"])))
            e_max = math.radians(o["orbit_emax"])
            e_min = math.asin(max(-1.0, min(1.0, (self.ground_z + o["support_margin"] * d0 - O[2]) / dist)))
            e_min = min(max(e_min, math.radians(-30.0)), e_max - 1e-3)
            el = math.asin(math.sin(e_min) + u * (math.sin(e_max) - math.sin(e_min)))
            return self._orbit_cam(rng, az, el, dist, o["orbit_jitter"], hf)
        if comp == "fly":
            ijk = self._fly_vox[rng.integers(len(self._fly_vox))]
            loc = self.f_origin + (ijk + rng.random(3)) * self.f_cell
            fwd = _dir(rng.uniform(0, 2 * math.pi), math.radians(rng.uniform(-o["fly_pitch"], o["fly_pitch"])))
            return vp.look_at(loc, loc + fwd), hf
        raise ValueError(comp)

    def _draw_low(self, rng, st, j, attempt):
        """Camera 0.04-0.16 x subject height above the ground at horizontal 0.6-1.5 d0 from the subject, aimed at the
        lower half of the subject box (pitch +8..+38 deg; relaxed to +5..+45 after 10 failed tries)."""
        o = self.o
        lo, hi = self.prov_box
        c = (lo + hi) / 2
        H = max(hi[2] - self.ground_z, 0.05 * self.d0)
        az, _u, dj = self._jit(st, j, rng, attempt)
        D = self.d0 * (o["low_dist_lo"] + dj * (o["low_dist_hi"] - o["low_dist_lo"]))
        h = self.ground_z + H * rng.uniform(o["low_h_lo"], o["low_h_hi"])
        p_lo, p_hi = (o["low_pitch_lo"], o["low_pitch_hi"]) if attempt < 10 else (5.0, 45.0)
        # a small subject cannot be seen from +p_lo at 0.6 d0 and beyond while aiming at its lower half: come closer
        reach = (lo[2] + 0.5 * (hi[2] - lo[2]) - h) / math.tan(math.radians(p_lo))
        D = max(min(D, reach), o["low_dist_floor"] * self.d0)
        loc = np.array([c[0] + D * math.cos(az), c[1] + D * math.sin(az), h])
        # aim at the lower half of the box, at the height that gives a pitch drawn from the band when it can
        tz = h + D * math.tan(math.radians(rng.uniform(p_lo, p_hi)))
        tz = float(np.clip(tz, lo[2] + 0.05 * (hi[2] - lo[2]), lo[2] + 0.5 * (hi[2] - lo[2])))
        tgt = np.array([c[0], c[1], tz]) + rng.normal(0, 0.05 * D, 3) * np.array([1, 1, 0])
        mw = vp.look_at(loc, tgt)
        p = pitch_deg(mw)
        if not (p_lo <= p <= p_hi):
            return None
        return mw, self.hero_hfov

    def _draw_context(self, rng, st, j, attempt):
        o = self.o
        sc, sr, _b = self._scene
        cap = o["ctx_cap"] * self.d0
        if 0 < cap < sr:
            sc, sr = np.asarray(self.O, float), cap
        az, u, dj = self._jit(st, j, rng, attempt)
        s0, s1 = math.sin(math.radians(o["ctx_emin"])), math.sin(math.radians(o["ctx_emax"]))
        el = math.asin(s0 + u * (s1 - s0))
        dist = sr * (o["ctx_lo"] + dj * (o["ctx_hi"] - o["ctx_lo"]))
        dv = _dir(az, el)
        for k in range(25):
            loc = sc + dv * dist * (0.92 ** k)
            if not vp.is_free(self.caster, loc.tolist(), self.clear, self.vote):
                continue
            mw = vp.look_at(loc, sc)
            if self._cam_ok(loc, mw, self.hero_hfov):
                if k:
                    self.pulled += 1
                return mw, self.hero_hfov
        return None

    def _valid_low(self, mw, hf):
        """R + LOS for a camera that is deliberately near the floor: R is tested lifted off the floor by the clearance
        (R is eroded by it), the camera keeps half its height above the ground as clearance."""
        loc = np.array(mw.to_translation())
        lift = np.array([0.0, 0.0, self.clear + self.f_cell])
        up = loc + lift
        if not self.in_R(up):
            c = (self.prov_box[0] + self.prov_box[1]) / 2
            p = self._pull_in(up, np.array([c[0], c[1], up[2]]))
            if p is None:
                return None
            self.pulled += 1
            loc = p - lift
            mw = vp.look_at(loc, loc + mw.to_3x3() @ Vector((0, 0, -1)) * self.d0)
        clr = min(self.clear, 0.5 * max(loc[2] - self.ground_z, 1e-3))
        if self.los_ok(loc) and vp.is_free(self.caster, loc.tolist(), clr, self.vote) and self._cam_ok(loc, mw, hf):
            return mw
        return None

    def sample_v(self, n, seed, components=None):
        """n valid V cameras, stratified by component weight (and, for orbit/context/idle/low, by direction and
        distance), deterministic in (seed, scene)."""
        comps, w = self._weights(components)
        counts = self._counts(n, comps, w)
        rng = np.random.default_rng([int(seed), 7919])
        out = []
        for comp in comps:
            st = self._strat(comp, counts[comp], rng) if comp in ("orbit", "context", "idle", "low") else None
            for j in range(counts[comp]):
                got = None
                if comp == "hero":
                    got = self._draw("hero", rng, None, 0, 0)
                elif comp == "fly" and len(self._fly_vox) == 0:
                    got = None
                else:
                    for att in range(self.o["tries"]):
                        self.rejected[comp][0] += 1
                        if comp == "context":
                            got = self._draw_context(rng, st, j, att)
                        elif comp == "low":
                            d = self._draw_low(rng, st, j, att)
                            mw = self._valid_low(*d) if d is not None else None
                            got = (mw, d[1]) if mw is not None else None
                        else:
                            mw, hf = self._draw(comp, rng, st, j, att)
                            loc = np.array(mw.to_translation())
                            if not self.in_R(loc):
                                p = self._pull_in(loc)
                                if p is None:
                                    self.rejected[comp][1] += 1
                                    continue
                                tgt = loc + np.array(mw.to_3x3() @ Vector((0, 0, -1))) * np.linalg.norm(loc - self.O)
                                mw = vp.look_at(p, self.O if comp != "fly" else tgt)
                                loc = p
                                self.pulled += 1
                            if (self.los_ok(loc) and vp.is_free(self.caster, loc.tolist(), self.clear, self.vote)
                                    and self._cam_ok(loc, mw, hf)):
                                got = (mw, hf)
                        if got is not None:
                            break
                        self.rejected[comp][1] += 1
                if got is None:
                    self.log("[scene_model] WARNING no valid %s camera after %d tries" % (comp, self.o["tries"]))
                    continue
                out.append((comp, got[0], got[1]))
        return out

    # ------------------------------------------------------------ importance
    def _build_importance(self):
        o = self.o
        r = int(o["raster"])
        views = self.sample_v(int(o["v_samples"]), int(o["seed"]))
        comps, wts = self._weights(None)
        wcomp = dict(zip(comps, wts))
        n_in = {c: sum(1 for v in views if v[0] == c) for c in comps}
        bins = vp.unit_sphere_bins(vp.N_DIR_BINS)
        xs = (np.arange(r) + 0.5) / r * 2 - 1
        gx, gy = np.meshgrid(xs, xs)
        gx, gy = gx.ravel(), gy.ravel()
        bvh = self.caster.bvh
        Ps, Ns, Ws, Fs, Ds, Ts = [], [], [], [], [], []
        rays = hits = a_rays = a_hits = 0
        done_hero = False
        for comp, mw, hf in views:
            mult = 1
            if comp == "hero":
                if done_hero:
                    continue
                done_hero = True
                mult = n_in["hero"]
            wray = wcomp[comp] / n_in[comp] * mult / (r * r)
            t = math.tan(hf / 2)
            Rm = np.array(mw.to_3x3())
            C = np.array(mw.to_translation())
            dirs = (np.stack([gx * t, gy * t, -np.ones_like(gx)], axis=1) @ Rm.T)
            dirs /= np.linalg.norm(dirs, axis=1)[:, None]
            Cv = Vector(C.tolist())
            hp, hn, ht, hd = [], [], [], []
            sel = []
            for j, d in enumerate(dirs.tolist()):
                loc, nrm, idx, dist = bvh.ray_cast(Cv, d, 1e7)
                if loc is not None:
                    hp.append(loc[:])
                    hn.append(nrm[:])
                    ht.append(idx)
                    hd.append(dist)
                    sel.append(j)
            rays += len(dirs)
            hits += len(sel)
            if comp in ("hero", "hero_nb", "idle"):  # what the hero camera sees (a sky-gazing hero has none)
                a_rays += len(dirs) * mult
                a_hits += len(sel) * mult
            if not sel:
                continue
            hp, hn = np.array(hp), np.array(hn)
            hd = np.array(hd)
            vdir = dirs[sel] * -1.0
            Ps.append(hp)
            Ns.append(hn)
            Ws.append(np.full(len(sel), wray))
            Fs.append(hd * 2 * t / self.res)
            Ds.append(np.argmax(vdir @ bins.T, axis=1).astype(np.uint8))
            Ts.append(np.array(ht, np.int64))
        self.rays_cast = rays
        self.hit_frac = a_hits / max(a_rays, 1)
        self.hit_frac_all = hits / max(rays, 1)
        self.v_views = views
        self.hit_weight = float(sum(w.sum() for w in Ws)) if Ws else 0.0
        if not Ps:
            self.patches = Patches(np.zeros((0, 3)), np.zeros((0, 3)), np.zeros(0), np.zeros(0), np.zeros(0, np.uint64),
                                   np.zeros(0, np.int64))
            self._hitP = np.zeros((0, 3))
            self._hitW = np.zeros(0)
            return
        P, N, W, F, D, T = (np.concatenate(a) for a in (Ps, Ns, Ws, Fs, Ds, Ts))
        if o["focus"] > 0:
            # Pixel mass alone makes a far floor (many pixels per camera, seen from low cameras) dominate the box
            # and the patch mass. Attention falls off with distance from the pivot instead of a hand-tuned cut.
            r = np.linalg.norm(P - self.O, axis=1) / self.d0
            W = W / (1.0 + (r / o["focus"]) ** 2)
        self.density = None
        if o["density_w"] > 0:
            e = np.maximum(self.tri_edge[T], 1e-12)
            px = e / np.maximum(F, 1e-12)  # triangle edge in pixels of the sample view that hit it
            ref = float(wquantile(px, W, [0.5])[0])
            boost = np.clip(np.log2(64.0 / px) / 4.0, 0.0, 1.0)
            share0 = float(W[boost > 0.25].sum() / W.sum())
            W = W * (1.0 + o["density_w"] * boost)
            self.density = {"median_px": ref, "dense_share_before": round(share0, 4),
                            "dense_share_after": round(float(W[boost > 0.25].sum() / W.sum()), 4)}
            self.log("[scene_model] mesh density: typical triangle %.0f px, dense surfaces hold %.1f%% of the importance (was %.1f%%)" % (
                ref, 100 * self.density["dense_share_after"], 100 * share0))
        self._hitP, self._hitW = P, W

        self.patches, self.patch_cell = build_patches(P, N, W, F, D, T, int(o["patches"]), self.d0 * 0.01)
        # outside_frac: non-context cameras with open sky above them (a leaking R shows up here in a roofed scene)
        nc = [v for v in views if v[0] != "context"]
        up = 0
        for _c, mw, _h in nc:
            hit, _ = self.caster.first_hit(np.array(mw.to_translation()), (0, 0, 1))
            up += hit is None
        self.outside_frac = up / max(len(nc), 1)

    # ------------------------------------------------------------ boxes + meta
    def subject_box(self):
        fb = self._fallback_box()
        info = {"hit_frac": round(float(self.hit_frac), 4), "hit_frac_all": round(float(self.hit_frac_all), 4), "v_samples": len(self.v_views), "rays": int(self.rays_cast)}
        if self.hero is None:
            info["method"] = "no-hero"
        elif self.hit_frac < 0.05 or len(self._hitP) == 0:
            info["method"] = "bounds-fallback"
            c, rad, b = fb
            info["box_mass"] = 0.0
            return c, rad, b, info
        else:
            info["method"] = "importance-v1"
        if len(self._hitP) == 0:
            c, rad, b = fb
            info["box_mass"] = 0.0
            return c, rad, b, info
        lo = np.array([wquantile(self._hitP[:, a], self._hitW, [0.05])[0] for a in range(3)])
        hi = np.array([wquantile(self._hitP[:, a], self._hitW, [0.95])[0] for a in range(3)])
        inside = np.all((self._hitP >= lo) & (self._hitP <= hi), axis=1)
        info["box_mass"] = round(float(self._hitW[inside].sum() / self._hitW.sum()), 4)
        return (lo + hi) / 2, float(np.linalg.norm(hi - lo)) / 2, (lo, hi), info

    def _fallback_box(self):
        lo, hi = self.mn, self.mx
        return (lo + hi) / 2, float(np.linalg.norm(hi - lo)) / 2, (lo, hi)

    def scene_box(self):
        return self._scene

    def save_free_space(self, path):
        pk = lambda b: np.packbits(b.ravel())  # noqa: E731
        np.savez_compressed(
            path, origin=self.f_origin, cell=np.float64(self.f_cell), dims=np.array(self.f_dims, np.int64),
            occupied=pk(self.occupied), reachable=pk(self.reachable), volume_mask=pk(self.volume_mask),
            particle_mask=pk(self.particle_mask), clearance=np.float64(self.clear),
            coarse_origin=self.c_origin, coarse_cell=np.float64(self.c_cell),
            coarse_dims=np.array(self.c_dims, np.int64), coarse_occupied=pk(self.c_occupied))

    def meta(self):
        f = lambda a: [float(x) for x in a]  # noqa: E731
        c, rad, (lo, hi), info = self.subject_box()
        o = self.o
        comps, _w = self._weights(None)
        return {
            "subject": info,
            "subject_box": {"center": f(c), "radius": rad, "bounds": [f(lo), f(hi)]},
            "scene_model": {
                "grid": {"origin": f(self.c_origin), "cell": float(self.c_cell), "dims": list(self.c_dims)},
                "fine_grid": {"origin": f(self.f_origin), "cell": float(self.f_cell), "dims": list(self.f_dims)},
                "free_frac": float(1.0 - self.occupied.mean()),
                "reachable_voxels": int(self.reachable.sum()),
                "enclosed": self.enclosed, "hero_seed": f(self.hero_seed), "seed_failed": self.seed_failed,
                "tri_cap_hit": self.tri_cap_hit, "outside_frac": float(self.outside_frac),
                "content": self.content, "timing_s": self.timing,
            },
            "viewer_dist": {
                "version": 1, "seed": int(o["seed"]),
                "weights": {k: float(o["w_" + k]) for k in COMPONENTS},
                "params": {k: v for k, v in o.items() if not k.startswith("w_")},
                "rejected": {k: round(v[1] / v[0], 4) if v[0] else 0.0 for k, v in self.rejected.items()},
                "pulled_in": self.pulled, "components": comps,
                "ground_z": float(self.ground_z), "ground_method": self.ground_method, "ground_hits": int(self.ground_hits),
                "subject_height": float(self.prov_box[1][2] - self.ground_z), "los_enforced": bool(self.roofed),
            },
        }


def o_fly(opts, d0):
    return opts["fly_reach"] * d0


def o_seed(opts):
    return int(opts["seed"])
