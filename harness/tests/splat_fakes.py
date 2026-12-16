# User intent: ONE set of fake Blender / Brush / splat-transform binaries shared by the splat job and splat-bench
# tests, so the real subprocess plumbing (argv, logs, kills) is exercised without a GPU or a Blender install.
"""Fake tools for test_splat_job.py and test_splat_bench.py."""
import json
import sys
import textwrap
import types
from pathlib import Path

from blenderbench import jobs, splat
from blenderbench.config import SplatSettings

FAKE_BLENDER = textwrap.dedent('''
    import json, os, sys
    import re
    argv = sys.argv[1:]
    if "--python-expr" in argv and "prune_ply" in argv[argv.index("--python-expr") + 1]:
        # the bench's prune stage: splat_floaters.prune_ply(ply_in, ply_out, free_space, min_opacity=..); json.dump(.., out)
        expr = argv[argv.index("--python-expr") + 1]
        strs = [json.loads(s) for s in re.findall(r'"(?:[^"\\\\]|\\\\.)*"', expr)]
        _spike, ply_in, ply_out, free, out_json = strs
        with open(os.environ["FAKE_CALLS"], "a") as f:
            f.write(json.dumps({"tool": "blender", "script": "prune_ply", "args": [ply_in, ply_out, free, out_json]}) + "\\n")
        if os.environ.get("FAKE_FAIL") == "prune_ply":
            sys.exit(6)
        open(ply_out, "wb").write(b"ply\\nformat binary_little_endian 1.0\\nelement vertex 1000\\nend_header\\n")
        json.dump({"kept": 1000, "pruned": 234, "pruned_mass_frac": 0.02}, open(out_json, "w"))
        sys.exit(0)
    if "--python-expr" in argv:  # the bench's contact sheet: montage.contact_sheet(pairs, out)
        expr = argv[argv.index("--python-expr") + 1]
        out = json.loads(re.search(r', ("(?:[^"\\\\]|\\\\.)*")\\)$', expr).group(1))
        with open(os.environ["FAKE_CALLS"], "a") as f:
            f.write(json.dumps({"tool": "blender", "script": "contact_sheet", "args": [out]}) + "\\n")
        if os.environ.get("FAKE_FAIL") == "contact_sheet":
            sys.exit(5)
        open(out, "wb").write(b"contact")
        sys.exit(0)
    script = os.path.basename(argv[argv.index("--python") + 1])
    args = argv[argv.index("--") + 1:]
    def opt(name, default=None):
        return args[args.index(name) + 1] if name in args else default
    with open(os.environ["FAKE_CALLS"], "a") as f:
        f.write(json.dumps({"tool": "blender", "script": script, "args": args}) + "\\n")
    if os.environ.get("FAKE_FAIL") == script:
        print("Traceback (most recent call last):")
        print("RuntimeError: boom from fake " + script)
        sys.exit(3)
    if os.environ.get("FAKE_SCRIPT_ERROR") == script:   # Blender exits 0 after an exception in a --python script
        print("Traceback (most recent call last):")
        print("MemoryError: fake " + script)
        sys.exit(0)
    if script == "render_views.py":
        out, n, every = opt("--out"), int(opt("--views")), int(opt("--heldout-every", "10"))
        planner = opt("--planner", "")
        assert "--transparent" in args
        file_views = json.load(open(planner[5:]))["views"] if planner.startswith("file:") else None
        if file_views is not None:
            n = len(file_views)
        base = json.load(open(opt("--extend")))["views"] if opt("--extend") else []  # kept verbatim, first
        if base and len(base) > n:
            print("SystemExit: --extend: the base set already has %d views" % len(base))
            sys.exit(7)
        reuse = opt("--reuse-from")
        reused = rendered = 0
        anchor_items, anchor_plan = [], []  # --anchors: each anchor's own pose first, then its neighbours (view_planner)
        if opt("--anchors"):
            spec = json.load(open(opt("--anchors")))
            anchor_items = spec["items"]
            total = min(int(round(spec["frac"] * (n - len(base)))), len(anchor_items) * spec["per_max"])
            total = max(total, len(anchor_items))
            for k, it in enumerate(anchor_items):
                for j in range(total // len(anchor_items) + (1 if k < total % len(anchor_items) else 0)):
                    anchor_plan.append((it["id"], j == 0))
        os.makedirs(os.path.join(out, "images"), exist_ok=True)
        os.makedirs(os.path.join(out, "sparse", "0"), exist_ok=True)
        views, cams, imgs = [], [], []
        for i in range(n):
            name = "view_%04d.png" % i
            dst = os.path.join(out, "images", name)
            src = os.path.join(reuse, "images", name) if reuse and i < len(base) else None
            if src and os.path.isfile(src):
                if os.path.exists(dst):
                    os.remove(dst)
                os.link(src, dst)  # the real render_keys hard-links a matching image
                reused += 1
            else:
                with open(dst, "wb") as f:
                    f.write(b"png" + bytes([i % 256]))
                rendered += 1
            if i < len(base):
                views.append(dict(base[i]))
                cams.append("%d PINHOLE 64 64 50 50 32 32" % (i + 1))
                imgs.append("%d 1 0 0 0 0 0 0 %d %s\\n" % (i + 1, i + 1, name))
                continue
            if anchor_items and len(base) <= i < len(base) + len(anchor_plan):
                aid, first = anchor_plan[i - len(base)]
                views.append({"name": name, "kind": "anchor" if first else "anchor_nb", "picked_by": "anchor", "anchor": aid,
                              "hfov_deg": 50.0, "matrix_world": [[1, 0, 0, 3.0 + i], [0, 1, 0, 1.5], [0, 0, 1, 1.5], [0, 0, 0, 1]]})
                cams.append("%d PINHOLE 64 64 50 50 32 32" % (i + 1))
                imgs.append("%d 1 0 0 0 0 0 0 %d %s\\n" % (i + 1, i + 1, name))
                continue
            if file_views is not None:
                kind = file_views[i]["kind"]
            elif planner.startswith("importance"):
                kind = "hero" if i == 0 else ["hero_nb", "orbit", "idle", "fly", "context"][i % 5]
            else:
                kind = "hero" if i == 0 else "hero_nb"
            views.append({"name": name, "kind": kind, "pitch_deg": 10.0 if i % 4 == 1 else -5.0,
                          "matrix_world": [[1, 0, 0, i % 4 + 0.5], [0, 1, 0, 1.5], [0, 0, 1, 1.5], [0, 0, 0, 1]]})
            cams.append("%d PINHOLE 64 64 50 50 32 32" % (i + 1))
            imgs.append("%d 1 0 0 0 0 0 0 %d %s\\n" % (i + 1, i + 1, name))
        with open(os.path.join(out, "sparse", "0", "cameras.txt"), "w") as f:
            f.write("# c\\n" + "\\n".join(cams) + "\\n")
        with open(os.path.join(out, "sparse", "0", "images.txt"), "w") as f:
            f.write("# i\\n" + "\\n".join(imgs))
        with open(os.path.join(out, "sparse", "0", "points3D.txt"), "w") as f:
            f.write("# p\\n1 0 0 0 1 1 1 0\\n")
        held = [v["name"] for j, v in enumerate(views) if v["kind"] == "anchor"
                or (every > 0 and v["kind"] not in ("hero", "anchor_nb") and j % every == 0)]
        meta = {"plan": {"lookup_frac": 0.2, "context_frac": 0.1, "outside_frac": 0.9}} if planner.startswith("importance") else {}
        if base:
            meta["extended_from"] = {"views": len(base)}
        if opt("--error-from"):  # the error-driven share: the first new views, as render_views tags them
            assert os.path.isfile(opt("--error-from")) and base
            n_err = int(round(float(opt("--error-frac")) * (n - len(base) - len(anchor_plan))))
            for v in views[len(base) + len(anchor_plan):len(base) + len(anchor_plan) + n_err]:
                v["picked_by"] = "error"
            meta.setdefault("plan", {})["error"] = {"n": n_err, "by": "probed error" if int(opt("--error-probes")) else "cheap score",
                                                    "probes": {"candidates": int(opt("--error-probes"))}}
            if os.environ.get("FAKE_ERROR_FAILED"):  # the real planner's fallback: coverage takes the share
                for v in views[len(base):]:
                    v.pop("picked_by", None)
                meta["plan"]["error"] = {"n": 0, "picked": 0, "failed": os.environ["FAKE_ERROR_FAILED"]}
        if anchor_items:
            counts = {}
            for aid, _first in anchor_plan:
                counts[aid] = counts.get(aid, 0) + 1
            meta.setdefault("plan", {})["anchors"] = {"n": len(anchor_plan), "order": [a for a, _f in anchor_plan],
                                                       "items": [{"id": i["id"], "asked": counts.get(i["id"], 0),
                                                                  "n": counts.get(i["id"], 0)} for i in anchor_items]}
        if reuse:
            meta["reused_views"] = reused
        meta["rendered_views"] = rendered
        with open(os.path.join(out, "views.json"), "w") as f:
            json.dump({"res": int(opt("--res")), "samples": int(opt("--samples")), "views": views, "heldout": held,
                       "backend": "FAKE", "hero_target": [0, 0, 0], **meta}, f)
        if planner.startswith("importance"):
            open(os.path.join(out, "free_space.npz"), "wb").write(b"plan-free")
    elif script == "probe_views.py":
        n = int(opt("--n"))
        cycle = ["orbit", "hero_nb", "idle", "orbit", "fly", "context", "orbit", "fly", "hero_nb"]
        views = [{"name": "probe_%02d.png" % i, "kind": cycle[(i - 1) % 9] if i else "hero",
                  "component": cycle[(i - 1) % 9] if i else "hero",
                  "matrix_world": [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]], "hfov_deg": 50.0,
                  "shift": [0.0, 0.0], "pitch_deg": float(i * 3 - 10)} for i in range(n)]
        weights = {"hero": 0.15, "hero_nb": 0.3, "idle": 0.15, "orbit": 0.2, "fly": 0.1, "context": 0.1}
        json.dump({"res": 1024, "source": "v", "seed": int(opt("--seed")), "views": views,
                   "viewer_dist": {"weights": weights}}, open(opt("--out"), "w"))
        # a real (tiny) free_space.npz: 4^3 grid of 1 m cells at the origin, voxels with x < 2 reachable
        import zipfile
        def npy(raw, descr, shape):
            hdr = "{'descr': '%s', 'fortran_order': False, 'shape': %s, }" % (descr, shape)
            hdr += " " * ((64 - (10 + len(hdr) + 1) % 64) % 64) + chr(10)
            return bytes([0x93]) + b"NUMPY" + bytes([1, 0]) + len(hdr).to_bytes(2, "little") + hdr.encode() + raw
        import struct
        bits = bytearray(8)
        for x in range(2):
            for y in range(4):
                for z in range(4):
                    flat = (x * 4 + y) * 4 + z
                    bits[flat >> 3] |= 0x80 >> (flat & 7)
        with zipfile.ZipFile(opt("--free-space"), "w") as zf:
            zf.writestr("origin.npy", npy(struct.pack("<3d", 0, 0, 0), "<f8", "(3,)"))
            zf.writestr("cell.npy", npy(struct.pack("<d", 1.0), "<f8", "()"))
            zf.writestr("dims.npy", npy(struct.pack("<3q", 4, 4, 4), "<i8", "(3,)"))
            zf.writestr("reachable.npy", npy(bytes(bits), "|u1", "(8,)"))
    elif script == "splat_floaters.py" and "--prune" in args:
        with open(opt("--prune"), "wb") as f:
            f.write(b"ply\\nformat binary_little_endian 1.0\\nelement vertex 1000\\nend_header\\n")
        json.dump({"kept": 1000, "pruned": 234, "pruned_mass_frac": 0.05, "min_opacity": float(opt("--min-opacity"))},
                  open(opt("--out"), "w"))
    elif script == "splat_floaters.py":
        json.dump({"mass_frac": 0.01, "count": 3, "volume_mass": 0.0, "particle_mass": 0.0, "n_splats": 1234},
                  open(opt("--out"), "w"))
    elif script == "sky_equirect.py":
        with open(opt("--out"), "wb") as f:
            f.write(b"sky")
    elif script == "score_anchors.py":
        after = "after" in os.path.basename(opt("--out"))
        vs = [v for v in json.load(open(opt("--views")))["views"] if v.get("kind") == "anchor"]
        p = float(os.environ.get("FAKE_ANCHOR_AFTER" if after else "FAKE_ANCHOR_BEFORE", "27.5" if after else "24.0"))
        json.dump({"size": 256, "views": [{"anchor": v["anchor"], "name": v["name"], "psnr": p - 3, "psnr_masked": p}
                                          for v in vs]}, open(opt("--out"), "w"))
    elif script == "score_heldout.py":
        manifest = json.load(open(opt("--manifest")))
        psnr = float(os.environ.get("FAKE_PSNR", "30"))
        kinds = {}
        if opt("--views") and os.path.exists(opt("--views")):
            kinds = {v["name"]: v.get("kind") for v in json.load(open(opt("--views")))["views"]}
        rows = [{"name": os.path.basename(m["source"]), "kind": kinds.get(os.path.basename(m["source"]), "hero_nb"),
                 "psnr": psnr + 3, "psnr_masked": psnr, "coverage": 0.5} for m in manifest["images"] if m["eval"]]
        per = {}
        for r in rows:
            per.setdefault(r["kind"], []).append(r)
        per = {k: {"n": len(v), "psnr": psnr + 3, "psnr_masked": psnr, "ssim": 0.9, "psnr_min": psnr + 3}
               for k, v in per.items()}
        out = {"n": len(rows), "missing": [], "psnr_mean": psnr + 3, "psnr_min": psnr + 3,
               "psnr_masked_mean": psnr, "psnr_masked_min": psnr, "per_component": per, "views": rows}
        if opt("--weights"):
            out["v_weighted_psnr"] = psnr + 3
            out["v_weighted_ssim"] = 0.9
        json.dump(out, open(opt("--out"), "w"))
''')

