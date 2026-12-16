# User intent: one table comparing camera plans on the shared eval views - PSNR/SSIM per group (hero, held-out,
# far-edge probes, thin-geometry probes) from each plan's Brush eval renders against the Cycles ground truth.
"""uv run --no-project --with numpy --with pillow --with scikit-image python compare_plans.py \
    PLAN=EVAL_DATASET_DIR@BRUSH_EVAL_DIR [...] [--json out.json]
"""
import argparse
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from metrics import score  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("plans", nargs="+")
    ap.add_argument("--json")
    a = ap.parse_args()
    out = {}
    for spec in a.plans:
        plan, dirs = spec.split("=", 1)
        ds, ev = dirs.split("@", 1)
        man = json.load(open(os.path.join(ds, "eval_manifest.json")))
        rows = []
        for im in man["images"]:
            if not im["eval"]:
                continue
            pred = os.path.join(ev, im["name"])
            if not os.path.exists(pred):
                raise SystemExit("missing eval render %s (Brush split differs from the manifest?)" % pred)
            p, s = score(pred, os.path.join(ds, "images", im["name"]))
            rows.append({"name": im["name"], "tag": im["tag"], "psnr": p, "ssim": s})
        groups = {}
        for tag in sorted({r["tag"] for r in rows}):
            g = [r for r in rows if r["tag"] == tag]
            groups[tag] = {"n": len(g), "psnr": float(np.mean([r["psnr"] for r in g])),
                           "ssim": float(np.mean([r["ssim"] for r in g])),
                           "psnr_min": float(np.min([r["psnr"] for r in g]))}
        out[plan] = {"groups": groups, "rows": rows}
    tags = sorted({t for p in out.values() for t in p["groups"]})
    print("| plan | " + " | ".join("%s PSNR / SSIM (min)" % t for t in tags) + " |")
    print("|---" * (len(tags) + 1) + "|")
    for plan, p in out.items():
        cells = []
        for t in tags:
            g = p["groups"].get(t)
            cells.append("%.2f / %.3f (%.1f)" % (g["psnr"], g["ssim"], g["psnr_min"]) if g else "-")
        print("| %s | %s |" % (plan, " | ".join(cells)))
    if a.json:
        with open(a.json, "w") as f:
            json.dump(out, f, indent=1)


if __name__ == "__main__":
    main()
