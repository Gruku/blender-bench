"""Runs INSIDE Blender. Pure bpy — no harness imports, so one-shot headless
mode can exec it verbatim. Reads a CAPTURE_PARAMS dict injected as a prepended
header by the harness:

    CAPTURE_PARAMS = {"renders_dir": str, "glb_path": str, "resolution": int,
                      "samples": int, "engine": str, "device": str,
                      "compute_backend": str, "turntable_frames": int,
                      "video_mode": bool, "anim_frames": int, "anim_fps": int,
                      "video_width": int, "video_height": int,
                      "video_samples": int,
                      "geonodes_mode": bool, "sweep_params": list[str],
                      "sweep_frames": int, "export_collection": str | None,
                      "export_glb": bool (absent = True)}

Writes renders/hero.png, renders/turn_0N.png, the scene.glb, and a
renders/capture_result.json sidecar recording which outputs succeeded and
whether the hero used the model's camera ("model") or a fallback ("fallback").

When export_glb is False (every task except deliverable: glb) no GLB is written.
When export_collection is set (tasks with deliverable: glb) scene.glb holds only
that collection when it has geometry, else the whole scene; the sidecar's
"glb_export" record says which (see the bundled glb_export.py).

When video_mode is True it additionally renders the frame range 1..anim_frames
to renders/anim/frame_0001.png … (per-frame loop, counted in the sidecar as
anim_frames_rendered) at video_width x video_height and video_samples (denoised),
then restores the still settings and holds the scene on the final frame.
The harness encodes those PNGs into renders/animation.webm with ffmpeg.

While those frames render, a few snapshots of everything that can move (motion_probe.py, bundled ahead of this
script) are compared: the sidecar's no_motion is True when nothing but a camera changes, camera_only when a camera
does move; both are null when there was no video or nothing to compare.

When geonodes_mode is True it (best-effort, never fatal) screenshots the first
GeometryNodes modifier's node tree to renders/nodetree.png and, for each name
in sweep_params, sweeps that group input over its range across sweep_frames
frames into renders/sweep_<slug>/frame_0001.png …, recording per-sweep counts
in the sidecar's "sweeps" list. The harness encodes each into a webm.
"""
import json
import math
import os

import bpy
from mathutils import Vector


def _visible_meshes():
    return [o for o in bpy.context.scene.objects
            if o.type == "MESH" and o.visible_get()]


def _scene_bbox():
    # Math lives in the bundled camera_sidecar.py (shared with `bench camera-sidecar`).
    center, radius = scene_bbox(_visible_meshes())  # noqa: F821
    return Vector(center), radius


def _make_camera(name, location, target):
    return make_track_camera(name, location, target)  # noqa: F821 - camera_sidecar.py


_RENDER_STATE = {
    "render_device": None,
    "compute_backend": None,
    "render_device_names": [],
    "device_fallback_reason": None,
    "denoiser": None,
}


def _cycles_cpu(reason=None):
    scene = bpy.context.scene
    scene.cycles.device = "CPU"
    _RENDER_STATE["render_device"] = "CPU"
    _RENDER_STATE["compute_backend"] = None
    _RENDER_STATE["render_device_names"] = []
    if reason:
        _RENDER_STATE["device_fallback_reason"] = reason


