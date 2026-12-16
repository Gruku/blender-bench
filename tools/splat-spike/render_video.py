# User intent: 4D-splat video spike - turn an animated run's scene.blend into a synchronized multi-view VIDEO dataset
# (the way 4D splats are trained from real camera rigs, but with perfect Blender cameras) and write it as an
# openftgs scene manifest, so a FreeTimeGS-style trainer can learn the whole motion, particles included.
"""Run inside Blender (headless):

    blender -b --factory-startup scene.blend --python render_video.py -- \
        --out DIR --frames 1-72 --cams 32 --res 1024 --samples 32 --layer fg [--heldout 2] [--dry-run]
    (--frames also takes mid:N, N frames centred in the scene range, e.g. for the probe job)

Per frame it places --cams training cameras around the moving subject (a Fibonacci shell whose azimuth turns by the
golden angle every frame, so the union over time covers cams x frames directions while every instant still has a
well-spread rig), plus --heldout extra cameras and the scene's own camera (both split "test": the hero camera at
every frame is the run's own animation, the like-for-like check). Cameras look at the moving subject's centre at
that frame; --wide-frac of them frame the subject plus its spray (instances) instead of the body alone.
--orbit 1 adds one held-out camera per frame that circles the movers once over the clip (split "test", id
f<frame>_orbit): a smooth path no training camera sits on, for the 4D job's side-by-side eval video.

--layer all  the whole scene, opaque film (one 4D model of everything).
--layer fg   only the movers are visible to the camera (others keep lighting, shadows on the movers and reflections
             via Cycles ray visibility); transparent film, straight alpha. Pair with a static splat of the bg blend.
--write-bg-blend PATH  save a copy with the movers removed from render (for the existing static splat job) and exit.
--movers A,B,...       override the automatic mover detection (objects whose evaluated bounds or instance counts change
                       over the range, plus everything parented under them).

Writes DIR/scene.json (ftgs-scene v1: OpenCV axes, world-to-camera, K in pixels, timestamp in seconds),
DIR/images/<frame>/<cam>.png, DIR/video_views.json (Blender poses, movers, per-frame subject bounds) and
DIR/validate.json (manifest projection vs Blender's own projection of mover vertices, in pixels).
--resume keeps images that already exist (a killed job restarts where it stopped).
"""
import argparse
import json
import math
import os
import random
import sys
import time

import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Matrix, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framespec import parse_frames  # noqa: E402
from render_views import colmap_pose, configure_render, effective_hfov, fibonacci_dirs, hero_camera, look_at_matrix  # noqa: E402

GOLDEN = math.pi * (3 - math.sqrt(5))


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--frames", default="", help="A-B[:step] or mid:N (N frames centred in the range); default the scene range")
    ap.add_argument("--cams", type=int, default=32)
    ap.add_argument("--heldout", type=int, default=2)
    ap.add_argument("--orbit", type=int, default=0, help="1 = one more held-out camera per frame on a smooth orbit around the movers (one turn over the clip), split test, for the eval video")
    ap.add_argument("--orbit-elev", type=float, default=15.0, help="the orbit camera's elevation, degrees")
    ap.add_argument("--res", type=int, default=1024)
    ap.add_argument("--samples", type=int, default=32)
    ap.add_argument("--layer", choices=["all", "fg"], default="fg")
    ap.add_argument("--hfov", type=float, default=45.0, help="training camera horizontal FOV, degrees")
    ap.add_argument("--margin", type=float, default=1.25, help="framing margin over the subject's bounding sphere")
    ap.add_argument("--wide-frac", type=float, default=0.25)
    ap.add_argument("--elev", default="-10,75")
    ap.add_argument("--movers", default="")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--write-bg-blend", default="")
    ap.add_argument("--cpu", action="store_true", help="force Cycles on the CPU (pipeline checks on a PC without a GPU budget)")
    return ap.parse_args(argv)


def frame_list(scene, spec):
    return parse_frames(spec, scene.frame_start, scene.frame_end)


def world_bounds(ob_eval):
    pts = [ob_eval.matrix_world @ Vector(c) for c in ob_eval.bound_box]
    return [min(p[i] for p in pts) for i in range(3)], [max(p[i] for p in pts) for i in range(3)]


