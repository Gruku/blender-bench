# User intent: the sky is never trained into a splat. Render the world and sky spheres as an equirect
# image (sky_equirect.png) the viewer shows as a separate skybox. Run: blender -b --factory-startup X.blend
# --python sky_equirect.py -- --out <png> [--width 4096] [--frame N]. Z-up; image centre looks along +X
# (Blender's environment-texture layout, which the web viewer's SKY_YAW_DEG = -90 assumes).
import argparse
import math
import os
import sys

import bpy

# Panorama camera rotation (XYZ Euler, degrees). X 90 turns the camera's -Z view to +Y with +Z up; Z -90
# then turns +Y to +X, so the image centre is +X and u = 0.5 - atan2(y, x) / 2pi: the layout of a Blender
# environment texture, which apps/web/lib/splatView.ts SKY_YAW_DEG (-90) is derived for. Changing this
# changes the sky signature in harness/blenderbench/splat.py (SKY_LAYOUT) too.
SKY_CAMERA_EULER_DEG = (90.0, 0.0, -90.0)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--width", type=int, default=4096)
    ap.add_argument("--samples", type=int, default=32)
    ap.add_argument("--frame", type=int, default=None)
    a = ap.parse_args(sys.argv[sys.argv.index("--") + 1:])
    scene = bpy.context.scene
    if a.frame is not None:
        scene.frame_set(a.frame)
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from sky_shell import sky_shells
    shells = sky_shells(scene)
    origin = scene.camera.matrix_world.translation.copy() if shells else (0, 0, 0)
    print("[sky] included geometry:", [o.name for o in shells])
    for o in scene.objects:
        o.hide_render = o not in shells
    cam_data = bpy.data.cameras.new("sky_cam")
    cam_data.type = "PANO"
    cam_data.panorama_type = "EQUIRECTANGULAR"
    cam_data.clip_start, cam_data.clip_end = 0.01, 1e5
    cam = bpy.data.objects.new("sky_cam", cam_data)
    scene.collection.objects.link(cam)
    cam.location = origin
    cam.rotation_euler = tuple(math.radians(a) for a in SKY_CAMERA_EULER_DEG)  # up = +Z, centre = +X
    scene.camera = cam
    r = scene.render
    r.engine = "CYCLES"
    r.resolution_x, r.resolution_y, r.resolution_percentage = a.width, a.width // 2, 100
    r.film_transparent = False
    r.image_settings.file_format = "PNG"
    r.image_settings.color_mode = "RGB"
    r.image_settings.color_depth = "8"
    r.filepath = a.out
    scene.cycles.samples = a.samples
    scene.cycles.use_denoising = False
    # view transform stays the scene's own: it must match the dataset renders so the sky colours agree
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        for b in ("OPTIX", "CUDA", "HIP"):
            prefs.compute_device_type = b
            prefs.get_devices()
            gpus = [d for d in prefs.devices if d.type == b]
            if gpus:
                for d in prefs.devices:
                    d.use = d.type == b
                scene.cycles.device = "GPU"
                break
    except Exception:
        pass
    world = scene.world
    print("[sky] world:", world.name if world else None, "use_nodes:", bool(world and world.use_nodes))
    bpy.ops.render.render(write_still=True)
    print("[sky] wrote", a.out)


main()