FAKE_BRUSH = textwrap.dedent('''
    import json, os, sys
    args = sys.argv[1:]
    def opt(name, default=None):
        return args[args.index(name) + 1] if name in args else default
    init = os.path.join(args[0], "init.ply")
    with open(os.environ["FAKE_CALLS"], "a") as f:
        f.write(json.dumps({"tool": "brush", "args": args,
                            "init_ply": open(init, "rb").read().decode("latin-1") if os.path.exists(init) else None}) + "\\n")
    if os.environ.get("FAKE_FAIL") == "brush":
        print("Error: boom from fake brush")
        sys.exit(2)
    data, out, steps = args[0], opt("--export-path"), opt("--total-steps")
    os.makedirs(out, exist_ok=True)
    count = 0 if os.environ.get("FAKE_BRUSH_EMPTY") else int(os.environ.get("FAKE_BRUSH_SPLATS", "1234"))
    with open(os.path.join(out, opt("--export-name")), "wb") as f:
        f.write(b"ply\\nformat binary_little_endian 1.0\\nelement vertex %d\\nend_header\\n" % count)
    k = opt("--eval-split-every")
    if k and "--eval-save-to-disk" in args:
        names = sorted(os.listdir(os.path.join(data, "images")))
        os.makedirs(os.path.join(out, "eval_" + steps), exist_ok=True)
        for i, n in enumerate(names):
            if i % int(k) == 0:
                open(os.path.join(out, "eval_" + steps, os.path.splitext(n)[0] + ".png"), "wb").write(b"e")
''')

