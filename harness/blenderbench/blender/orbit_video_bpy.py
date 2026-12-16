# User intent: render a standardized 360° camera-orbit of a run's subject from
# inside an isolated background Blender, so every framing/camera decision is the
# Task-1 orbit_math logic (unit-tested) and this script stays a thin bpy shim.
# The source scene.blend is opened read-only and NEVER saved.
"""Runs INSIDE Blender, after opening a source ``scene.blend``::

    blender --factory-startup --background scene.blend \
      --python orbit_video_bpy.py -- \
      --work-dir <run>/.orbit-work --report <run>/.orbit-work/orbit-video.tmp.json \
      --frames 60 --resolution 768 --samples 16 --margin 1.2 \
      --engine CYCLES --device GPU --compute-backend AUTO \
      [--neutral-lighting] [--final-frame N]

Writes frame_0001.png … frame_NNNN.png into the work dir plus a JSON report.
Subject bounds come from the evaluated dependency graph (modifiers, Geometry
Nodes, curves, text, collection instances all contribute); a fresh capture
camera is created (the submitted camera is never moved). All numeric framing is
delegated to the bundled ``orbit_math`` module.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
import traceback
from pathlib import Path

import bpy
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).parent))
import orbit_math  # noqa: E402  (bundled sibling; see header)


# Object types that carry renderable geometry (so cameras/lights/empties are
# excluded from framing bounds). Evaluated instances of these contribute.
GEOMETRY_TYPES = {
    "MESH", "CURVE", "SURFACE", "FONT", "META", "CURVES", "POINTCLOUD", "VOLUME",
}


def _log(message: str) -> None:
    print("[orbit-video] " + message, flush=True)


# --- render configuration (mirrors capture_bpy device handling) ----------

_RENDER = {"device": None, "backend": None, "denoiser": None}


def _cycles_cpu(scene, reason=None) -> None:
    scene.cycles.device = "CPU"
    _RENDER["device"] = "CPU"
    _RENDER["backend"] = None
    if reason:
        _log("cycles CPU: " + reason)


def _configure_cycles(scene, args) -> None:
    scene.cycles.samples = args.samples
    scene.cycles.use_denoising = True  # low-sample capture leans on the denoiser
    try:
        _RENDER["denoiser"] = str(scene.cycles.denoiser)
    except Exception:
        pass
    if args.device.upper() != "GPU":
        _cycles_cpu(scene, "CPU requested")
        return
    backend = args.compute_backend.upper()
    backends = ([backend] if backend != "AUTO"
                else ["OPTIX", "CUDA", "HIP", "METAL", "ONEAPI"])
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
    except Exception as exc:
        _cycles_cpu(scene, "prefs unavailable: %s" % type(exc).__name__)
        return
    for be in backends:
        try:
            prefs.compute_device_type = be
            prefs.get_devices()
            gpus = [d for d in prefs.devices
                    if str(getattr(d, "type", "")).upper() == be]
            for d in prefs.devices:
                d.use = str(getattr(d, "type", "")).upper() == be
            if not gpus:
                continue
            scene.cycles.device = "GPU"
            _RENDER["device"] = "GPU"
            _RENDER["backend"] = be
            return
        except Exception:
            continue
    _cycles_cpu(scene, "no compatible GPU")


def _configure_render(scene, args) -> None:
    scene.render.engine = args.engine
    scene.render.resolution_x = args.resolution
    scene.render.resolution_y = args.resolution
    scene.render.resolution_percentage = 100
    scene.render.pixel_aspect_x = 1.0
    scene.render.pixel_aspect_y = 1.0
    # Opaque output so the authored world shows through the non-alpha WebM.
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = "PNG"
    if args.engine == "CYCLES":
        _configure_cycles(scene, args)
    else:
        _RENDER["device"] = "ENGINE_DEFAULT"
        try:
            scene.eevee.taa_render_samples = args.samples
        except Exception:
            pass


def _render_to(scene, path: str) -> None:
    scene.render.filepath = path
    try:
        bpy.ops.render.render(write_still=True)
    except Exception:
        if scene.render.engine != "CYCLES" or _RENDER["device"] != "GPU":
            raise
        _cycles_cpu(scene, "GPU render failed")
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)


# --- subject bounds from the evaluated depsgraph -------------------------

def _instance_bounds(inst):
    """World-space AABB of one evaluated instance, or None if unusable."""
    obj = inst.object
    if obj is None or obj.type not in GEOMETRY_TYPES:
        return None
    original = getattr(obj, "original", obj)
    if getattr(original, "hide_render", False):
        return None
    name = original.name
    if name.startswith("BB_"):  # our own capture helpers, never the subject
        return None
    try:
        corners = [inst.matrix_world @ Vector(c) for c in obj.bound_box]
    except Exception:
        return None
    if not corners:
        return None
    mn = [min(c[i] for c in corners) for i in range(3)]
    mx = [max(c[i] for c in corners) for i in range(3)]
    bounds = ((mn[0], mn[1], mn[2]), (mx[0], mx[1], mx[2]))
    if not orbit_math.is_valid_bounds(bounds):
        return None
    return name, bounds


def _collect_subject(depsgraph):
    """Return (subject_bounds | None, excluded_names).

    Applies orbit_math's flat-dominant exclusion + fallback while recording
    which geometry was dropped from framing so the report can name it.
    """
    named = []
    seen = set()
    for inst in depsgraph.object_instances:
        result = _instance_bounds(inst)
        if result is None:
            continue
        name, bounds = result
        key = (name, bounds)
        if key in seen:
            continue
        seen.add(key)
        named.append((name, bounds))
    if not named:
        return None, []
    all_bounds = [b for _, b in named]
    scene_ext = orbit_math.horizontal_extent(
        orbit_math.box_size(orbit_math.union_box(all_bounds)))
    kept, excluded = [], []
    for name, bounds in named:
        if orbit_math.is_flat_dominant(orbit_math.box_size(bounds), scene_ext):
            excluded.append((name, bounds))
        else:
            kept.append((name, bounds))
    if not kept:  # everything looked like a floor: fall back to the full set
        kept, excluded = named, []
    subject = orbit_math.union_box([b for _, b in kept])
    return subject, [name for name, _ in excluded]


# --- camera construction -------------------------------------------------

def _finite_vec(v) -> bool:
    return all(math.isfinite(c) for c in v)


def _seed_from_camera(scene, center, radius):
    """Derive (azimuth, elevation, projection, lens spec) from the authored
    camera, or None when it is missing / panoramic / invalid / intersecting."""
    cam = scene.camera
    if cam is None or cam.type != "CAMERA":
        return None
    data = cam.data
    if data.type == "PANO":
        return None
    pos = cam.matrix_world.translation
    if not _finite_vec(pos):
        return None
    if (Vector(pos) - Vector(center)).length <= radius:  # camera inside subject
        return None
    azimuth, elevation = orbit_math.azimuth_elevation_from_position(
        (pos[0], pos[1], pos[2]), center)
    elevation = orbit_math.clamp_elevation(elevation)
    return azimuth, elevation, data


def _build_capture_camera(scene, seed):
    """Create a fresh, unconstrained capture camera. Returns (cam_obj,
    projection, source_flag). Never touches the submitted camera."""
    cam_data = bpy.data.cameras.new("BB_OrbitCam")
    cam = bpy.data.objects.new("BB_OrbitCam", cam_data)
    scene.collection.objects.link(cam)
    cam_data.shift_x = 0.0  # standardized orbit stays centered
    cam_data.shift_y = 0.0
    try:
        cam_data.dof.use_dof = False
    except Exception:
        pass
    if seed is None:
        cam_data.type = "PERSP"
        cam_data.lens = 50.0
        cam_data.sensor_fit = "AUTO"
        cam_data.sensor_width = 36.0
        return cam, "perspective", "fallback"
    _, _, src = seed
    if src.type == "ORTHO":
        cam_data.type = "ORTHO"
        return cam, "orthographic", "model-seeded"
    cam_data.type = "PERSP"
    cam_data.lens_unit = src.lens_unit
    cam_data.lens = src.lens
    cam_data.sensor_fit = src.sensor_fit
    cam_data.sensor_width = src.sensor_width
    cam_data.sensor_height = src.sensor_height
    return cam, "perspective", "model-seeded"


# --- neutral lighting rig (mirrors capture_bpy hero/turntable rig) -------

def _apply_neutral_rig(scene):
    """Hide authored lights and add the standardized BB_Sun. Returns a restore
    callable that removes the sun and unhides the authored lights."""
    sun_data = bpy.data.lights.new("BB_Sun", type="SUN")
    sun_data.energy = 3.0
    sun = bpy.data.objects.new("BB_Sun", sun_data)
    scene.collection.objects.link(sun)
    sun.rotation_euler = (math.radians(45.0), 0.0, math.radians(45.0))
    authored = [o for o in scene.objects if o.type == "LIGHT" and o is not sun]
    hidden = {o.name: o.hide_render for o in authored}
    for o in authored:
        o.hide_render = True

    def restore():
        for name, was in hidden.items():
            obj = bpy.data.objects.get(name)
            if obj is not None:
                obj.hide_render = was
        bpy.data.objects.remove(sun, do_unlink=True)

    return restore


# --- orbit render --------------------------------------------------------

def render_orbit(args) -> dict:
    started = time.monotonic()
    scene = bpy.context.scene
    report = {
        "schema_version": 1,
        "status": "running",
        "frames_expected": args.frames,
        "frames_rendered": 0,
        "resolution": args.resolution,
        "samples": args.samples,
        "engine": args.engine,
        "lighting": "authored",
        "blender_version": bpy.app.version_string,
        "final_frame": args.final_frame,
        "excluded": [],
        "error": None,
    }

    if args.final_frame is not None:
        scene.frame_set(int(args.final_frame))

    _configure_render(scene, args)

    depsgraph = bpy.context.evaluated_depsgraph_get()
    subject, excluded = _collect_subject(depsgraph)
    report["excluded"] = excluded
    if subject is None:
        report["status"] = "not_needed"
        report["duration_s"] = round(time.monotonic() - started, 3)
        return report

    center, radius = orbit_math.subject_center_radius(subject)
    report["subject_center"] = list(center)
    report["subject_radius"] = radius

    seed = _seed_from_camera(scene, center, radius)
    cam, projection, source = _build_capture_camera(scene, seed)
    scene.camera = cam
    report["camera"] = source
    report["projection"] = projection

    if seed is None:
        start_azimuth = 0.0
        elevation = math.radians(20.0)
    else:
        start_azimuth, elevation, _ = seed
    report["elevation_deg"] = round(math.degrees(elevation), 3)

    if projection == "orthographic":
        cam.data.ortho_scale = orbit_math.orthographic_fit_scale(
            radius, args.margin)
        distance = max(radius * 3.0, cam.data.ortho_scale)
        report["ortho_scale"] = cam.data.ortho_scale
    else:
        hfov, vfov = cam.data.angle_x, cam.data.angle_y
        distance = orbit_math.perspective_fit_distance(
            radius, hfov, vfov, args.margin)
        report["hfov_deg"] = round(math.degrees(hfov), 3)
        report["vfov_deg"] = round(math.degrees(vfov), 3)
    report["distance"] = distance

    # Clip planes scaled to the framing so tiny and huge submissions stay visible.
    cam.data.clip_start = max(radius * 1e-3, (distance - radius) * 0.25)
    cam.data.clip_end = (distance + radius) * 4.0

    if args.neutral_lighting:
        restore_lights = _apply_neutral_rig(scene)
        report["lighting"] = "neutral"
    else:
        restore_lights = None

    center_v = Vector(center)
    offsets = orbit_math.orbit_offsets(
        distance, args.frames, start_azimuth, elevation)
    work = Path(args.work_dir)
    work.mkdir(parents=True, exist_ok=True)
    done = 0
    try:
        for i, off in enumerate(offsets, 1):
            loc = center_v + Vector(off)
            cam.location = loc
            cam.rotation_euler = (center_v - loc).to_track_quat("-Z", "Y").to_euler()
            out = str(work / ("frame_%04d" % i))
            _render_to(scene, out)
            if Path(out + ".png").exists():
                done += 1
    finally:
        if restore_lights is not None:
            restore_lights()

    report["frames_rendered"] = done
    report["render_device"] = _RENDER["device"]
    report["compute_backend"] = _RENDER["backend"]
    report["denoiser"] = _RENDER["denoiser"]
    report["duration_s"] = round(time.monotonic() - started, 3)
    report["status"] = "ok" if done == args.frames else "failed"
    if report["status"] == "failed":
        report["error"] = "rendered %d/%d orbit frames" % (done, args.frames)
    return report


def _parse_args(argv) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work-dir", required=True)
    parser.add_argument("--report", required=True, type=Path)
    parser.add_argument("--frames", required=True, type=int)
    parser.add_argument("--resolution", required=True, type=int)
    parser.add_argument("--samples", required=True, type=int)
    parser.add_argument("--margin", required=True, type=float)
    parser.add_argument("--engine", default="CYCLES")
    parser.add_argument("--device", default="GPU")
    parser.add_argument("--compute-backend", default="AUTO")
    parser.add_argument("--neutral-lighting", action="store_true")
    parser.add_argument("--final-frame", type=int, default=None)
    return parser.parse_args(argv)


def main() -> int:
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    args = _parse_args(argv)
    try:
        report = render_orbit(args)
    except Exception as exc:
        report = {
            "schema_version": 1,
            "status": "failed",
            "error": str(exc),
            "traceback": traceback.format_exc(),
            "blender_version": bpy.app.version_string,
        }
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    _log("done: %s" % report.get("status"))
    return 0 if report.get("status") in {"ok", "not_needed"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
