# User intent: compare camera plans fairly - give every plan's Brush training run the SAME held-out and probe
# views, by merging a plan's training views with shared eval views into one COLMAP set ordered so that Brush's
# --eval-split-every picks exactly the shared views.
"""python eval_dataset.py --train PLAN_DIR [--drop view_0000.png] [--drop-heldout] --eval heldout=DIR --eval probe=DIR --out OUT
   python eval_dataset.py --split DATA_DIR --out OUT     # one dataset, its views.json "heldout" as the eval split

Each DIR is a render_views.py output (images/, sparse/0/, views.json). Output OUT has images/ (hard links),
sparse/0/{cameras,images,points3D}.txt (points3D from the train dir) and eval_manifest.json, and prints the
--eval-split-every value to pass to Brush. Images are named NNNN__<tag>__<source name>; the tag is
'train', 'hero' (an eval set's view_0000 hero), the eval set's name, or the view kind for probe_* views.
Brush orders by name and image order alike here, so either convention selects the same eval views.
An eval spec may end in "#heldout" or "#heldout:N": only that dir's views.json "heldout" views (the first N by name)
are eval views, so a plan's QA views can be scored next to the probes while the rest of the dir trains.
--drop-heldout leaves out the train dir's own views.json "heldout" list (the QA views a plan is rendered with),
so the plan trains on exactly its training views and only the --eval sets are held out.
"""
import argparse
import json
import os
import shutil


def read_model(d):
    sp = os.path.join(d, "sparse", "0")
    cams, imgs = {}, {}
    for ln in open(os.path.join(sp, "cameras.txt")):
        if ln.strip() and not ln.startswith("#"):
            f = ln.split()
            cams[f[0]] = f[1:]
    lines = [ln.rstrip("\n") for ln in open(os.path.join(sp, "images.txt")) if not ln.startswith("#")]
    for ln in lines:
        f = ln.split()
        if len(f) >= 10:
            imgs[f[9]] = (f[1:8], cams[f[8]])
    kinds = {v["name"]: v["kind"] for v in json.load(open(os.path.join(d, "views.json")))["views"]}
    return imgs, kinds


def layout(n_train, n_eval):
    """Smallest k such that eval at 0,k,2k,.. and train filling the gaps uses every image exactly once."""
    for k in range(2, n_train + 2):
        if (n_eval - 1) * (k - 1) <= n_train <= n_eval * (k - 1):
            return k
    raise SystemExit("no split-every layout for %d train + %d eval; change the eval count" % (n_train, n_eval))


def fit_layout(n_train, n_eval):
    """(k, m): the most held-out views m <= n_eval that Brush 0.3 can split exactly. Brush sorts images by
    name and evaluates index i when i % k == 0 (brush-dataset formats/colmap.rs, --eval-split-every), so
    n_train + m images give ceil((n_train + m) / k) evals, and only some (n_train, m) pairs have such a k
    (200 + 22 has none; 200 + 21 does, k = 11). m = 1 always fits (k = n_train + 1)."""
    for m in range(n_eval, 0, -1):
        for k in range(2, n_train + 2):
            if (m - 1) * (k - 1) <= n_train <= m * (k - 1):
                return k, m
    return None, 0


def interleave(train, evals):
    """(split_every, order): evals at 0, k, 2k, ... with the train images filling the gaps."""
    if not evals:
        return None, list(train)
    k = layout(len(train), len(evals))
    order, ti = [], iter(train)
    for e in evals:
        order.append(e)
        for _ in range(k - 1):
            nxt = next(ti, None)
            if nxt is not None:
                order.append(nxt)
    order.extend(ti)
    assert len(order) == len(train) + len(evals)
    return k, order


def write_dataset(order, k, points_from, out):
    """Hard-link (else copy) the ordered images into OUT as a COLMAP text model; returns the manifest."""
    os.makedirs(os.path.join(out, "images"), exist_ok=True)
    os.makedirs(os.path.join(out, "sparse", "0"), exist_ok=True)
    cam_l, img_l, manifest = [], [], []
    for i, (src, n, tag, (pose, cam)) in enumerate(order):
        name = "%04d__%s__%s" % (i, tag, n)
        dst = os.path.join(out, "images", name)
        if os.path.exists(dst):
            os.remove(dst)
        try:
            os.link(src, dst)
        except OSError:
            shutil.copyfile(src, dst)
        cam_l.append("%d %s" % (i + 1, " ".join(cam)))
        img_l.append("%d %s %d %s\n" % (i + 1, " ".join(pose), i + 1, name))
        manifest.append({"name": name, "tag": tag, "eval": bool(k) and i % k == 0 and tag != "train",
                         "source": src})
    if k:
        assert all(m["eval"] == (i % k == 0) for i, m in enumerate(manifest)), "layout broke the split"
    sp = os.path.join(out, "sparse", "0")
    with open(os.path.join(sp, "cameras.txt"), "w") as f:
        f.write("# Camera list: CAMERA_ID MODEL WIDTH HEIGHT PARAMS[]\n" + "\n".join(cam_l) + "\n")
    with open(os.path.join(sp, "images.txt"), "w") as f:
        f.write("# IMAGE_ID QW QX QY QZ TX TY TZ CAMERA_ID NAME / POINTS2D\n")
        for ln in img_l:
            f.write(ln + "\n")
    shutil.copyfile(os.path.join(points_from, "sparse", "0", "points3D.txt"), os.path.join(sp, "points3D.txt"))
    n_eval = sum(1 for m in manifest if m["eval"])
    result = {"split_every": k, "n_train": len(manifest) - n_eval, "n_eval": n_eval, "images": manifest}
    with open(os.path.join(out, "eval_manifest.json"), "w") as f:
        json.dump(result, f, indent=1)
    return result


