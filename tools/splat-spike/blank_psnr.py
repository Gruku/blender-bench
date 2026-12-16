# User intent: the probe's pass rule says the trained 4D model must be "clearly above a blank green image": this
# computes that floor, the PSNR of the flat background colour against the test images, the way a trainer scores them
# (per image, then the mean), so the comparison is like for like.
"""python blank_psnr.py DIR/scene_rgb.json --bg 0,0.6,0 [--split test] --out blank.json

Writes {"split", "n", "psnr_mean", "psnr_min", "bg", "images": [{"camera", "psnr"}]}. Runs in the trainer's venv (Pillow + NumPy). A test image the
blank image matches exactly would have infinite PSNR; it is counted as 100 dB so one empty frame cannot hide the rest.
"""
import argparse
import json
import math
import os

import numpy as np
from PIL import Image


def psnr_blank(manifest_path, bg, split="test"):
    root = os.path.dirname(os.path.abspath(manifest_path))
    with open(manifest_path) as fh:
        m = json.load(fh)
    flat = np.array(bg, np.float64)
    values, per_image = [], []
    for im in m["images"]:
        if im.get("split") != split:
            continue
        img = np.asarray(Image.open(os.path.join(root, im["path"])).convert("RGB"), np.float64) / 255.0
        mse = float(np.mean((img - flat) ** 2))
        values.append(100.0 if mse <= 0 else min(100.0, 10.0 * math.log10(1.0 / mse)))
        per_image.append({"camera": im.get("camera"), "psnr": values[-1]})
    return {"split": split, "n": len(values), "bg": list(bg),
            "psnr_mean": sum(values) / len(values) if values else None, "psnr_min": min(values) if values else None,
            "images": per_image}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("manifest")
    ap.add_argument("--bg", default="0,0.6,0")
    ap.add_argument("--split", default="test")
    ap.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    res = psnr_blank(a.manifest, [float(x) for x in a.bg.split(",")], a.split)
    with open(a.out, "w") as fh:
        json.dump(res, fh)
    print("[blank] %d %s images, blank-background PSNR %s" % (res["n"], a.split, res["psnr_mean"]))


if __name__ == "__main__":
    main()
