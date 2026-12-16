# User intent: shrink a run's 4096x2048 sky PNG (about 7 MB of cloud noise) to a small equirect JPEG, turned to the viewer's
# yaw, so a shareable splat HTML can carry the sky without spending a third of its size budget on it. Runs inside headless
# Blender, which the harness already depends on (no Pillow).
# Usage: blender -b --factory-startup --python sky_jpeg_bpy.py -- in.png out.jpg W H QUALITY ROLL
# ROLL is the fraction of the width the image is rolled by (positive = content moves right), turning the Blender
# env-texture layout (centre +X) to the viewer's.
import sys

import bpy
import numpy as np

src, dst, w, h, q, roll = sys.argv[sys.argv.index("--") + 1:][:6]
w, h = int(w), int(h)
img = bpy.data.images.load(src)
img.scale(w, h)
px = np.empty(w * h * 4, dtype=np.float32)
img.pixels.foreach_get(px)
px = np.roll(px.reshape(h, w, 4), int(round(float(roll) * w)), axis=1)
img.pixels.foreach_set(px.reshape(-1))
img.update()
scene = bpy.context.scene
scene.render.image_settings.file_format = "JPEG"
scene.render.image_settings.quality = int(q)
scene.render.image_settings.color_management = "FOLLOW_SCENE"
img.save_render(dst, scene=scene)
print("sky_jpeg: wrote", dst)