def instance_points(depsgraph, names):
    out = []
    for inst in depsgraph.object_instances:
        if inst.is_instance and inst.parent and inst.parent.original.name in names:
            out.append(inst.matrix_world.translation.copy())
    return out


def detect_movers(scene, frames):
    """Objects whose evaluated world bounds or instance count change, plus their descendants."""
    cand = [o for o in scene.objects if not o.hide_render and o.type in {"MESH", "CURVES", "POINTCLOUD", "CURVE", "VOLUME"}]
    samples = sorted(set(frames[:: max(1, len(frames) // 7)] + [frames[-1]]))
    sig = {o.name: [] for o in cand}
    for f in samples:
        scene.frame_set(f)
        dg = bpy.context.evaluated_depsgraph_get()
        counts = {}
        for inst in dg.object_instances:
            if inst.is_instance and inst.parent:
                k = inst.parent.original.name
                counts[k] = counts.get(k, 0) + 1
        for o in cand:
            lo, hi = world_bounds(o.evaluated_get(dg))
            sig[o.name].append((tuple(round(v, 4) for v in lo + hi), counts.get(o.name, 0)))
    movers = {n for n, s in sig.items() if len(set(s)) > 1}
    grow = True
    while grow:
        grow = False
        for o in cand:
            if o.name not in movers and o.parent is not None and o.parent.name in movers:
                movers.add(o.name)
                grow = True
    return sorted(movers)


def subject_bounds(depsgraph, movers):
    """(core centre, core radius, wide centre, wide radius): core = movers' own geometry, wide = + their instances
    (2-98 % of instance positions, so a few far droplets do not shrink everything)."""
    los, his = [], []
    for n in movers:
        o = bpy.data.objects[n].evaluated_get(depsgraph)
        lo, hi = world_bounds(o)
        if hi[0] - lo[0] + hi[1] - lo[1] + hi[2] - lo[2] > 1e-6:
            los.append(lo)
            his.append(hi)
    lo = Vector([min(v[i] for v in los) for i in range(3)])
    hi = Vector([max(v[i] for v in his) for i in range(3)])
    core_c, core_r = (lo + hi) / 2, max((hi - lo).length / 2, 0.05)
    pts = instance_points(depsgraph, set(movers))
    if len(pts) >= 20:
        for i in range(3):
            vals = sorted(p[i] for p in pts)
            lo[i] = min(lo[i], vals[int(0.02 * (len(vals) - 1))])
            hi[i] = max(hi[i], vals[int(0.98 * (len(vals) - 1))])
    return core_c, core_r, (lo + hi) / 2, max((hi - lo).length / 2, core_r)


def orbit_track(scene, movers, frames):
    """{frame: (centre, radius)} for the orbit camera: the movers' core bounds at a few sample frames, linearly
    interpolated between them, so the orbit follows the subject smoothly (raw per-frame bounds would make it shake)."""
    samples = sorted(set(frames[:: max(1, len(frames) // 7)] + [frames[-1]]))
    keys = []
    for f in samples:
        scene.frame_set(f)
        c, r, _wc, _wr = subject_bounds(bpy.context.evaluated_depsgraph_get(), movers)
        keys.append((f, c.copy(), r))
    track = {}
    for f in frames:
        lo = max((k for k in keys if k[0] <= f), key=lambda k: k[0], default=keys[0])
        hi = min((k for k in keys if k[0] >= f), key=lambda k: k[0], default=keys[-1])
        w = 0.0 if hi[0] == lo[0] else (f - lo[0]) / (hi[0] - lo[0])
        track[f] = (lo[1].lerp(hi[1], w), lo[2] + (hi[2] - lo[2]) * w)
    return track


def orbit_matrix(centre, radius, hfov, margin, elev_deg, turn, start_az):
    """The orbit camera at 'turn' (0..1 of one full turn), starting at azimuth start_az (radians)."""
    az = start_az + 2 * math.pi * turn
    el = math.radians(elev_deg)
    d = Vector((math.cos(el) * math.cos(az), math.cos(el) * math.sin(az), math.sin(el)))
    return look_at_matrix(centre + d * (margin * radius / math.sin(hfov / 2)), centre)


def make_cam(scene, name):
    cam = bpy.data.objects.get(name) or bpy.data.objects.new(name, bpy.data.cameras.new(name))
    if cam.name not in scene.collection.objects:
        scene.collection.objects.link(cam)
    cam.data.sensor_fit = "HORIZONTAL"
    cam.data.sensor_width = 36.0
    cam.data.clip_start = 0.01
    cam.data.clip_end = 1000.0
    return cam


def opencv_entry(mw, hfov, res, shift=(0.0, 0.0)):
    _q, t, R = colmap_pose(mw)
    f = res / (2 * math.tan(hfov / 2))
    cx = res / 2 - shift[0] * res
    cy = res / 2 + shift[1] * res
    return {"width": res, "height": res, "model": "pinhole", "K": [[f, 0, cx], [0, f, cy], [0, 0, 1]],
            "world_to_camera": [[R[i][0], R[i][1], R[i][2], t[i]] for i in range(3)] + [[0, 0, 0, 1]]}


def project(entry, P):
    W = entry["world_to_camera"]
    pc = [sum(W[r][c] * P[c] for c in range(3)) + W[r][3] for r in range(3)]
    if pc[2] <= 1e-6:
        return None
    K = entry["K"]
    return K[0][0] * pc[0] / pc[2] + K[0][2], K[1][1] * pc[1] / pc[2] + K[1][2]


def place(cam, mw, fov, shift):
    cam.matrix_world = mw
    cam.data.lens = 18.0 / math.tan(fov / 2)
    cam.data.shift_x, cam.data.shift_y = shift


def main():
    a = parse_args()
    scene = bpy.context.scene
    frames = frame_list(scene, a.frames)
    fps = scene.render.fps / scene.render.fps_base
    movers = [m.strip() for m in a.movers.split(",") if m.strip()] or detect_movers(scene, frames)
    if not movers:
        raise SystemExit("nothing moves in frames %s-%s: use the static splat job" % (frames[0], frames[-1]))
    print("[video] movers (%d): %s" % (len(movers), ", ".join(movers)))

    if a.write_bg_blend:
        for n in movers:
            bpy.data.objects[n].hide_render = True
        os.makedirs(os.path.dirname(os.path.abspath(a.write_bg_blend)), exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(a.write_bg_blend), copy=True)
        print("[video] wrote", a.write_bg_blend)
        return

    os.makedirs(os.path.join(a.out, "images"), exist_ok=True)
    backend = configure_render(scene, a.res, a.samples, transparent=(a.layer == "fg"))
    if a.cpu:
        scene.cycles.device, backend = "CPU", "CPU"
        scene.cycles.denoising_use_gpu = False
    if a.layer == "fg":
        mset = set(movers)
        for o in scene.objects:
            if o.name not in mset and hasattr(o, "visible_camera"):
                o.visible_camera = False  # still lights, shadows and reflects onto the movers
    hero = hero_camera()
    rng = random.Random(a.seed)
    e_lo, e_hi = (float(x) for x in a.elev.split(","))
    base_dirs = fibonacci_dirs(a.cams, e_lo, e_hi)
    hfov = math.radians(a.hfov)
    orbit = None
    if a.orbit > 0:
        track = orbit_track(scene, movers, frames)
        start = 0.0
        if hero is not None:  # the orbit starts on the run's own view direction
            v = hero.matrix_world.translation - track[frames[0]][0]
            start = math.atan2(v.y, v.x)
        orbit = (track, start)
    cam = make_cam(scene, "VIDEO_Cam")
    scene.camera = cam
    manifest = {"format": "ftgs-scene", "version": 1, "time_unit": "s", "cameras": {}, "images": [],
                "metadata": {"source": "blender-bench", "producer": "render_video.py", "layer": a.layer, "fps": fps,
                             "alpha": a.layer == "fg", "subject": []}}
    meshes = [bpy.data.objects[n] for n in movers if bpy.data.objects[n].type == "MESH"]
    check_ob = max(meshes, key=lambda o: len(o.data.vertices)) if meshes else None
    views, check = [], []
    t_start, rendered = time.time(), 0
    for fi, f in enumerate(frames):
        scene.frame_set(f)
        dg = bpy.context.evaluated_depsgraph_get()
        core_c, core_r, wide_c, wide_r = subject_bounds(dg, movers)
        rot = Matrix.Rotation(GOLDEN * fi, 3, "Z")
        shots = []
        for k, d in enumerate(base_dirs):
            wide = rng.random() < a.wide_frac
            c, r = (wide_c, wide_r) if wide else (core_c, core_r)
            loc = c + (rot @ d) * (a.margin * r / math.sin(hfov / 2))
            shots.append(("c%02d" % k, look_at_matrix(loc, c), hfov, (0.0, 0.0), "train", "wide" if wide else "core"))
        for k in range(a.heldout):
            z = rng.uniform(math.sin(math.radians(e_lo)), math.sin(math.radians(e_hi)))
            th = rng.uniform(0, 2 * math.pi)
            d = Vector((math.sqrt(1 - z * z) * math.cos(th), math.sqrt(1 - z * z) * math.sin(th), z))
            loc = core_c + d * (a.margin * core_r / math.sin(hfov / 2))
            shots.append(("h%02d" % k, look_at_matrix(loc, core_c), hfov, (0.0, 0.0), "test", "heldout"))
        if orbit is not None:
            track, start = orbit
            o_c, o_r = track[f]
            turn = fi / max(1, len(frames))
            shots.append(("orbit", orbit_matrix(o_c, o_r, hfov, a.margin, a.orbit_elev, turn, start), hfov, (0.0, 0.0),
                          "test", "orbit"))
        if hero is not None and hero.data.type == "PERSP":
            shots.append(("hero", hero.matrix_world.copy(), effective_hfov(hero.data, a.res),
                          (hero.data.shift_x, hero.data.shift_y), "test", "hero"))
        fdir = os.path.join(a.out, "images", "%06d" % f)
        os.makedirs(fdir, exist_ok=True)
        for name, mw, fov, shift, split, kind in shots:
            cid = "f%06d_%s" % (f, name)
            entry = opencv_entry(mw, fov, a.res, shift)
            rel = "images/%06d/%s.png" % (f, name)
            manifest["cameras"][cid] = entry
            manifest["images"].append({"camera": cid, "timestamp": (f - frames[0]) / fps, "frame_index": f,
                                       "path": rel, "split": split})
            views.append({"id": cid, "frame": f, "kind": kind, "split": split, "matrix_world": [list(r) for r in mw],
                          "hfov_deg": math.degrees(fov)})
            if fi in (0, len(frames) // 2) and len(check) < 400:
                place(cam, mw, fov, shift)
                bpy.context.view_layer.update()
                ob = check_ob.evaluated_get(dg) if check_ob else None
                if ob is not None and len(ob.data.vertices):
                    for v in list(ob.data.vertices)[:: max(1, len(ob.data.vertices) // 20)]:
                        P = ob.matrix_world @ v.co
                        ndc = world_to_camera_view(scene, cam, P)
                        got = project(entry, P)
                        if ndc.z > 0 and got:
                            check.append(math.hypot(got[0] - ndc.x * a.res, got[1] - (1 - ndc.y) * a.res))
            if a.dry_run:
                continue
            path = os.path.join(a.out, rel)
            if a.resume and os.path.exists(path):
                continue
            place(cam, mw, fov, shift)
            scene.render.filepath = path[:-4] + ".tmp.png"
            bpy.ops.render.render(write_still=True)
            os.replace(path[:-4] + ".tmp.png", path)
            rendered += 1
        manifest["metadata"]["subject"].append({"frame": f, "core": [list(core_c), core_r], "wide": [list(wide_c), wide_r]})
        print("[video] frame %d (%d/%d) %d shots, %.1f s, %d rendered" % (f, fi + 1, len(frames), len(shots), time.time() - t_start, rendered))
    with open(os.path.join(a.out, "scene.json"), "w") as fh:
        json.dump(manifest, fh)
    with open(os.path.join(a.out, "video_views.json"), "w") as fh:
        json.dump({"movers": movers, "frames": frames, "fps": fps, "res": a.res, "samples": a.samples, "layer": a.layer,
                   "backend": backend, "views": views, "seconds": time.time() - t_start, "rendered": rendered}, fh)
    val = {"n": len(check), "max_px": max(check) if check else None, "mean_px": sum(check) / len(check) if check else None}
    with open(os.path.join(a.out, "validate.json"), "w") as fh:
        json.dump(val, fh)
    print("[video] %d images in manifest, %d rendered, projection check %s" % (len(manifest["images"]), rendered, val))
    if check and val["max_px"] > 0.5:
        raise SystemExit("manifest projection disagrees with Blender by %.2f px" % val["max_px"])


main()