def _configure_cycles(p):
    scene = bpy.context.scene
    scene.cycles.samples = p["samples"]
    scene.cycles.use_denoising = True
    try:
        _RENDER_STATE["denoiser"] = str(scene.cycles.denoiser)
    except Exception:
        pass

    requested = str(p.get("device", "GPU")).upper()
    if requested != "GPU":
        _cycles_cpu("CPU explicitly requested")
        return

    requested_backend = str(p.get("compute_backend", "AUTO")).upper()
    backends = ([requested_backend] if requested_backend != "AUTO" else
                ["OPTIX", "CUDA", "HIP", "METAL", "ONEAPI"])
    failures = []
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
    except Exception as exc:
        _cycles_cpu("Cycles preferences unavailable: %s" % type(exc).__name__)
        return

    for backend in backends:
        try:
            prefs.compute_device_type = backend
            prefs.get_devices()
            gpu_devices = []
            for device in prefs.devices:
                is_gpu = str(getattr(device, "type", "")).upper() == backend
                device.use = is_gpu
                if is_gpu:
                    gpu_devices.append(device)
            if not gpu_devices:
                failures.append("%s:no-device" % backend)
                continue
            scene.cycles.device = "GPU"
            _RENDER_STATE["render_device"] = "GPU"
            _RENDER_STATE["compute_backend"] = backend
            _RENDER_STATE["render_device_names"] = [
                str(getattr(device, "name", backend)) for device in gpu_devices
            ]
            _RENDER_STATE["device_fallback_reason"] = None
            return
        except Exception as exc:
            failures.append("%s:%s" % (backend, type(exc).__name__))

    _cycles_cpu("No compatible GPU (%s)" % ", ".join(failures))


def _configure_render(p):
    scene = bpy.context.scene
    scene.render.engine = p["engine"]
    scene.render.resolution_x = p["resolution"]
    scene.render.resolution_y = p["resolution"]
    scene.render.resolution_percentage = 100
    scene.render.pixel_aspect_x = 1.0
    scene.render.pixel_aspect_y = 1.0
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = "PNG"
    if p["engine"] == "CYCLES":
        _configure_cycles(p)
    else:
        _RENDER_STATE["render_device"] = "ENGINE_DEFAULT"
        try:
            scene.eevee.taa_render_samples = p["samples"]
        except Exception:
            pass


def _render_to(path):
    scene = bpy.context.scene
    scene.render.filepath = path
    try:
        bpy.ops.render.render(write_still=True)
    except Exception as exc:
        if scene.render.engine != "CYCLES" or _RENDER_STATE["render_device"] != "GPU":
            raise
        backend = _RENDER_STATE["compute_backend"] or "GPU"
        _cycles_cpu("%s render failed: %s" % (backend, type(exc).__name__))
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)


def _render_animation(p, scene, renders_dir, motion_samples=None):
    """Render the task frame range to renders/anim/frame_0001.png … via a
    per-frame loop (survives partial failure, counts successes). Returns the
    number of frames written. Leaves the scene on the final frame so the hero,
    turntable, and GLB that follow all reflect the animation's end state.
    `motion_samples` (a list) collects motion_probe snapshots on a few frames of the loop."""
    frames = int(p.get("anim_frames", 0))
    if frames <= 0:
        return 0
    scene.frame_start = 1
    scene.frame_end = frames
    try:
        scene.render.fps = int(p.get("anim_fps", 24))
    except Exception:
        pass
    anim_dir = os.path.join(renders_dir, "anim")
    os.makedirs(anim_dir, exist_ok=True)
    still = _apply_video_quality(p, scene)
    done = 0
    probe_frames = set(motion_sample_frames(frames)) if motion_samples is not None else set()  # noqa: F821
    try:
        for f in range(1, frames + 1):
            scene.frame_set(f)
            if f in probe_frames:
                try:
                    motion_samples.append(motion_snapshot(  # noqa: F821
                        scene, bpy.data.materials, bpy.context.evaluated_depsgraph_get()))
                except Exception:
                    # A snapshot that failed proves nothing: it is recorded as such so the verdict can only be unknown, never "static".
                    motion_samples.append(motion_failed_snapshot())  # noqa: F821
            # write_still takes render.filepath literally + the format extension;
            # it does NOT substitute frame numbers, so we name each file ourselves.
            out = os.path.join(anim_dir, "frame_%04d" % f)
            try:
                _render_to(out)
                if os.path.exists(out + ".png"):
                    done += 1
            except Exception:
                # skip a bad frame; the harness records rendered<expected
                continue
    finally:
        _restore_still_quality(scene, still)
    scene.frame_set(frames)
    return done


