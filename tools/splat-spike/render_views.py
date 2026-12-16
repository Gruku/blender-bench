# User intent: turn a finished run's scene.blend into a Gaussian-splat training set without SfM —
# render many calibrated Cycles views with the hero's look and write the exact poses as a COLMAP
# text model (cameras/images/points3D seeded from mesh surface samples), validated by reprojection.
"""Run inside Blender (headless):

    blender -b --factory-startup scene.blend --python render_views.py -- \
        --out DIR --views 200 --res 1024 --samples 64 --mix orbit=0.6,hero=0.4

View sources (mixed by --mix weights):
  orbit    Fibonacci shell around the robust scene bounds, looking at the centre.
  hero     jittered around the model's own (hero) camera, looking at its target.
  interior free positions inside the robust bounds, clear of geometry, looking around.
view_0000 is always the hero camera itself (when the scene has a perspective camera),
so the held-out hero comparison is a like-for-like view.

Writes DIR/images/view_NNNN.png, DIR/sparse/0/{cameras,images,points3D}.txt,
DIR/views.json (Blender poses + intrinsics, for the viewer and eval) and
DIR/validate.json (reprojection check of the COLMAP model vs Blender's projection).
--dry-run skips rendering (poses + model + validation only).

Production use (the runner's `splat` job, harness/blenderbench/splat.py):
--frame N evaluates the scene at frame N (animated runs: the frame the hero shows).
--heldout-every K lists every Kth non-hero view in views.json "heldout" (QA only, never trained);
the hero is always trained.
--transparent renders RGBA on a transparent film (straight alpha) and seeds no far background
shell: the sky is never trained into the splat; it is rendered separately (sky_equirect.py).
--extend V --error-from model.ply (splat-upgrade): a share (--error-frac) of the added views is picked where that
finished splat is weakest - cheap CPU signals, then low-res Cycles probes against a CPU rasterisation of the splat within
--error-probe-minutes; those views carry "picked_by": "error" (view_planner.choose_error_views, splat_error.py).
--resume keeps already-rendered images when the poses are unchanged (a killed job restarts
where it stopped); images are written atomically, so a kill never leaves a torn PNG.
An orthographic hero camera is replaced by a perspective proxy at the same position whose FOV covers
the ortho frame at the hero target (3DGS cameras are pinhole).
"""
import argparse
import json
import math
import os
import random
import sys
import time

import numpy as np

import bpy
import bmesh
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Matrix, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from scene_model import pitch_deg  # noqa: E402  (the one pitch definition: camera forward vs the horizon)
from render_keys import prepare_resume  # noqa: E402  (per-view keys: what may stand in for a render)


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--views", type=int, default=200)
    ap.add_argument("--res", type=int, default=1024)
    ap.add_argument("--samples", type=int, default=64)
    ap.add_argument("--mix", default="orbit=1")
    ap.add_argument("--points", type=int, default=120000)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-hero", action="store_true")
    ap.add_argument("--orbit-k", default="1.5,2.6", help="orbit distance range in orbit radii")
    ap.add_argument("--orbit-center", choices=["bounds", "hero"], default="bounds",
                    help="orbit around the robust bounds, or around the hero camera's target "
                         "(radius = hero distance) for big exteriors whose terrain dwarfs the subject")
    ap.add_argument("--orbit-elev", default="-15,80", help="orbit elevation range, degrees")
    ap.add_argument("--planner", default="", help="opt-in view_planner.py: coverage[,k=4,...], importance[,opts] "
                    "(scene-loading-012) or file:<views.json> (replaces --mix; the hero stays view 0)")
    ap.add_argument("--frame", type=int, default=None, help="scene frame to evaluate before anything else")
    ap.add_argument("--heldout-every", type=int, default=10,
                    help="list every Nth non-hero view as held out in views.json (0 = none)")
    ap.add_argument("--transparent", action="store_true",
                    help="transparent film (RGBA, straight alpha) and no far background seed shell")
    ap.add_argument("--no-denoise", action="store_true", help="render without the denoiser (benchmark variant)")
    ap.add_argument("--hires-frac", type=float, default=0.0,
                    help="share of the views rendered at --hires-res: the planned views whose patches need the finer "
                         "footprint most (plan_meta res_need; importance planner only)")
    ap.add_argument("--hires-res", type=int, default=2048)
    ap.add_argument("--no-volumes", action="store_true",
                    help="mute volumes in the training renders: fog objects hidden, volume links cut from surfaces and the world (measurement only; the plan is unchanged)")
    ap.add_argument("--resume", action="store_true",
                    help="keep images already rendered for identical poses (restart after a kill)")
    ap.add_argument("--extend", default="",
                    help="views.json of a finished set (coverage planner): its views stay, verbatim and in order, as the "
                         "first views and the planner adds the rest up to --views given them (the in-place splat upgrade)")
    ap.add_argument("--reuse-from", default="",
                    help="another render_views output dir: any view whose per-view key matches one of its images is "
                         "hard-linked from there instead of rendered")
    ap.add_argument("--error-from", default="",
                    help="with --extend: the finished set's model.ply; a share of the added views goes where that splat "
                         "is weakest (view_planner.choose_error_views)")
    ap.add_argument("--error-frac", type=float, default=0.5, help="share of the added views picked by splat error")
    ap.add_argument("--error-probes", type=int, default=48,
                    help="most candidate views probed (Cycles at --error-probe-res vs the splat); 0 = cheap score only")
    ap.add_argument("--error-probe-res", type=int, default=192)
    ap.add_argument("--error-probe-samples", type=int, default=16)
    ap.add_argument("--anchors", default="",
                    help="with --extend: JSON {items: [{id, position, target, fov_deg}], frac, per_max}, the operator's marked "
                         "weak views (Blender world): each gets a focus region (the surface its camera sees) planned by the "
                         "coverage greedy out of round(frac * added views), before the error and coverage shares "
                         "(view_planner.plan_anchor_views); the marked pose itself is held out so its before / after can be scored")
    ap.add_argument("--error-probe-minutes", type=float, default=6.0,
                    help="wall-clock budget for the error pass (cheap score and probes)")
    return ap.parse_args(argv)


