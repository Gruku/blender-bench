"""User intent: backfill renders/camera.json for an already-captured run by opening
its saved scene.blend headless and reusing capture's exact camera code
(camera_sidecar.py) - the model camera as saved, or the deterministic fallback
framing. Never saves the blend. Optional --check-render writes a small Workbench
render from the same camera so the framing can be compared to hero.png.

    blender --factory-startup -b scene.blend --python camera_sidecar_exec.py -- \
        --out camera.json --source model|fallback --size 1536x1536 [--frame N] [--check-render x.png]
"""
import json
import sys
from pathlib import Path

import bpy

_SRC = Path(__file__).resolve().parent / "camera_sidecar.py"
exec(compile(_SRC.read_text(encoding="utf-8"), str(_SRC), "exec"), globals())


def _arg(name, default=None):
    tail = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    return tail[tail.index(name) + 1] if name in tail else default


def main():
    scene = bpy.context.scene
    source = _arg("--source")
    w, h = (int(v) for v in _arg("--size").lower().split("x"))
    # Same render geometry capture_bpy._configure_render applies before the hero.
    scene.render.resolution_x, scene.render.resolution_y = w, h
    scene.render.resolution_percentage = 100
    scene.render.pixel_aspect_x = scene.render.pixel_aspect_y = 1.0

    frame = _arg("--frame")
    if frame:  # capture holds animated/video runs on the final frame before the hero
        scene.frame_set(int(frame))

    if source == "model":
        cam = scene.camera
        if cam is None:
            raise SystemExit("scene has no camera but run says source=model")
    else:
        visible = [o for o in scene.objects
                   if o.type == "MESH" and o.visible_get()]
        center, radius = scene_bbox(visible)
        cam = make_track_camera("BB_FallbackCam",
                                fallback_pose(center, radius), center)
        scene.camera = cam
    bpy.context.view_layer.update()
    with open(_arg("--out"), "w") as fh:
        json.dump(camera_record(cam, scene.render, source), fh)

    check = _arg("--check-render")
    if check:
        scene.render.engine = "BLENDER_WORKBENCH"
        scene.render.resolution_x = scene.render.resolution_y = 384
        scene.render.filepath = check
        scene.render.image_settings.file_format = "PNG"
        bpy.ops.render.render(write_still=True)


main()