def _apply_video_quality(p, scene):
    """Switch to the playback's widescreen preview settings; return the still
    settings for _restore_still_quality."""
    still = {"x": scene.render.resolution_x, "y": scene.render.resolution_y,
             "cycles": None, "eevee": None}
    scene.render.resolution_x = int(p.get("video_width", 1024))
    scene.render.resolution_y = int(p.get("video_height", 576))
    samples = int(p.get("video_samples", 32))
    if scene.render.engine == "CYCLES":
        still["cycles"] = scene.cycles.samples
        scene.cycles.samples = samples
        scene.cycles.use_denoising = True
    else:
        try:
            still["eevee"] = scene.eevee.taa_render_samples
            scene.eevee.taa_render_samples = samples
        except Exception:
            pass
    return still


def _restore_still_quality(scene, still):
    scene.render.resolution_x = still["x"]
    scene.render.resolution_y = still["y"]
    if still["cycles"] is not None:
        scene.cycles.samples = still["cycles"]
    if still["eevee"] is not None:
        try:
            scene.eevee.taa_render_samples = still["eevee"]
        except Exception:
            pass


def _slug(name):
    """Filesystem-safe slug; must match the harness's slug_param()."""
    s = "".join(c.lower() if (c.isalnum() and ord(c) < 128) else "_" for c in name)
    while "__" in s:
        s = s.replace("__", "_")
    return s.strip("_") or "param"


def _first_geonodes_modifier():
    """First (object, modifier) with a NODES modifier + node_group on a visible
    mesh, else (None, None)."""
    for o in _visible_meshes():
        for m in o.modifiers:
            if m.type == "NODES" and getattr(m, "node_group", None) is not None:
                return o, m
    return None, None


def _find_input_socket(mod, name):
    """Interface INPUT socket item named `name` on the modifier's node group."""
    ng = mod.node_group
    for item in ng.interface.items_tree:
        if (getattr(item, "item_type", "") == "SOCKET"
                and getattr(item, "in_out", "") == "INPUT"
                and item.name == name):
            return item
    return None


def _screenshot_node_tree(obj, mod, out_path):
    """Best-effort node-tree screenshot. Returns (ok, note). GUI only — no
    window (headless) yields (False, note) and never raises out."""
    win = getattr(bpy.context, "window", None)
    screen = getattr(win, "screen", None) if win else None
    if screen is None:
        return False, "no window (headless)"
    areas = list(screen.areas)
    if not areas:
        return False, "no editor areas"
    area = max(areas, key=lambda a: a.width * a.height)
    prev_type = area.type
    try:
        try:
            bpy.context.view_layer.objects.active = obj
        except Exception:
            pass
        area.type = "NODE_EDITOR"
        space = area.spaces.active
        space.tree_type = "GeometryNodeTree"
        try:
            space.pin = True
            space.node_tree = mod.node_group
        except Exception:
            pass
        region = next((r for r in area.regions if r.type == "WINDOW"), None)
        override = {"window": win, "area": area, "screen": screen}
        if region is not None:
            override["region"] = region
        with bpy.context.temp_override(**override):
            try:
                bpy.ops.node.view_all()
            except Exception:
                pass
            bpy.ops.screen.screenshot_area(filepath=out_path)
        return os.path.exists(out_path), None
    except Exception as exc:
        return False, "nodetree screenshot failed: %s" % exc
    finally:
        try:
            area.type = prev_type
        except Exception:
            pass