# ---------------------------------------------------------------- scene geometry

def visible_mesh_objects():
    return [o for o in bpy.context.scene.objects
            if o.type in {"MESH", "CURVE", "SURFACE", "META", "FONT"}
            and o.visible_get() and not o.hide_render]


def gather_triangles(depsgraph, max_tris=3_000_000):
    """World-space triangles (with a crude per-material colour) of everything renderable."""
    tris = []
    for inst in depsgraph.object_instances:
        ob = inst.object
        if ob.type not in {"MESH", "CURVE", "SURFACE", "META", "FONT"}:
            continue
        orig = ob.original
        if getattr(orig, "hide_render", False):
            continue
        try:
            me = ob.to_mesh()
        except Exception:
            continue
        if me is None:
            continue
        mw = inst.matrix_world.copy()
        me.calc_loop_triangles()
        cols = []
        for slot in ob.material_slots:
            cols.append(material_colour(slot.material))
        verts = [mw @ v.co for v in me.vertices]
        for lt in me.loop_triangles:
            a, b, c = (verts[i] for i in lt.vertices)
            col = cols[lt.material_index] if lt.material_index < len(cols) else (0.5, 0.5, 0.5)
            tris.append((a, b, c, col))
            if len(tris) >= max_tris:
                break
        ob.to_mesh_clear()
        if len(tris) >= max_tris:
            break
    return tris