def split_dataset(data, out):
    """One render_views.py dataset -> a Brush set whose --eval-split-every picks exactly its eval views:
    the views.json "heldout" list (QA only), less the few dropped when Brush cannot split that count
    (fit_layout). Everything else trains, the hero included (production rule: the hero is never held
    out). Used by the runner's splat job."""
    imgs, kinds = read_model(data)
    held = set(json.load(open(os.path.join(data, "views.json"))).get("heldout", []))
    if held & {n for n, kind in kinds.items() if kind == "hero"}:
        raise SystemExit("the hero view must be trained, not held out")
    train = [(os.path.join(data, "images", n), n, "train", imgs[n]) for n in sorted(imgs) if n not in held]
    evals = [(os.path.join(data, "images", n), n, "heldout", imgs[n]) for n in sorted(imgs) if n in held]
    # Brush can only split some counts exactly: keep the most held-out views a layout exists for, dropping
    # the rest (never trained either). Hero-neighbourhood views go last: the floater check needs them.
    _k, m = fit_layout(len(train), len(evals))
    by_drop = sorted(range(len(evals)), key=lambda i: (kinds.get(evals[i][1]) == "hero_nb", -i))
    dropped = {evals[i][1] for i in by_drop[:len(evals) - m]}
    evals = [e for e in evals if e[1] not in dropped]
    k, order = interleave(train, evals)
    if os.path.isdir(os.path.join(out, "images")):  # a rebuild never keeps images of an older split
        for fn in os.listdir(os.path.join(out, "images")):
            os.remove(os.path.join(out, "images", fn))
    result = write_dataset(order, k, data, out)
    result["dropped_heldout"] = sorted(dropped)
    with open(os.path.join(out, "eval_manifest.json"), "w") as f:
        json.dump(result, f, indent=1)
    return result


def build_eval_dataset(train_dir, eval_specs, out, drop=(), drop_heldout=False):
    """A plan's training views plus shared eval sets ("TAG=DIR") as one Brush set; (split_every, n_train, n_eval)."""
    drop = set(drop)
    if drop_heldout:
        drop |= set(json.load(open(os.path.join(train_dir, "views.json"))).get("heldout", []))
    timgs, _ = read_model(train_dir)
    train = [(os.path.join(train_dir, "images", n), n, "train", timgs[n]) for n in sorted(timgs) if n not in drop]
    evals = []
    for spec in eval_specs:
        tag, d = spec.split("=", 1)
        only = None
        if "#heldout" in d:
            d, _, mod = d.partition("#heldout")
            only = sorted(json.load(open(os.path.join(d, "views.json"))).get("heldout", []))
            if mod.startswith(":"):
                only = only[:int(mod[1:])]
        imgs, kinds = read_model(d)
        for n in sorted(imgs):
            if only is not None and n not in only:
                continue
            t = "hero" if kinds.get(n) == "hero" else (kinds[n] if kinds.get(n, "").startswith("probe") else tag)
            evals.append((os.path.join(d, "images", n), n, t, imgs[n]))
    k, order = interleave(train, evals)
    write_dataset(order, k, train_dir, out)
    return k, len(train), len(evals)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--train", help="plan dir whose views train (with --eval sets)")
    ap.add_argument("--drop", action="append", default=[], help="train image names to leave out (e.g. the hero)")
    ap.add_argument("--eval", action="append", default=[], help="TAG=DIR, in order")
    ap.add_argument("--drop-heldout", action="store_true",
                    help="also leave out the train dir's views.json 'heldout' views (neither trained nor evaluated)")
    ap.add_argument("--split", help="one dataset dir: hold out its views.json 'heldout' views, train the rest")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    if a.split:
        res = split_dataset(a.split, a.out)
        print("split_every=%s train=%d eval=%d -> %s" % (res["split_every"], res["n_train"], res["n_eval"], a.out))
        return
    if not a.train:
        ap.error("--train or --split is required")
    k, n_train, n_eval = build_eval_dataset(a.train, a.eval, a.out, a.drop, a.drop_heldout)
    print("split_every=%d train=%d eval=%d -> %s" % (k, n_train, n_eval, a.out))


if __name__ == "__main__":
    main()