def _sweep_param(obj, mod, item, out_dir, sweep_frames):
    """Sweep one group input over its range, rendering sweep_frames frames.
    Restores the original value afterward. Returns frames written."""
    ident = item.identifier
    orig = mod[ident]
    lo = getattr(item, "min_value", None)
    hi = getattr(item, "max_value", None)
    degenerate = (lo is None or hi is None
                  or not math.isfinite(lo) or not math.isfinite(hi) or hi <= lo)
    if degenerate:
        base = float(orig) if isinstance(orig, (int, float)) and not isinstance(orig, bool) else 1.0
        if base == 0.0:
            base = 1.0
        lo, hi = base * 0.5, base * 1.5
    is_int = isinstance(orig, int) and not isinstance(orig, bool)
    os.makedirs(out_dir, exist_ok=True)
    done = 0
    try:
        for i in range(sweep_frames):
            t = i / (sweep_frames - 1) if sweep_frames > 1 else 0.0
            val = lo + (hi - lo) * t
            mod[ident] = int(round(val)) if is_int else val
            try:
                obj.update_tag()
            except Exception:
                pass
            out = os.path.join(out_dir, "frame_%04d" % (i + 1))
            try:
                _render_to(out)
                if os.path.exists(out + ".png"):
                    done += 1
            except Exception:
                continue
    finally:
        try:
            mod[ident] = orig
            obj.update_tag()
        except Exception:
            pass
    return done


def _geonodes_showcase(p, result):
    """Node-tree screenshot + parameter sweeps. Best-effort: records into the
    result sidecar, never raises out / sets result['error']."""
    obj, mod = _first_geonodes_modifier()
    if mod is None:
        result["node_tree_note"] = "no GeometryNodes modifier on a visible mesh"
        return
    nt_path = os.path.join(p["renders_dir"], "nodetree.png")
    ok_nt, note = _screenshot_node_tree(obj, mod, nt_path)
    result["node_tree"] = bool(ok_nt)
    if note:
        result["node_tree_note"] = note
    sweep_frames = int(p.get("sweep_frames", 48))
    for name in list(p.get("sweep_params", []))[:2]:
        slug = _slug(name)
        entry = {"param": name, "slug": slug,
                 "frames_rendered": 0, "frames_expected": sweep_frames}
        item = _find_input_socket(mod, name)
        if item is None:
            entry["frames_expected"] = 0
            entry["note"] = "input socket %r not found" % name
            result["sweeps"].append(entry)
            continue
        sweep_dir = os.path.join(p["renders_dir"], "sweep_%s" % slug)
        try:
            entry["frames_rendered"] = _sweep_param(obj, mod, item, sweep_dir,
                                                    sweep_frames)
        except Exception as exc:
            entry["note"] = "sweep failed: %s" % exc
        result["sweeps"].append(entry)


def _capture_lighting(p, result):
    """Serialize the model's authored lighting rig to lighting.json next to
    scene.glb. glTF drops area lights, world/HDRI and emissives, so this sidecar
    is how the web viewer's SCENE-LIGHTS mode later relights the scene honestly.

    Pure serialization of what the contestant authored — collect_lighting (from
    the bundled lighting.py) does the assembly; this only does the bpy->struct
    gather. Best-effort: any failure records result['lighting_error'] and never
    raises out, so a bad serialize can never fail the run."""
    try:
        scene = bpy.context.scene
        lights = [o for o in scene.objects if o.type == "LIGHT"]
        users = {}
        for o in scene.objects:
            mats = getattr(getattr(o, "data", None), "materials", None)
            if not mats:
                continue
            for m in mats:
                if m is None:
                    continue
                names = users.setdefault(m.name, [])
                if o.name not in names:
                    names.append(o.name)
        payload = collect_lighting(  # noqa: F821 — from bundled lighting.py
            lights, scene.world, list(bpy.data.materials), users)
        out_path = os.path.join(os.path.dirname(p["glb_path"]), "lighting.json")
        with open(out_path, "w") as fh:
            json.dump(payload, fh, indent=2)
        result["lighting"] = os.path.exists(out_path)
    except Exception as exc:
        result["lighting"] = False
        result["lighting_error"] = "lighting capture failed: %s" % exc


