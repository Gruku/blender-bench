# User intent: 4D-splat video spike - let a trainer without alpha support (openftgs 0.1) learn the transparent-film
# foreground layer: composite every RGBA training image over one flat background colour and write a matching manifest.
"""python flatten_rgba.py DIR/scene.json --bg 0,0.6,0 [--out-name scene_rgb.json]

Reads the ftgs-scene manifest render_video.py wrote, writes DIR/images_rgb/<same layout> as RGB PNGs composited over
--bg (straight alpha, sRGB values) and DIR/<out-name> pointing at them, with metadata.background set to --bg so the
trainer and the exporter know which colour means "nothing here". Pick a colour the subject does not contain
(a dark otter on black, or white spray on white, would read as holes). Runs in the trainer's venv (Pillow + NumPy).
flatten() is importable (tests, the probe job); an image already flattened is kept, so a killed run resumes.
"""
import argparse
import json
import os

import numpy as np
from PIL import Image


def parse_bg(text):
    bg = [float(x) for x in text.split(",")]
    if len(bg) != 3 or not all(0.0 <= v <= 1.0 for v in bg):
        raise ValueError("--bg needs three values in 0..1, got %r" % text)
    return bg


def flatten(manifest_path, bg, out_name="scene_rgb.json"):
    root = os.path.dirname(os.path.abspath(manifest_path))
    with open(manifest_path) as fh:
        m = json.load(fh)
    bgv = np.array(bg, np.float32)
    for im in m["images"]:
        src = os.path.join(root, im["path"])
        rel = os.path.join("images_rgb", os.path.relpath(im["path"], "images")).replace(os.sep, "/")
        dst = os.path.join(root, rel)
        if not os.path.exists(dst):
            rgba = np.asarray(Image.open(src).convert("RGBA"), np.float32) / 255.0
            rgb = rgba[..., :3] * rgba[..., 3:] + bgv * (1.0 - rgba[..., 3:])
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            tmp = dst[:-4] + ".tmp.png"
            Image.fromarray(np.clip(rgb * 255.0 + 0.5, 0, 255).astype(np.uint8)).save(tmp)
            os.replace(tmp, dst)  # a killed run never leaves a half-written image that --resume would trust
        im["path"] = rel
    m["metadata"]["background"] = bgv.tolist()
    m["metadata"]["alpha"] = False
    out = os.path.join(root, out_name)
    with open(out, "w") as fh:
        json.dump(m, fh)
    return len(m["images"]), out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("manifest")
    ap.add_argument("--bg", default="0,0.6,0")
    ap.add_argument("--out-name", default="scene_rgb.json")
    a = ap.parse_args(argv)
    n, _out = flatten(a.manifest, parse_bg(a.bg), a.out_name)
    print("[flatten] %d images over %s -> %s" % (n, a.bg, a.out_name))


if __name__ == "__main__":
    main()
