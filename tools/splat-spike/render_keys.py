# User intent: decide, per rendered training view, whether an existing image can stand in for a render (same
# pose and settings), so a resumed or upgraded splat renders only the views it lacks. No bpy: render_views.py uses it
# inside Blender and the harness tests import it directly.
"""Per-view render keys for render_views.py (--resume, --reuse-from).

render_sig.json in a render_views output dir: {"schema": 1, "keys": {view name: key}}, written before rendering, so
every image in that dir is the render of its key. Older dirs hold render_sig.txt, one signature of the whole set; such
a dir is still trusted when that signature verifies against its own views.json.
"""
import hashlib
import json
import os
import shutil


def legacy_render_sig(res, samples, transparent, frame, no_denoise, no_volumes, view_meta):
    """The whole-set signature render_sig.txt held before per-view keys (kept to trust older datasets)."""
    knobs = {}
    if no_denoise:
        knobs["denoise"] = False
    if no_volumes:
        knobs["volumes"] = False
    if any(v.get("res", res) != res for v in view_meta):
        knobs["res"] = [v.get("res", res) for v in view_meta]
    key = json.dumps({"res": res, "samples": samples, "transparent": bool(transparent),
                      "frame": frame, "views": [(v["name"], v["matrix_world"], v["hfov_deg"], v["shift"])
                                                for v in view_meta], **knobs}, sort_keys=True)
    return hashlib.sha1(key.encode("utf-8")).hexdigest()


def render_common(res, samples, transparent, frame, no_denoise=False, no_volumes=False):
    """Render settings every image of a set shares; part of each view's key."""
    c = {"res": res, "samples": samples, "transparent": bool(transparent), "frame": frame}
    if no_denoise:
        c["denoise"] = False
    if no_volumes:
        c["volumes"] = False
    return c


def view_key(common, vm):
    """What one rendered image depends on besides the scene file (the splat job guards that): the shared render
    settings, its pose, FOV, shift and size. Equal keys = an interchangeable image, whatever the view is named."""
    key = {**common, "res": vm.get("res", common["res"]),
           "pose": [vm["matrix_world"], vm["hfov_deg"], vm["shift"]]}
    return hashlib.sha1(json.dumps(key, sort_keys=True).encode("utf-8")).hexdigest()


def dataset_keys(d):
    """{view name: key} of the finished images of render_views output dir d that are known to match their key:
    its render_sig.json, else (a dataset rendered before per-view keys) its render_sig.txt when that still verifies
    against its own views.json. {} when nothing can be trusted."""
    sig_json = os.path.join(d, "render_sig.json")
    if os.path.exists(sig_json):
        try:
            with open(sig_json) as f:
                keys = json.load(f).get("keys")
            return dict(keys) if isinstance(keys, dict) else {}
        except (OSError, ValueError):
            return {}
    sig_txt, vj = os.path.join(d, "render_sig.txt"), os.path.join(d, "views.json")
    if not (os.path.exists(sig_txt) and os.path.exists(vj)):
        return {}
    try:
        with open(vj) as f:
            meta = json.load(f)
        old = open(sig_txt).read().strip()
        views, res, samples = meta["views"], meta["res"], meta["samples"]
    except (OSError, ValueError, KeyError):
        return {}
    knobs = meta.get("render_knobs") or {}
    nd, nv = knobs.get("denoise") is False, "volumes" in knobs
    for frame in dict.fromkeys((meta.get("frame"), None)):  # the old key held --frame, None when it was not passed
        if legacy_render_sig(res, samples, meta.get("transparent"), frame, nd, nv, views) == old:
            common = render_common(res, samples, meta.get("transparent"), meta.get("frame"), nd, nv)
            return {v["name"]: view_key(common, v) for v in views}
    return {}


def _link_or_copy(src, dst):
    """Hard link (no extra disk when the source set is on the same drive), else a copy; atomic for readers."""
    tmp = dst[:-4] + ".partial.png"
    if os.path.exists(tmp):
        os.remove(tmp)
    try:
        os.link(src, tmp)
    except OSError:
        shutil.copyfile(src, tmp)
    os.replace(tmp, dst)


def prepare_resume(a, view_meta, img_dir, frame):
    """Names of images that need no render: kept from an earlier, interrupted render into this dir (--resume), or
    taken from another dataset (--reuse-from), each only when its per-view key matches (render_sig.json); any other
    leftover image is deleted, so a changed plan never trains on stale views. Returns (kept, reused)."""
    common = render_common(a.res, a.samples, a.transparent, frame, a.no_denoise, a.no_volumes)
    if getattr(a, "sky_shells", None):
        common["sky_shells"] = a.sky_shells
    want = {vm["name"]: view_key(common, vm) for vm in view_meta}
    out_dir = os.path.dirname(img_dir)
    have = {}
    if a.resume:
        have = dataset_keys(out_dir) if os.path.exists(os.path.join(out_dir, "render_sig.json")) else {}
        legacy = os.path.join(out_dir, "render_sig.txt")
        if not have and "sky_shells" not in common and os.path.exists(legacy) and open(legacy).read().strip() == legacy_render_sig(
                a.res, a.samples, a.transparent, a.frame, a.no_denoise, a.no_volumes, view_meta):
            have = dict(want)  # an interrupted render of exactly this set by the pre-key code
    kept = set()
    for fn in os.listdir(img_dir):
        if fn in want and have.get(fn) == want[fn]:
            kept.add(fn)
        else:
            os.remove(os.path.join(img_dir, fn))  # stale view or a torn .partial.png
    reused = set()
    if a.reuse_from:
        src_dir = os.path.join(a.reuse_from, "images")
        by_key = {k: n for n, k in dataset_keys(a.reuse_from).items() if os.path.isfile(os.path.join(src_dir, n))}
        for name, k in want.items():
            if name not in kept and k in by_key:
                _link_or_copy(os.path.join(src_dir, by_key[k]), os.path.join(img_dir, name))
                reused.add(name)
    # Written before rendering: every image in this dir from now on is rendered for (or reused at) its key here.
    with open(os.path.join(out_dir, "render_sig.json"), "w") as f:
        json.dump({"schema": 1, "keys": want}, f)
    legacy = os.path.join(out_dir, "render_sig.txt")
    if os.path.exists(legacy):
        os.remove(legacy)
    if kept:
        print("[splat] resume: %d of %d views already rendered" % (len(kept), len(view_meta)), flush=True)
    if reused:
        print("[splat] reuse: %d of %d views taken from %s" % (len(reused), len(view_meta), a.reuse_from), flush=True)
    return kept, reused