FAKE_ST = textwrap.dedent('''
    import json, os, sys
    args = sys.argv[1:]
    with open(os.environ["FAKE_CALLS"], "a") as f:
        f.write(json.dumps({"tool": "splat-transform", "args": args}) + "\\n")
    if os.environ.get("FAKE_FAIL") == "splat-transform":
        print("Error: boom from fake splat-transform")
        sys.exit(4)
    out = args[-1]
    os.makedirs(os.path.dirname(out), exist_ok=True)
    if out.endswith("lod-meta.json"):
        os.makedirs(os.path.join(os.path.dirname(out), "0_0"), exist_ok=True)
        open(os.path.join(os.path.dirname(out), "0_0", "meta.json"), "w").write("{}")
        open(out, "w").write(json.dumps({"lodLevels": 4}))
    else:
        open(out, "wb").write(b"ply\\nelement vertex 300\\nend_header\\n")
''')


def make_env(tmp_path, monkeypatch, job="splat"):
    """A run dir, fake tools and a fake config wired into blenderbench; returns a namespace with go/log/reset."""
    import os
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, src in (("blender.py", FAKE_BLENDER), ("brush.py", FAKE_BRUSH), ("st.py", FAKE_ST)):
        (bin_dir / name).write_text(src, encoding="utf-8")
    calls = tmp_path / "calls.jsonl"
    monkeypatch.setenv("FAKE_CALLS", str(calls))
    for var in ("FAKE_FAIL", "FAKE_PSNR", "FAKE_ANCHOR_BEFORE", "FAKE_ANCHOR_AFTER", "FAKE_BRUSH_EMPTY", "FAKE_BRUSH_SPLATS", splat.WORK_DIR_ENV, splat.JOB_ID_ENV):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setattr(splat, "MIN_FREE_GB_RUNS_DRIVE", 0.0)  # this PC's free space must not matter
    run = tmp_path / "runs" / "task__model__r1__20261123-000000"
    run.mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"BLENDER-fake")
    (run / "metrics.json").write_text(json.dumps({"task": "no-such-task", "status": "ok"}), encoding="utf-8")
    tools = splat.Tools([sys.executable, str(bin_dir / "blender.py")], [sys.executable, str(bin_dir / "brush.py")],
                        [sys.executable, str(bin_dir / "st.py")])
    # The splat defaults are pinned here (not the committed config.toml [splat]), so these tests do not move
    # when the production default does; tests that build splat.Params by hand match them.
    pinned = SplatSettings(steps=15000, views=200, resolution=1024, hero_budget=0.4, planner="coverage",
                           samples=splat.SAMPLES, growth_grad_threshold=None, growth_select_fraction=None,
                           growth_stop_iter=None)
    config = types.SimpleNamespace(blender_exe=Path("blender.exe"), runs_root=tmp_path / "runs",
                                   tasks_root=tmp_path / "tasks", capture=None, splat=pinned)
    monkeypatch.setattr(jobs, "_config", lambda: config)
    monkeypatch.setattr(splat, "resolve_tools", lambda cfg: tools)
    ns = types.SimpleNamespace(run=run, calls=calls, tools=tools, config=config)

    def go(**params):
        merged = {"views": 20, "steps": 1000, **params}
        return jobs.run_job(job, run, merged)

    def log():
        if not calls.exists():
            return []
        return [json.loads(ln) for ln in calls.read_text().splitlines() if ln.strip()]

    def reset():
        calls.unlink(missing_ok=True)

    ns.go, ns.log, ns.reset = go, log, reset
    return ns
