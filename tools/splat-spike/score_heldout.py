# User intent: the splat job's quality check - score a Brush model's held-out renders against the Cycles
# views they were never trained on (full frame over black, and masked to the geometry the RGBA alpha covers),
# so only clear failures (a floater in front of the hero region, a collapsed model) get flagged.
"""Run inside Blender (headless; it only needs Blender's bundled numpy + OpenImageIO):

    blender -b --factory-startup --python score_heldout.py -- \
        --manifest BRUSH_DATA/eval_manifest.json --eval-dir TRAIN_OUT/eval_15000 \
        --views DATA/views.json --out heldout.json

Pairs each eval image of the manifest (Brush saves <dataset image stem>.png, RGB rendered over black)
with its source image. A straight-alpha RGBA source is premultiplied (= composited over black, as Brush
trains and renders), and the masked PSNR counts only pixels with alpha > 0.
"""
import argparse
import json
import math
import os
import sys

import numpy as np

try:  # absent outside Blender; the pure functions below (ssim, summarize) work without it
    import OpenImageIO as oiio
except ImportError:  # pragma: no cover
    oiio = None


def load(path):
    if oiio is None:
        raise SystemExit("OpenImageIO is not available: run this inside Blender")
    inp = oiio.ImageInput.open(path)
    if inp is None:
        raise SystemExit("cannot read %s: %s" % (path, oiio.geterror()))
    arr = inp.read_image(oiio.UINT8)
    inp.close()
    arr = np.asarray(arr, dtype=np.float32) / 255.0
    return arr if arr.ndim == 3 else arr[..., None]


def psnr(err2):
    if err2.size == 0:
        return None
    mse = float(err2.mean())
    return 99.0 if mse <= 1e-12 else round(10 * math.log10(1.0 / mse), 3)


def _gauss_window(size=11, sigma=1.5):
    x = np.arange(size, dtype=np.float64) - (size - 1) / 2.0
    g = np.exp(-(x ** 2) / (2 * sigma ** 2))
    return g / g.sum()


def _filt(img, g):
    """Separable 'valid' gaussian filter over a 2D array."""
    k = len(g)
    h = sum(g[i] * img[:, i:img.shape[1] - k + 1 + i] for i in range(k))
    return sum(g[i] * h[i:h.shape[0] - k + 1 + i, :] for i in range(k))


def ssim(a, b, size=11, sigma=1.5):
    """Mean SSIM of two float images in [0, 1] ((H, W, C) or (H, W)), on Rec.601 luminance, gaussian window."""
    def lum(x):
        x = np.asarray(x, dtype=np.float64)
        if x.ndim == 3:
            x = x[..., :3] @ np.array([0.299, 0.587, 0.114]) if x.shape[2] >= 3 else x[..., 0]
        return x
    x, y = lum(a), lum(b)
    if min(x.shape) < size:
        size = max(3, min(x.shape) | 1) if min(x.shape) % 2 == 0 else min(x.shape)
    g = _gauss_window(size, sigma)
    c1, c2 = 0.01 ** 2, 0.03 ** 2
    mx, my = _filt(x, g), _filt(y, g)
    sxx = _filt(x * x, g) - mx * mx
    syy = _filt(y * y, g) - my * my
    sxy = _filt(x * y, g) - mx * my
    m = ((2 * mx * my + c1) * (2 * sxy + c2)) / ((mx * mx + my * my + c1) * (sxx + syy + c2))
    return float(m.mean())