def subject_seeds(depsgraph, target, depth, n, seed):
    """Sample the entire scene plus two local scales, retaining per-face colours."""
    import view_planner as vp
    palette = [(0.5, 0.5, 0.5)]
    materials = []

    def collect(ob, me, count):
        start = len(palette)
        palette.extend(material_colour(slot.material) for slot in ob.material_slots)
        indices = np.empty(count, np.int32)
        me.loop_triangles.foreach_get("material_index", indices)
        materials.append(np.where(indices < len(ob.material_slots), indices + start, 0))

    V, T, _, _names = vp.scene_mesh(depsgraph, max_tris=None, on_mesh=collect)
    colors = np.concatenate(materials)
    rng = np.random.default_rng(seed)
    result = []
    for scale, count in ((1, n // 2), (5, n // 3)):
        a, b, c, ids = vp.local_triangles(V, T, colors, np.array(target), scale * depth, scale * depth / 5)
        pts, _, tri = vp.sample_triangles(a, b, c, count, rng)
        result.extend((Vector(p), palette[i]) for p, i in zip(pts, ids[tri]))
        del a, b, c, ids
    pts, _, tri = vp.sample_triangles(V[T[:, 0]], V[T[:, 1]], V[T[:, 2]], n - len(result), rng)
    result.extend((Vector(p), palette[i]) for p, i in zip(pts, colors[tri]))
    rng.shuffle(result)
    return result, len(T)


def material_colour(mat):
    if mat is None:
        return (0.6, 0.6, 0.6)
    try:
        if mat.use_nodes and mat.node_tree:
            for n in mat.node_tree.nodes:
                if n.type == "BSDF_PRINCIPLED":
                    inp = n.inputs.get("Base Color")
                    if inp is not None and not inp.is_linked:
                        c = inp.default_value
                        return (c[0], c[1], c[2])
                if n.type == "EMISSION":
                    c = n.inputs["Color"].default_value
                    return (c[0], c[1], c[2])
        c = mat.diffuse_color
        return (c[0], c[1], c[2])
    except Exception:
        return (0.6, 0.6, 0.6)


def importance_seeds(sm, surf, n, seed):
    """Seed points for the importance planner: 70 % drawn by importance from the V ray-hit patches (jittered within
    the patch plane, coloured by their object's material), 30 % the area samples of `surf`."""
    rng = np.random.default_rng([int(seed), 31337])
    pa = sm.patches
    n_imp = int(round(0.7 * n))
    pick = rng.choice(len(pa), size=n_imp, p=pa.weight / pa.weight.sum())
    P, N = pa.P[pick], pa.N[pick]
    j = rng.normal(0, 0.5 * sm.patch_cell, (n_imp, 3))
    P = P + (j - np.sum(j * N, axis=1)[:, None] * N)
    cols = {}
    out = []
    for p, ti in zip(P, pa.tri[pick]):
        nm = sm.names[int(sm.owner[ti])]
        if nm not in cols:
            ob = bpy.data.objects.get(nm)
            cols[nm] = material_colour(ob.material_slots[0].material) if ob is not None and ob.material_slots else (0.6, 0.6, 0.6)
        out.append((Vector(p.tolist()), cols[nm]))
    return out + surf[:n - n_imp]


def lin_to_srgb(x):
    x = max(0.0, min(1.0, x))
    return 12.92 * x if x <= 0.0031308 else 1.055 * (x ** (1 / 2.4)) - 0.055


def sample_surface(tris, n, rng):
    areas = [((b - a).cross(c - a)).length * 0.5 for a, b, c, _ in tris]
    total = sum(areas)
    if total <= 0:
        return []
    # cumulative distribution sampling
    cum, acc = [], 0.0
    for ar in areas:
        acc += ar
        cum.append(acc)
    import bisect
    pts = []
    for _ in range(n):
        r = rng.random() * total
        i = min(bisect.bisect_left(cum, r), len(tris) - 1)
        a, b, c, col = tris[i]
        u, v = rng.random(), rng.random()
        if u + v > 1:
            u, v = 1 - u, 1 - v
        p = a + (b - a) * u + (c - a) * v
        pts.append((p, col))
    return pts


def robust_bounds(points, lo=0.02, hi=0.98):
    xs = sorted(p[0] for p, _ in points)
    ys = sorted(p[1] for p, _ in points)
    zs = sorted(p[2] for p, _ in points)
    n = len(xs)
    i0, i1 = int(lo * (n - 1)), int(hi * (n - 1))
    mn = Vector((xs[i0], ys[i0], zs[i0]))
    mx = Vector((xs[i1], ys[i1], zs[i1]))
    return mn, mx


# ---------------------------------------------------------------- cameras

def look_at_matrix(loc, target, roll_up=Vector((0, 0, 1))):
    fwd = (target - loc).normalized()
    if abs(fwd.dot(roll_up)) > 0.999:
        roll_up = Vector((0, 1, 0))
    rot = fwd.to_track_quat("-Z", "Y").to_matrix().to_4x4()
    m = Matrix.Translation(loc) @ rot
    return m


def fibonacci_dirs(n, min_elev_deg=-15.0, max_elev_deg=80.0):
    dirs = []
    zmin = math.sin(math.radians(min_elev_deg))
    zmax = math.sin(math.radians(max_elev_deg))
    golden = math.pi * (3 - math.sqrt(5))
    for i in range(n):
        z = zmin + (zmax - zmin) * (i + 0.5) / n
        r = math.sqrt(max(0.0, 1 - z * z))
        th = golden * i
        dirs.append(Vector((r * math.cos(th), r * math.sin(th), z)))
    return dirs


def ray_dist(scene, depsgraph, origin, direction, maxd=1e6):
    hit, loc, normal, _i, _o, _m = scene.ray_cast(depsgraph, origin, direction, distance=maxd)
    if not hit:
        return None, None
    return (loc - origin).length, normal


def is_clear(scene, depsgraph, p, clearance):
    """Not inside a solid and at least `clearance` from any surface (14 probe rays)."""
    probes = [Vector(d) for d in [(1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1)]]
    probes += [Vector((x, y, z)).normalized() for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)]
    backface = 0
    for d in probes:
        dist, normal = ray_dist(scene, depsgraph, p, d)
        if dist is None:
            continue
        if dist < clearance:
            return False
        if normal is not None and normal.dot(d) > 0:
            backface += 1
    return backface <= 3


def hero_camera():
    cam = bpy.context.scene.camera
    if cam is None or cam.type != "CAMERA" or cam.data.type not in ("PERSP", "ORTHO"):
        return None
    return cam


def effective_hfov(cam_data, res):
    """Horizontal FOV of a camera rendered at res x res (sensor fit honoured)."""
    # For a square render, AUTO/HORIZONTAL/VERTICAL all map the fitted sensor size to the
    # image width, so fov = 2 atan(sensor/2 / lens) with the fitted sensor size.
    if cam_data.sensor_fit == "VERTICAL":
        sensor = cam_data.sensor_height
    else:
        sensor = cam_data.sensor_width
    return 2 * math.atan(sensor / 2.0 / cam_data.lens)


# ---------------------------------------------------------------- COLMAP

def colmap_pose(cam_world):
    """Blender camera->world matrix to COLMAP (qvec, tvec) world->camera.

    Blender camera: +X right, +Y up, looks down -Z.  COLMAP: +X right, +Y down, looks down +Z.
    """
    R_c2w = cam_world.to_3x3().normalized()
    C = cam_world.to_translation()
    flip = Matrix(((1, 0, 0), (0, -1, 0), (0, 0, -1)))
    R_w2c = flip @ R_c2w.transposed()
    t = -(R_w2c @ C)
    q = R_w2c.to_quaternion()
    if q.w < 0:
        q = -q
    return q, t, R_w2c


def colmap_project(R_w2c, t, fx, fy, cx, cy, P):
    pc = R_w2c @ P + t
    if pc.z <= 1e-6:
        return None
    return (fx * pc.x / pc.z + cx, fy * pc.y / pc.z + cy)


# ---------------------------------------------------------------- render config

def mute_volumes(scene):
    """no-volumes: remove fog, not surfaces. A material whose Volume output is linked loses that link
    (glass or water with absorption stays a surface); an object whose material has no Surface linked at all is
    pure fog, so it is hidden from render instead (muting its volume would leave it opaque black). The world's
    volume is muted too. Returns {"fog_objects": n, "volume_links": n, "world": bool}."""
    out = {"fog_objects": 0, "volume_links": 0, "world": False}
    fog_mats = set()
    cut = set()
    for ob in scene.objects:
        for slot in getattr(ob, "material_slots", []):
            mat = slot.material
            nt = mat.node_tree if mat and mat.use_nodes else None
            if not nt:
                continue
            for nd in nt.nodes:
                if nd.type == "OUTPUT_MATERIAL" and nd.inputs["Volume"].is_linked:
                    if nd.inputs["Surface"].is_linked:
                        if (mat.name, nd.name) not in cut:
                            for link in list(nd.inputs["Volume"].links):
                                nt.links.remove(link)
                            cut.add((mat.name, nd.name))
                            out["volume_links"] += 1
                    else:
                        fog_mats.add(mat.name)
    for ob in scene.objects:
        if any(s.material and s.material.name in fog_mats for s in getattr(ob, "material_slots", [])):
            ob.hide_render = True
            out["fog_objects"] += 1
    world = scene.world
    if world and world.use_nodes:
        for nd in world.node_tree.nodes:
            if nd.type == "OUTPUT_WORLD" and nd.inputs["Volume"].is_linked:
                for link in list(nd.inputs["Volume"].links):
                    world.node_tree.links.remove(link)
                out["world"] = True
    return out


def hires_indices(plan_meta, first_planned, n_views, frac, res, hires_res):
    """Indices (into the full view list) rendered at hires_res: the top frac of all views by planner res_need,
    only views with a positive need. Planned views start at first_planned. {} without a need list."""
    need = (plan_meta or {}).get("res_need")
    if not need or frac <= 0 or hires_res <= res:
        return set()
    ranked = sorted(((n, first_planned + j) for j, n in enumerate(need) if n and n > 0), reverse=True)
    return {i for _n, i in ranked[:int(math.ceil(frac * n_views - 1e-9))]}


def configure_render(scene, res, samples, transparent=False, denoise=True):
    scene.render.engine = "CYCLES"
    scene.render.resolution_x = res
    scene.render.resolution_y = res
    scene.render.resolution_percentage = 100
    scene.render.pixel_aspect_x = 1.0
    scene.render.pixel_aspect_y = 1.0
    scene.render.film_transparent = bool(transparent)
    scene.render.use_motion_blur = False
    scene.render.use_persistent_data = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA" if transparent else "RGB"
    scene.cycles.samples = samples
    scene.cycles.use_denoising = bool(denoise)
    if hasattr(scene.cycles, "denoising_use_gpu"):
        # factory default runs OpenImageDenoise on the CPU: ~2 s of six busy cores per view while the GPU idles
        # (profiled 2026-11-28: 2.98 -> 0.72 s per 768 px view on the engine scene, 5.8 -> 3.5 s on night-market)
        scene.cycles.denoising_use_gpu = True
    scene.cycles.use_adaptive_sampling = True
    backend = None
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        for b in ("OPTIX", "CUDA", "HIP"):
            try:
                prefs.compute_device_type = b
                prefs.get_devices()
                gpus = [d for d in prefs.devices if d.type == b]
                if gpus:
                    for d in prefs.devices:
                        d.use = d.type == b
                    scene.cycles.device = "GPU"
                    backend = b
                    break
            except Exception:
                continue
    except Exception:
        pass
    if backend is None:
        scene.cycles.device = "CPU"
    return backend or "CPU"


# ---------------------------------------------------------------- resume

# ---------------------------------------------------------------- extend

def load_extend_base(a, views):
    """--extend: the finished set's views (views.json "views"). Only the coverage planner can plan around them, only
    without hires views, and the set must start with the live hero camera (same scene) when the scene has one."""
    if not a.planner.startswith("coverage"):
        raise SystemExit("--extend needs the coverage planner (got %r)" % a.planner)
    if a.hires_frac > 0:
        raise SystemExit("--extend does not support --hires-frac")
    with open(a.extend) as f:
        data = json.load(f)
    if data.get("sky_shells", []) != getattr(a, "sky_shells", []):
        raise SystemExit("--extend: sky geometry changed. Rebuild the base splat first.")
    base = data["views"]
    if len(base) > a.views:
        raise SystemExit("--extend: the base set already has %d views (asked for %d)" % (len(base), a.views))
    base_res = data.get("res", a.res)
    if any(v.get("res", base_res) != base_res for v in base):
        raise SystemExit("--extend: the base set has views at several resolutions (hires views)")
    # Poses (matrix, FOV, shift) stay verbatim; the intrinsics in pixels are those of the base resolution, so a set
    # rendered again at another resolution recomputes them (and its images, whose keys change with it).
    a.extend_same_res = base_res == a.res
    has_hero = bool(views) and views[0][0] == "hero"
    if has_hero != (bool(base) and base[0]["kind"] == "hero"):
        raise SystemExit("--extend: hero camera present in one of the scene and the base set but not the other")
    if has_hero:
        live, old = views[0][1], Matrix(base[0]["matrix_world"])
        err = max(abs(live[r][c] - old[r][c]) for r in range(4) for c in range(4))
        if err > 1e-4 * max(1.0, live.to_translation().length):
            raise SystemExit("--extend: the base set's hero view is not this scene's hero camera (off by %.3g)" % err)
    return base


class ErrorProber:
    """Low-res Cycles renders of candidate cameras for the error-driven planner (render(mw, hfov, size) ->
    premultiplied rgb, alpha as numpy arrays, rows top-down). Same film, frame and denoiser as the training renders, at
    --error-probe-res / --error-probe-samples; close() removes its camera and file. The main render settings are
    applied again after planning (configure_render), so probing changes nothing for the real views."""

    def __init__(self, scene, a, hero, scene_radius):
        self.scene, self.a = scene, a
        self.cam = bpy.data.objects.new("SPLAT_ErrorProbe", bpy.data.cameras.new("SPLAT_ErrorProbe"))
        scene.collection.objects.link(self.cam)
        self.cam.data.sensor_fit = "HORIZONTAL"
        self.cam.data.sensor_width = 36.0
        self.cam.data.clip_start = hero.data.clip_start if hero is not None else 0.01
        self.cam.data.clip_end = max(hero.data.clip_end if hero is not None else 0.0, scene_radius * 50, 1000.0)
        self.prev = scene.camera
        scene.camera = self.cam
        self.path = os.path.join(a.out, "error_probe.partial.png")
        if os.path.exists(self.path):  # left by a probe that was killed mid-render
            os.remove(self.path)
        self.res = None
        self.closed = False

    def render(self, mw, hfov, size):
        import numpy as np
        if self.res != size:
            configure_render(self.scene, size, self.a.error_probe_samples, self.a.transparent,
                             denoise=not self.a.no_denoise)
            self.res = size
        self.cam.matrix_world = mw
        self.cam.data.lens = 18.0 / math.tan(hfov / 2.0)
        self.cam.data.shift_x = self.cam.data.shift_y = 0.0
        self.scene.render.filepath = self.path
        bpy.ops.render.render(write_still=True)
        img = bpy.data.images.load(self.path, check_existing=False)
        try:
            w, h = img.size
            buf = np.empty(len(img.pixels), np.float32)
            img.pixels.foreach_get(buf)  # 8-bit PNG: the stored sRGB bytes / 255, straight alpha, rows bottom-up
            px = buf.reshape(h, w, img.channels)[::-1]
        finally:
            bpy.data.images.remove(img)
        al = px[..., 3].astype(np.float64) if img_has_alpha(px) and self.a.transparent else np.ones((h, w))
        return px[..., :3].astype(np.float64) * al[..., None], al

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.scene.camera = self.prev
        bpy.data.objects.remove(self.cam, do_unlink=True)
        if os.path.exists(self.path):
            os.remove(self.path)


def error_cache_key(a):
    """Identity of one error-driven pass: the finished set, its model (size + mtime), the target and the pass
    settings. A resumed views stage with the same key reuses the saved picks instead of probing again."""
    import hashlib
    h = hashlib.sha256()
    with open(a.extend, "rb") as f:
        h.update(f.read())
    st = os.stat(a.error_from)
    h.update(json.dumps([st.st_size, st.st_mtime_ns, a.views, a.res, a.planner, a.error_frac, a.error_probes,
                         a.error_probe_res, a.error_probe_samples, a.error_probe_minutes]).encode())
    if a.anchors:  # the anchors take their share first, so the error pass sees a different remainder
        with open(a.anchors, "rb") as f:
            h.update(f.read())
    return h.hexdigest()[:16]


def img_has_alpha(px):
    return px.ndim == 3 and px.shape[2] == 4


# ---------------------------------------------------------------- main

def heldout_names(view_meta, every):
    """The views kept out of training: every operator-marked pose (kind "anchor": scored before / after, never trained),
    plus every `every`th other view (not the hero, not a marked pose's neighbours). When that leaves only marked poses,
    one ordinary trained view is held out too, so the splat's quality gate never rests on the weak views alone."""
    held = [vm["name"] for j, vm in enumerate(view_meta)
            if vm["kind"] == "anchor" or (every > 0 and vm["kind"] not in ("hero", "anchor_nb") and j % every == 0)]
    kinds = {vm["name"]: vm["kind"] for vm in view_meta}
    if held and all(kinds[n] == "anchor" for n in held):
        pool = [vm for vm in view_meta if vm["kind"] not in ("hero", "anchor", "anchor_nb")]
        if pool:
            held.append(pool[len(pool) // 2]["name"])
    return held


def main():
    a = parse_args()
    rng = random.Random(a.seed)
    os.makedirs(os.path.join(a.out, "images"), exist_ok=True)
    os.makedirs(os.path.join(a.out, "sparse", "0"), exist_ok=True)
    scene = bpy.context.scene
    if a.frame is not None:
        scene.frame_set(a.frame)  # simulations / animation evaluated at the hero's frame for every view
    from sky_shell import sky_shells
    shells = sky_shells(scene) if a.transparent else []
    a.sky_shells = sorted(o.name for o in shells)
    if shells:
        print("[splat] sky geometry reserved for panorama:", a.sky_shells, flush=True)
        for obj in shells:
            obj.hide_viewport = True  # omit from planning, ray casts and COLMAP seeds
            obj.visible_camera = False  # keep Cycles lighting and reflections
        bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    t0 = time.time()

    hero = None if a.no_hero else hero_camera()
    depth = 0.0
    if a.planner and a.planner.partition(",")[0] == "coverage":
        import view_planner
        depth = view_planner.parse_opts(a.planner.partition(",")[2])["subject_depth"]
    if depth:
        if hero is None:
            raise SystemExit("subject_depth requires a hero camera")
        axis = (hero.matrix_world.to_3x3() @ Vector((0, 0, -1))).normalized()
        target = hero.matrix_world.to_translation() + axis * depth
        surf, ntris = subject_seeds(depsgraph, target, depth, a.points, a.seed)
    else:
        tris = gather_triangles(depsgraph)
        surf = sample_surface(tris, a.points, rng)
        ntris = len(tris)
        del tris
    if not surf:
        raise SystemExit("no renderable geometry")
    mn, mx = robust_bounds(surf)
    center = (mn + mx) / 2
    radius = max((mx - mn).length / 2, 0.25)
    scene_radius, scene_center = radius, center  # the importance planner narrows center/radius to the subject (I7)
    print("[splat] tris=%d robust bounds %s..%s r=%.2f" % (ntris, tuple(mn), tuple(mx), radius))

    W = H = a.res
    mix = {}
    for kv in a.mix.split(","):
        k, v = kv.split("=")
        mix[k.strip()] = float(v)
    tot = sum(mix.values())

    views = []  # (kind, cam_world 4x4, hfov)
    n_rest = a.views - (1 if hero is not None else 0)
    counts = {k: int(round(n_rest * v / tot)) for k, v in mix.items()}
    if a.planner:
        counts = {}  # coverage-driven selection (view_planner.py) below; the fixed samplers add nothing

    # hero target: first surface hit along the hero's view axis
    hero_target, hero_dist = center, (center - (hero.matrix_world.to_translation() if hero else center)).length
    hero_hfov = None
    plan_hero = hero
    if hero is not None:
        hpos = hero.matrix_world.to_translation()
        hfwd = (hero.matrix_world.to_3x3() @ Vector((0, 0, -1))).normalized()
        d, _n = ray_dist(scene, depsgraph, hpos, hfwd)
        hero_dist = depth or (d if d is not None else (center - hpos).length)
        hero_target = hpos + hfwd * hero_dist
        if hero.data.type == "ORTHO":  # pinhole proxy: same position, FOV covering the ortho frame at the target
            hero_hfov = 2 * math.atan(hero.data.ortho_scale / 2.0 / hero_dist)
            plan_hero = bpy.data.objects.new("SPLAT_HeroProxy", bpy.data.cameras.new("SPLAT_HeroProxy"))
            scene.collection.objects.link(plan_hero)
            plan_hero.data.sensor_fit, plan_hero.data.sensor_width = "HORIZONTAL", 36.0
            plan_hero.data.lens = 18.0 / math.tan(hero_hfov / 2.0)
            plan_hero.data.clip_start, plan_hero.data.clip_end = hero.data.clip_start, hero.data.clip_end
            plan_hero.matrix_world = hero.matrix_world.copy()
        else:
            hero_hfov = effective_hfov(hero.data, a.res)
        views.append(("hero", hero.matrix_world.copy(), hero_hfov, hero.data.shift_x, hero.data.shift_y))
    sm = None
    base_views = load_extend_base(a, views) if a.extend else None
    if a.planner:
        import view_planner
        kw = {}
        if a.planner.split(",")[0] == "importance":
            import scene_model  # built once here and shared with the planner (no second build)
            _o, vspec = view_planner.parse_importance_opts(a.planner.partition(",")[2])
            sm = scene_model.SceneModel(scene, depsgraph, plan_hero, a.res, scene_model.parse_v_opts(vspec))
            sm.save_free_space(os.path.join(a.out, "free_space.npz"))
            kw["scene_model"] = sm
        if base_views is not None:
            kw["existing"] = [(v["kind"], Matrix(v["matrix_world"]), math.radians(v["hfov_deg"]))
                              for v in base_views if v["kind"] != "hero"]
        if a.anchors:
            if base_views is None:
                raise SystemExit("--anchors needs --extend (it adds views to a finished set)")
            with open(a.anchors) as f:
                kw["anchors"] = json.load(f)
        if a.error_from:
            if base_views is None:
                raise SystemExit("--error-from needs --extend (it adds views to a finished set)")
            spl, failed = view_planner.load_error_splats(a.error_from)
            prober = None
            if spl is not None and not a.dry_run and a.error_probes > 0:
                prober = ErrorProber(scene, a, hero, scene_radius)
            kw["error"] = {"splats": spl, "failed": failed, "frac": a.error_frac, "probe": prober,
                           "probes": a.error_probes, "probe_res": a.error_probe_res,
                           "probe_samples": a.error_probe_samples, "probe_minutes": a.error_probe_minutes,
                           "cache": None if a.dry_run else os.path.join(a.out, "error_picks.json"),
                           "cache_key": error_cache_key(a)}
        planned, plan_meta = view_planner.plan(scene, depsgraph, plan_hero, a.views, a.res, a.planner, a.out, **kw)
        if a.transparent and not a.dry_run:
            from plan_quality import check_coverage
            check_coverage(plan_meta)

    # orbit shell
    k_lo, k_hi = (float(x) for x in a.orbit_k.split(","))
    e_lo, e_hi = (float(x) for x in a.orbit_elev.split(","))
    o_center, o_radius = center, radius
    if a.orbit_center == "hero" and hero is not None:
        o_center, o_radius = hero_target, hero_dist
    for dvec in fibonacci_dirs(counts.get("orbit", 0), e_lo, e_hi):
        for _try in range(12):  # keep orbit cameras out of trees/walls
            dist = o_radius * rng.uniform(k_lo, k_hi)
            loc = o_center + dvec * dist
            if is_clear(scene, depsgraph, loc, 0.02 * o_radius):
                break
        tgt = o_center + Vector((rng.gauss(0, 0.15), rng.gauss(0, 0.15), rng.gauss(0, 0.1))) * o_radius
        views.append(("orbit", look_at_matrix(loc, tgt), math.radians(rng.uniform(40, 55)), 0.0, 0.0))

    # hero neighbourhood
    if hero is not None:
        hpos = hero.matrix_world.to_translation()
        hfov = hero_hfov
        n_h, tries = counts.get("hero", 0), 0
        while n_h > 0 and tries < 5000:
            tries += 1
            off = Vector((rng.gauss(0, 1), rng.gauss(0, 1), rng.gauss(0, 0.6))) * (0.25 * hero_dist)
            loc = hpos + off
            if not is_clear(scene, depsgraph, loc, 0.03 * hero_dist):
                continue
            tgt = hero_target + Vector((rng.gauss(0, 1), rng.gauss(0, 1), rng.gauss(0, 0.5))) * (0.2 * hero_dist)
            fov = min(math.radians(80), hfov * rng.uniform(0.85, 1.35))
            views.append(("hero_nb", look_at_matrix(loc, tgt), fov, 0.0, 0.0))
            n_h -= 1

    # interior wander
    n_i, tries = counts.get("interior", 0), 0
    span = mx - mn
    while n_i > 0 and tries < 20000:
        tries += 1
        loc = Vector((mn.x + span.x * rng.uniform(0.08, 0.92),
                      mn.y + span.y * rng.uniform(0.08, 0.92),
                      mn.z + span.z * rng.uniform(0.15, 0.7)))
        if not is_clear(scene, depsgraph, loc, 0.04 * radius):
            continue
        yaw = rng.uniform(0, 2 * math.pi)
        pitch = math.radians(rng.uniform(-25, 15))
        d = Vector((math.cos(yaw) * math.cos(pitch), math.sin(yaw) * math.cos(pitch), math.sin(pitch)))
        views.append(("interior", look_at_matrix(loc, loc + d), math.radians(rng.uniform(55, 75)), 0.0, 0.0))
        n_i -= 1

    if base_views is not None:  # the finished set's views exactly as rendered (hero included), then the new ones
        views = [(v["kind"], Matrix(v["matrix_world"]), math.radians(v["hfov_deg"]), v["shift"][0], v["shift"][1])
                 for v in base_views]
    first_planned = len(views)
    if a.planner:
        views += planned
    n_anchor = ((plan_meta.get("anchors") or {}).get("n") or 0) if a.planner else 0
    anchor_order = (plan_meta.get("anchors") or {}).get("order") or [] if a.planner else []
    n_error = ((plan_meta.get("error") or {}).get("n") or 0) if a.planner else 0
    hires = hires_indices(plan_meta if a.planner else None, first_planned, len(views), a.hires_frac, a.res, a.hires_res)
    if a.hires_frac > 0 and not hires:
        print("[splat] WARNING --hires-frac: the planner gave no res_need (importance planner only); all views at %d" % a.res)
    view_res = [a.hires_res if i in hires else a.res for i in range(len(views))]
    if sm is not None:  # importance planner: center/radius/bounds become the importance box; the whole scene is scene_*
        c_, r_, (lo_, hi_), _info = sm.subject_box()
        sc_, sr_, (slo_, shi_) = sm.scene_box()
        center, radius, mn, mx = Vector(c_.tolist()), float(r_), Vector(lo_.tolist()), Vector(hi_.tolist())
        scene_center, scene_radius = Vector([float(x) for x in sc_]), float(sr_)
        scene_bounds = (Vector([float(x) for x in slo_]), Vector([float(x) for x in shi_]))
    else:
        scene_bounds = (mn, mx)
    seed_pts = importance_seeds(sm, surf, a.points, a.seed) if sm is not None else surf
    # ---- COLMAP model + validation
    # world_to_camera_view uses the scene's render size: make it the square output size first
    scene.render.resolution_x = scene.render.resolution_y = a.res
    scene.render.resolution_percentage = 100
    scene.render.pixel_aspect_x = scene.render.pixel_aspect_y = 1.0
    cam_lines, img_lines, view_meta = [], [], []
    val_pts = [p for p, _ in rng.sample(surf, min(400, len(surf)))]
    errs, checked = [], 0
    probe = bpy.data.objects.new("SPLAT_ProbeCam", bpy.data.cameras.new("SPLAT_ProbeCam"))
    scene.collection.objects.link(probe)
    for i, (kind, mw, hfov, sx, sy) in enumerate(views):
        W = H = view_res[i]  # one COLMAP camera per view, so a view may have its own size
        fx = fy = (W / 2.0) / math.tan(hfov / 2.0)
        cx = W / 2.0 - sx * W
        cy = H / 2.0 + sy * H
        base = base_views[i] if base_views is not None and i < len(base_views) else None
        if base is not None and a.extend_same_res:  # verbatim: a round trip must not change a finished view's key
            fx, fy, cx, cy = base["fx"], base["fy"], base["cx"], base["cy"]
        cam_lines.append("%d PINHOLE %d %d %.6f %.6f %.6f %.6f" % (i + 1, W, H, fx, fy, cx, cy))
        q, t, R = colmap_pose(mw)
        name = "view_%04d.png" % i
        img_lines.append("%d %.9f %.9f %.9f %.9f %.9f %.9f %.9f %d %s\n" %
                         (i + 1, q.w, q.x, q.y, q.z, t.x, t.y, t.z, i + 1, name))
        view_meta.append({"name": name, "kind": kind, "group": kind, "matrix_world": [list(r) for r in mw],
                          "hfov_deg": math.degrees(hfov), "shift": [sx, sy],
                          "fx": fx, "fy": fy, "cx": cx, "cy": cy})
        if base is not None:
            view_meta[-1].update(matrix_world=base["matrix_world"], hfov_deg=base["hfov_deg"], shift=base["shift"])
        if W != a.res:
            view_meta[-1]["res"] = W
        if first_planned <= i < first_planned + n_anchor:
            view_meta[-1]["picked_by"] = "anchor"  # the operator marked this view weak (anchor id in "anchor")
            view_meta[-1]["anchor"] = anchor_order[i - first_planned]
        elif first_planned + n_anchor <= i < first_planned + n_anchor + n_error:
            view_meta[-1]["picked_by"] = "error"  # view_planner.choose_error_views: where the finished splat is weakest
        if sm is not None:
            view_meta[-1]["component"] = kind
        view_meta[-1]["pitch_deg"] = round(pitch_deg(mw), 2)
        view_meta[-1]["render_s"] = None  # filled when the view is rendered (cost model for 014)
        if base is not None and a.extend_same_res and base.get("render_s") is not None:
            view_meta[-1]["render_s"] = base["render_s"]  # rendered for the finished set; a re-render overwrites it
        # validate against Blender's own projection using a probe camera with these settings
        if i < 12 or i % 25 == 0:
            probe.matrix_world = mw
            probe.data.sensor_fit = "HORIZONTAL"
            probe.data.sensor_width = 36.0
            probe.data.lens = 18.0 / math.tan(hfov / 2.0)
            probe.data.shift_x, probe.data.shift_y = sx, sy
            bpy.context.view_layer.update()
            for P in val_pts:
                ndc = world_to_camera_view(scene, probe, P)
                uv = colmap_project(R, t, fx, fy, cx, cy, P)
                if ndc.z <= 0 or uv is None or not (0 <= ndc.x <= 1 and 0 <= ndc.y <= 1):
                    continue
                bu, bv = ndc.x * W, (1 - ndc.y) * H
                errs.append(math.hypot(bu - uv[0], bv - uv[1]))
            checked += 1
    bpy.data.objects.remove(probe, do_unlink=True)
    val = {"views_checked": checked, "points_projected": len(errs),
           "max_px_err": max(errs) if errs else None,
           "mean_px_err": sum(errs) / len(errs) if errs else None}
    print("[splat] validation", val)
    if errs and max(errs) > 0.5:
        raise SystemExit("pose validation failed: %s" % val)

    sp = os.path.join(a.out, "sparse", "0")
    with open(os.path.join(sp, "cameras.txt"), "w") as f:
        f.write("# Camera list: CAMERA_ID MODEL WIDTH HEIGHT PARAMS[]\n")
        f.write("\n".join(cam_lines) + "\n")
    with open(os.path.join(sp, "images.txt"), "w") as f:
        f.write("# IMAGE_ID QW QX QY QZ TX TY TZ CAMERA_ID NAME / POINTS2D\n")
        for ln in img_lines:
            f.write(ln)
            f.write("\n")  # empty POINTS2D line
    # seed points: surface samples (+ a sparse far shell for the background)
    with open(os.path.join(sp, "points3D.txt"), "w") as f:
        f.write("# POINT3D_ID X Y Z R G B ERROR TRACK[]\n")
        pid = 1
        for p, col in seed_pts:
            r, g, b = (int(255 * lin_to_srgb(c)) for c in col)
            f.write("%d %.5f %.5f %.5f %d %d %d 0\n" % (pid, p.x, p.y, p.z, r, g, b))
            pid += 1
        for dvec in ([] if a.transparent else fibonacci_dirs(8000, -30, 90)):  # no sky to seed on a clear film
            p = scene_center + dvec * scene_radius * 12
            f.write("%d %.5f %.5f %.5f 128 160 200 0\n" % (pid, p.x, p.y, p.z))
            pid += 1

    backend = configure_render(scene, a.res, a.samples, a.transparent, denoise=not a.no_denoise)
    n_hidden = mute_volumes(scene) if a.no_volumes and not a.dry_run else {}
    meta = {"scene": bpy.data.filepath, "res": a.res, "samples": a.samples, "backend": backend,
            "center": list(center), "radius": radius, "bounds": [list(mn), list(mx)],
            "hero_target": list(hero_target), "counts": {k: sum(1 for v in views if v[0] == k)
                                                          for k in dict.fromkeys(v[0] for v in views)},
            "frame": scene.frame_current, "transparent": bool(a.transparent),
            "heldout": heldout_names(view_meta, a.heldout_every),
            "validation": val, "views": view_meta, "setup_s": time.time() - t0}
    if a.planner:
        meta["plan"] = plan_meta
    if shells:
        meta["sky_shells"] = a.sky_shells
    if base_views is not None:
        meta["extended_from"] = {"views": len(base_views), "source": os.path.basename(a.extend)}
    knob_meta = {}
    if a.no_denoise:
        knob_meta["denoise"] = False
    if a.hires_frac > 0:
        knob_meta["hires"] = {"frac": a.hires_frac, "res": a.hires_res, "n": len(hires)}
    if a.no_volumes:
        knob_meta["volumes"] = n_hidden
    if knob_meta:
        meta["render_knobs"] = knob_meta
    if sm is not None:
        meta.update({"scene_center": list(scene_center), "scene_radius": scene_radius,
                     "scene_bounds": [list(scene_bounds[0]), list(scene_bounds[1])]})
        sm_meta = sm.meta()  # subject (method always present: the site treats its absence as a legacy file)
        meta.update({"subject": sm_meta["subject"], "scene_model": sm_meta["scene_model"],
                     "viewer_dist": sm_meta["viewer_dist"]})

    # ---- render
    if not a.dry_run:
        rc = bpy.data.objects.new("SPLAT_RenderCam", bpy.data.cameras.new("SPLAT_RenderCam"))
        scene.collection.objects.link(rc)
        rc.data.sensor_fit = "HORIZONTAL"
        rc.data.sensor_width = 36.0
        rc.data.clip_start = 0.01
        rc.data.clip_end = 100000
        if hero is not None:
            rc.data.clip_start = hero.data.clip_start
            rc.data.clip_end = max(hero.data.clip_end, scene_radius * 50)
        scene.camera = rc
        t1 = time.time()
        kept, reused = prepare_resume(a, view_meta, os.path.join(a.out, "images"), scene.frame_current)
        rendered = 0
        for i, vm in enumerate(view_meta):
            png = os.path.join(a.out, "images", vm["name"])
            if vm["name"] in kept or vm["name"] in reused:
                continue
            rendered += 1
            t_v = time.time()
            rc.matrix_world = Matrix(vm["matrix_world"])
            rc.data.lens = 18.0 / math.tan(math.radians(vm["hfov_deg"]) / 2.0)
            rc.data.shift_x, rc.data.shift_y = vm["shift"]
            scene.render.resolution_x = scene.render.resolution_y = vm.get("res", a.res)
            tmp = png[:-4] + ".partial.png"  # rename on success: a killed render never leaves a torn PNG
            scene.render.filepath = tmp
            bpy.ops.render.render(write_still=True)
            os.replace(tmp, png)
            vm["render_s"] = round(time.time() - t_v, 3)
            if i % 10 == 0:
                print("[splat] rendered %d/%d  %.1fs" % (i + 1, len(view_meta), time.time() - t1), flush=True)
        meta["resumed_views"] = len(kept)
        if a.reuse_from:
            meta["reused_views"] = len(reused)
        meta["rendered_views"] = rendered
        meta["render_s"] = time.time() - t1
        meta["render_s_per_view"] = meta["render_s"] / max(1, rendered)  # per view actually rendered
    with open(os.path.join(a.out, "views.json"), "w") as f:
        json.dump(meta, f, indent=1)
    print("[splat] done", json.dumps({k: meta[k] for k in ("counts", "validation", "backend")}))


if __name__ != "render_views":  # runs as a script (--python, runpy checks); `import render_views` only loads the helpers
    main()
