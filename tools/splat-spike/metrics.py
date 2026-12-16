# User intent: score a trained splat against Cycles on held-out views - PSNR/SSIM of Brush's eval renders
# (or browser screenshots) vs the Cycles ground truth, with the hero view (view_0000) reported on its own.
"""uv run --with numpy --with pillow --with scikit-image python metrics.py <eval_dir> <gt_images_dir> [--json out.json]

Pairs files by name. Images are compared as sRGB 8-bit, resized to the eval image size if needed.
Also usable for a single pair: metrics.py --pair a.png b.png
"""
import argparse
import json
import os

import numpy as np
from PIL import Image
from skimage.metrics import peak_signal_noise_ratio, structural_similarity


def load(path, size=None):
    im = Image.open(path).convert("RGB")
    if size is not None and im.size != size:
        im = im.resize(size, Image.LANCZOS)
    return np.asarray(im, dtype=np.float32) / 255.0


def score(pred_path, gt_path):
    pred = load(pred_path)
    gt = load(gt_path, size=(pred.shape[1], pred.shape[0]))
    psnr = peak_signal_noise_ratio(gt, pred, data_range=1.0)
    ssim = structural_similarity(gt, pred, channel_axis=2, data_range=1.0)
    return float(psnr), float(ssim)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("eval_dir", nargs="?")
    ap.add_argument("gt_dir", nargs="?")
    ap.add_argument("--pair", nargs=2)
    ap.add_argument("--json")
    a = ap.parse_args()
    if a.pair:
        p, s = score(*a.pair)
        print(json.dumps({"psnr": round(p, 2), "ssim": round(s, 4)}))
        return
    rows = []
    for name in sorted(os.listdir(a.eval_dir)):
        gt = os.path.join(a.gt_dir, name)
        if not name.endswith(".png") or not os.path.exists(gt):
            continue
        p, s = score(os.path.join(a.eval_dir, name), gt)
        rows.append({"name": name, "psnr": p, "ssim": s})
    out = {
        "n": len(rows),
        "psnr_mean": float(np.mean([r["psnr"] for r in rows])),
        "ssim_mean": float(np.mean([r["ssim"] for r in rows])),
        "psnr_min": float(np.min([r["psnr"] for r in rows])),
        "hero": next((r for r in rows if r["name"] == "view_0000.png"), None),
        "rows": rows,
    }
    print(json.dumps({k: v for k, v in out.items() if k != "rows"}, indent=1))
    if a.json:
        with open(a.json, "w") as f:
            json.dump(out, f, indent=1)


if __name__ == "__main__":
    main()