def summarize(rows, weights=None):
    """Aggregate per-view rows (name, kind, psnr, psnr_masked, ssim, ...) into the output's summary keys.

    per_component groups by row kind; v_weighted_* renormalise weights over the components present.
    worst_decile_psnr is the mean full-frame PSNR of the worst ceil(n/10) views.
    """
    def mean(vals):
        vals = [v for v in vals if v is not None]
        return round(float(np.mean(vals)), 3) if vals else None

    scored = [r for r in rows if r["psnr"] is not None]
    masked = [r["psnr_masked"] for r in rows if r["psnr_masked"] is not None]
    out = {
        "psnr_mean": mean([r["psnr"] for r in scored]),
        "psnr_min": min((r["psnr"] for r in scored), default=None),
        "psnr_masked_mean": mean(masked),
        "psnr_masked_min": min(masked, default=None),
        "ssim_mean": mean([r.get("ssim") for r in rows]),
        "l1_mean": mean([r.get("l1") for r in rows]),
    }
    comps = {}
    for r in rows:
        comps.setdefault(r.get("kind") or "unknown", []).append(r)
    per = {}
    for c, rs in comps.items():
        ps = [r["psnr"] for r in rs if r["psnr"] is not None]
        per[c] = {"n": len(rs), "psnr": mean(ps), "psnr_masked": mean([r["psnr_masked"] for r in rs]),
                  "ssim": mean([r.get("ssim") for r in rs]), "psnr_min": min(ps, default=None)}
    out["per_component"] = per
    if weights:
        for key, field in (("v_weighted_psnr", "psnr"), ("v_weighted_ssim", "ssim")):
            num = den = 0.0
            for c, d in per.items():
                wt = float(weights.get(c, 0.0))
                if wt > 0 and d[field] is not None:
                    num += wt * d[field]
                    den += wt
            out[key] = round(num / den, 3) if den else None
    if scored:
        k = max(1, math.ceil(len(scored) / 10))
        out["worst_decile_psnr"] = round(float(np.mean(sorted(r["psnr"] for r in scored)[:k])), 3)
    else:
        out["worst_decile_psnr"] = None
    return out


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--eval-dir", required=True)
    ap.add_argument("--views", default=None)
    ap.add_argument("--out", required=True)
    ap.add_argument("--weights", default=None,
                    help='JSON {"hero":0.15,...}: adds v_weighted_psnr / v_weighted_ssim (renormalised over present kinds)')
    a = ap.parse_args(argv)
    manifest = json.load(open(a.manifest))
    kinds = {}
    if a.views and os.path.exists(a.views):
        kinds = {v["name"]: v.get("kind") for v in json.load(open(a.views)).get("views", [])}
    rows, missing = [], []
    for m in manifest["images"]:
        if not m.get("eval"):
            continue
        pred_path = os.path.join(a.eval_dir, os.path.splitext(m["name"])[0] + ".png")
        if not os.path.exists(pred_path):
            missing.append(m["name"])
            continue
        gt = load(m["source"])
        pred = load(pred_path)[..., :3]
        alpha = gt[..., 3:4] if gt.shape[2] == 4 else np.ones(gt.shape[:2] + (1,), np.float32)
        gt_rgb = gt[..., :3] * alpha  # straight -> premultiplied: the GT over black
        if pred.shape != gt_rgb.shape:
            raise SystemExit("size mismatch for %s: eval %s vs gt %s" % (m["name"], pred.shape, gt_rgb.shape))
        err2 = (pred - gt_rgb) ** 2
        mask = alpha[..., 0] > (0.5 / 255)
        source_name = os.path.basename(m["source"])
        rows.append({"name": source_name, "kind": kinds.get(source_name),
                     "psnr": psnr(err2), "psnr_masked": psnr(err2[mask]),
                     "ssim": round(ssim(pred, gt_rgb), 4), "l1": round(float(np.abs(pred - gt_rgb).mean()), 5),
                     "coverage": round(float(mask.mean()), 4)})
    out = {"n": len(rows), "missing": missing}
    out.update(summarize(rows, json.loads(a.weights) if a.weights else None))
    out["views"] = rows
    tmp = a.out + ".tmp"
    with open(tmp, "w") as f:
        json.dump(out, f, indent=1)
    os.replace(tmp, a.out)
    print("[score] %d views, masked mean %s dB, full mean %s dB" % (len(rows), out["psnr_masked_mean"],
                                                                  out["psnr_mean"]))


if __name__ == "__main__":
    main()
