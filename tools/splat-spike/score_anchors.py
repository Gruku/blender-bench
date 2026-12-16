# User intent: after an upgrade the operator wants to know whether the views they marked as weak got better. This scores a
# model.ply at the marked poses against the Cycles renders held out for them, with one CPU rasteriser for the finished and
# the upgraded model alike, so the before / after numbers are comparable.
"""Run inside Blender (headless; it needs Blender's bundled numpy + OpenImageIO):

    blender -b --factory-startup --python score_anchors.py -- \
        --model model.ply --views DATASET/views.json --images DATASET/images --out scores.json [--size 256]

Scores every view of views.json that carries "anchor" (the held-out marked pose). The Cycles image (straight-alpha RGBA,
transparent film) is composited over black and box-filtered to about --size px; the splats are rasterised at that size
(splat_error.rasterize); PSNR is over the whole frame and over the pixels the render covers, both on premultiplied colour.
Writes {"size", "views": [{anchor, name, psnr, psnr_masked, cover}]}; a view the rasteriser could not finish is
listed with "truncated": true and no score.
"""
import argparse
import json
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import splat_error as se  # noqa: E402

try:  # absent outside Blender; downsample / score_view work without it
    import OpenImageIO as oiio
except ImportError:  # pragma: no cover
    oiio = None


def load_rgba(path):
    if oiio is None:
        raise SystemExit("OpenImageIO is not available: run this inside Blender")
    inp = oiio.ImageInput.open(path)
    if inp is None:
        raise SystemExit("cannot read %s: %s" % (path, oiio.geterror()))
    arr = np.asarray(inp.read_image(oiio.UINT8), dtype=np.float32) / 255.0
    inp.close()
    return arr if arr.ndim == 3 else arr[..., None]


def downsample(img, size):
    """Box filter by the integer factor that lands nearest to size (the crop drops the remainder rows / columns)."""
    k = max(1, int(round(img.shape[0] / float(size))))
    h, w = (img.shape[0] // k) * k, (img.shape[1] // k) * k
    return img[:h, :w].reshape(h // k, k, w // k, k, img.shape[2]).mean(axis=(1, 3))


def psnr(err2):
    if err2.size == 0:
        return None
    mse = float(err2.mean())
    return 99.0 if mse <= 1e-12 else round(10 * math.log10(1.0 / mse), 3)


def score_view(spl, view, rgba, size):
    """PSNR of the rasterised model against one Cycles image (see the module doc)."""
    ref = downsample(rgba, size)
    alpha = ref[..., 3:4] if ref.shape[2] == 4 else np.ones(ref.shape[:2] + (1,), np.float32)
    ref_rgb = ref[..., :3] * alpha  # the transparent film over black, as the model is trained and rasterised
    n = ref.shape[0]
    cam = se.camera(np.array(view["matrix_world"]), math.radians(view["hfov_deg"]), n, tuple(view.get("shift") or (0.0, 0.0)))
    est_rgb, _est_a, info = se.rasterize(spl, cam)
    if info.get("truncated"):
        return {"truncated": True}
    err2 = (np.asarray(est_rgb, np.float64) - ref_rgb) ** 2
    mask = alpha[..., 0] > (0.5 / 255)
    return {"psnr": psnr(err2), "psnr_masked": psnr(err2[mask]), "cover": round(float(mask.mean()), 4), "size": n}


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--views", required=True)
    ap.add_argument("--images", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--size", type=int, default=256)
    a = ap.parse_args(argv)
    with open(a.views) as f:
        views = [v for v in json.load(f)["views"] if v.get("picked_by") == "anchor" and v.get("kind") == "anchor"]
    spl = se.read_splats(a.model)
    rows = []
    for v in views:
        row = {"anchor": v.get("anchor"), "name": v["name"]}
        row.update(score_view(spl, v, load_rgba(os.path.join(a.images, v["name"])), a.size))
        rows.append(row)
        print("[anchors] %s %s" % (row["anchor"], {k: row.get(k) for k in ("psnr", "psnr_masked", "truncated")}), flush=True)
    tmp = a.out + ".tmp"
    with open(tmp, "w") as f:
        json.dump({"size": a.size, "splats": int(spl["n"]), "views": rows}, f, indent=1)
    os.replace(tmp, a.out)


if __name__ == "__main__":
    main()