def _hero_pixel_stats(hero_path):
    """Best-effort luminance stats of a downscaled copy of the saved hero."""
    img = None
    try:
        img = bpy.data.images.load(hero_path, check_existing=False)
        img.scale(32, 32)
        pixels = list(img.pixels)
        luminances = [
            0.2126 * pixels[i]
            + 0.7152 * pixels[i + 1]
            + 0.0722 * pixels[i + 2]
            for i in range(0, len(pixels), 4)
        ]
        if not luminances:
            return None
        count = len(luminances)
        mean = sum(luminances) / count
        variance = sum((value - mean) ** 2 for value in luminances) / count
        return {
            "mean": mean,
            "stddev": variance ** 0.5,
            "min": min(luminances),
            "max": max(luminances),
        }
    except Exception:
        return None
    finally:
        try:
            if img is not None:
                bpy.data.images.remove(img)
        except Exception:
            pass


def _missing_external_files():
    """Return de-duplicated unresolved external paths without raising."""
    missing = []
    seen = set()

    def _is_packed(datablock):
        try:
            if getattr(datablock, "packed_file", None) is not None:
                return True
            packed_files = getattr(datablock, "packed_files", None)
            return packed_files is not None and len(packed_files) > 0
        except Exception:
            return False

    def _check(filepath, packed=False):
        try:
            if packed or not filepath:
                return
            resolved = bpy.path.abspath(filepath)
            if (resolved and not os.path.exists(resolved)
                    and filepath not in seen):
                seen.add(filepath)
                missing.append(filepath)
        except Exception:
            pass

    def _tiled_paths(image):
        filepath = getattr(image, "filepath", "")
        tiles = list(getattr(image, "tiles", []) or [])
        if not tiles:
            return [filepath]
        paths = []
        for tile in tiles:
            number = int(getattr(tile, "number", 1001))
            expanded = filepath.replace("<UDIM>", str(number))
            uv_number = number - 1001
            uv_tile = "u%d_v%d" % (uv_number % 10 + 1, uv_number // 10 + 1)
            expanded = expanded.replace("<UVTILE>", uv_tile)
            paths.append(expanded)
        return paths

    try:
        for image in bpy.data.images:
            source = getattr(image, "source", "")
            if source in {"FILE", "SEQUENCE", "MOVIE", "TILED"}:
                paths = (_tiled_paths(image) if source == "TILED"
                         else [getattr(image, "filepath", "")])
                for filepath in paths:
                    _check(filepath, _is_packed(image))
        for library in bpy.data.libraries:
            _check(getattr(library, "filepath", ""))
        for collection_name in (
                "volumes", "sounds", "fonts", "cache_files"):
            for datablock in getattr(bpy.data, collection_name, []):
                _check(
                    getattr(datablock, "filepath", ""),
                    _is_packed(datablock),
                )
    except Exception:
        pass
    return missing


def _scene_stats():
    """Return cheap, deterministic counts from the pristine authored scene."""
    stats = {
        "objects": 0,
        "meshes": 0,
        "polys": 0,
        "materials": 0,
        "images": 0,
    }
    try:
        objects = list(bpy.context.scene.objects)
        stats["objects"] = len(objects)
        meshes = [obj for obj in objects if obj.type == "MESH"]
        stats["meshes"] = len(meshes)
        polygons = 0
        for obj in meshes:
            try:
                polygons += len(obj.data.polygons)
            except Exception:
                pass
        stats["polys"] = polygons
        stats["materials"] = len(bpy.data.materials)
        stats["images"] = len(bpy.data.images)
    except Exception:
        pass
    return stats


def main():
    p = CAPTURE_PARAMS  # noqa: F821 — injected into globals by the harness header
    result = {"camera": None, "hero": False, "turntable": 0,
              "glb": False, "glb_error": None, "error": None,
              "anim_frames_rendered": 0, "anim_frames_expected": 0,
              "no_motion": None, "camera_only": None, "motion": None,
              "node_tree": False, "node_tree_note": None, "sweeps": [],
              "hero_stats": None, "missing_files": [], "scene_stats": None,
              "lighting": False, "lighting_error": None,
              "blender_version": None, "render_device": None,
              "compute_backend": None, "render_device_names": [],
              "device_fallback_reason": None,
              "neutral_capture": bool(p.get("neutral_capture", False))}
    # Environment provenance: the Blender that actually produced this run, read
    # from inside the process on the existing result channel (no extra spawn).
    # Best-effort — a failure here must never fail the capture.
    try:
        result["blender_version"] = bpy.app.version_string
    except Exception:
        pass
    try:
        scene = bpy.context.scene
        os.makedirs(p["renders_dir"], exist_ok=True)
        _configure_render(p)
        result.update(_RENDER_STATE)

        # Serialize the model's lighting rig BEFORE any capture temp camera / sun
        # or the turntable's light-neutralization touches the scene, so the
        # sidecar reflects only what the contestant authored.
        _capture_lighting(p, result)

        # Scan the pristine authored scene before temporary capture objects exist.
        result["missing_files"] = _missing_external_files()
        result["scene_stats"] = _scene_stats()

        temp_objects = []
        center, radius = _scene_bbox()

        # --- Camera first: model's camera if present, else an auto-framed
        # fallback. Neutral/3D capture always ignores authored presentation. ---
        neutral = bool(p.get("neutral_capture", False))
        if scene.camera is not None and not neutral:
            result["camera"] = "model"
        else:
            result["camera"] = "fallback"
            loc = Vector(fallback_pose(center, radius))  # noqa: F821
            fallback = _make_camera("BB_FallbackCam", loc, center)
            temp_objects.append(fallback)
            scene.camera = fallback

        # --- Video: render the frame range BEFORE the stills, then hold on the
        # final frame so hero/turntable/glb capture the animation's end state ---
        if p.get("video_mode", False):
            result["anim_frames_expected"] = int(p.get("anim_frames", 0))
            motion_samples = []
            try:
                result["anim_frames_rendered"] = _render_animation(
                    p, scene, p["renders_dir"], motion_samples)
            except Exception as exc:
                result["error"] = "animation render failed: %s" % exc
            try:
                verdict = classify_motion(motion_samples)  # noqa: F821
                result["no_motion"] = verdict["no_motion"]
                result["camera_only"] = verdict["camera_only"]
                result["motion"] = verdict
            except Exception:
                pass

        # 3D mode uses the same standardized lighting idea as the turntable:
        # hide authored lights and add one temporary neutral sun for the hero.
        hero_sun = None
        hero_hidden = {}
        if neutral:
            hero_sun_data = bpy.data.lights.new("BB_HeroSun", type="SUN")
            hero_sun_data.energy = 3.0
            hero_sun = bpy.data.objects.new("BB_HeroSun", hero_sun_data)
            bpy.context.scene.collection.objects.link(hero_sun)
            hero_sun.rotation_euler = (
                math.radians(45.0), 0.0, math.radians(45.0))
            hero_model_lights = [
                obj for obj in scene.objects
                if obj.type == "LIGHT" and obj is not hero_sun
            ]
            hero_hidden = {
                obj.name: obj.hide_render for obj in hero_model_lights
            }
            for obj in hero_model_lights:
                obj.hide_render = True

        hero_path = os.path.join(p["renders_dir"], "hero.png")
        try:  # camera.json: where hero.png is shot from; best-effort, never fatal
            with open(os.path.join(p["renders_dir"], "camera.json"), "w") as fh:
                json.dump(camera_record(  # noqa: F821 - bundled camera_sidecar.py
                    scene.camera, scene.render, result["camera"]), fh)
        except Exception as exc:
            result["camera_sidecar_error"] = "camera.json failed: %s" % exc
        try:
            _render_to(hero_path)
            result["hero"] = os.path.exists(hero_path)
        except Exception as exc:
            result["error"] = "hero render failed: %s" % exc
        finally:
            if neutral and hero_sun is not None:
                for name, hidden in hero_hidden.items():
                    obj = bpy.data.objects.get(name)
                    if obj is not None:
                        obj.hide_render = hidden
                bpy.data.objects.remove(hero_sun, do_unlink=True)
        if result["hero"]:
            result["hero_stats"] = _hero_pixel_stats(hero_path)

        # --- Geonodes showcase: node-tree screenshot + parameter sweeps, using
        # the hero camera (still active here, before the turntable rig). Fully
        # best-effort — wrapped so it can never fail the capture. ---
        if p.get("geonodes_mode", False):
            try:
                _geonodes_showcase(p, result)
            except Exception as exc:
                result["node_tree_note"] = (result["node_tree_note"]
                                            or "geonodes showcase failed: %s" % exc)

        # --- Turntable: standardized rig (fresh cam + sun), always neutral ---
        sun_data = bpy.data.lights.new("BB_Sun", type="SUN")
        sun_data.energy = 3.0
        sun = bpy.data.objects.new("BB_Sun", sun_data)
        bpy.context.scene.collection.objects.link(sun)
        sun.rotation_euler = (math.radians(45.0), 0.0, math.radians(45.0))
        temp_objects.append(sun)

        turn_cam = _make_camera("BB_TurnCam", center, center)
        temp_objects.append(turn_cam)
        scene.camera = turn_cam

        # Neutralize the model's own lighting so the turntable is lit only by
        # BB_Sun — a genuinely standardized rig, not model-lights + system sun.
        model_lights = [o for o in scene.objects
                        if o.type == "LIGHT" and o is not sun]
        saved_hide_render = {o.name: o.hide_render for o in model_lights}
        for o in model_lights:
            o.hide_render = True

        frames = p["turntable_frames"]
        elev = math.radians(20.0)
        dist = radius * 3.2
        done = 0
        try:
            for i in range(frames):
                ang = (2.0 * math.pi) * (i / frames)
                loc = center + Vector((dist * math.cos(ang) * math.cos(elev),
                                       dist * math.sin(ang) * math.cos(elev),
                                       dist * math.sin(elev)))
                turn_cam.location = loc
                turn_cam.rotation_euler = (center - loc).to_track_quat("-Z", "Y").to_euler()
                tp = os.path.join(p["renders_dir"], "turn_%02d.png" % i)
                try:
                    _render_to(tp)
                    if os.path.exists(tp):
                        done += 1
                except Exception as exc:
                    result["error"] = "turntable render failed: %s" % exc
        finally:
            for o in model_lights:
                o.hide_render = saved_hide_render[o.name]
        result["turntable"] = done

        # --- GLB: strip capture temp objects so export is only the model's scene ---
        scene.camera = None
        for o in list(temp_objects):
            try:
                bpy.data.objects.remove(o, do_unlink=True)
            except Exception as exc:
                if result["error"] is None:
                    result["error"] = "temp cleanup failed: %s" % exc
        try:
            # Only deliverable: glb tasks export a GLB (outputs.outputs_for); a scene task is judged
            # on its splat, which is trained from scene.blend, so it writes none.
            if p.get("export_glb", True):
                # Only model-authored cameras survive to here (capture temps are removed
                # above), so a camera in a whole-scene GLB always means the contestant
                # made it. glb_export (bundled) documents the export flags.
                record = glb_export(  # noqa: F821 - bundled glb_export.py
                    p["glb_path"], p.get("export_collection"))
                if record is not None:
                    result["glb_export"] = record
                result["glb"] = os.path.exists(p["glb_path"])
        except Exception as exc:
            result["glb_error"] = "glb export failed: %s" % exc
    except Exception as exc:
        if result["error"] is None:
            result["error"] = "capture failed: %s" % exc
    finally:
        # Sidecar is ALWAYS written, even on partial failure. Guard the renders-dir
        # creation with its own try/except so the write can't fail if makedirs threw.
        try:
            os.makedirs(p["renders_dir"], exist_ok=True)
        except Exception:
            pass
        result.update(_RENDER_STATE)
        with open(os.path.join(p["renders_dir"], "capture_result.json"), "w") as fh:
            json.dump(result, fh)


main()
