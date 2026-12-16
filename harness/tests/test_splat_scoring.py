"""User intent: pin the splat scoring tools (per-component PSNR/SSIM, floater mass, contact sheet) with synthetic
data so the benchmark's numbers can be trusted before any GPU run. Pure numpy tests skip when numpy is absent
(the harness env has none: run with `uv run --with numpy pytest`); the OIIO parts run in headless Blender
under BLENDERBENCH_IT=1.
"""
import importlib.util
import os
import struct
import subprocess
import textwrap
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")

SPIKE = Path(__file__).resolve().parents[2] / "tools" / "splat-spike"


def _load(name):
    spec = importlib.util.spec_from_file_location(name, SPIKE / (name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sh = _load("score_heldout")
fl = _load("splat_floaters")
mt = _load("montage")


def _psnr_of(a, b):
    return sh.psnr((a - b) ** 2)


def test_identical_images_score_perfect():
    img = np.random.default_rng(0).random((64, 64, 3)).astype(np.float32)
    assert _psnr_of(img, img) == 99.0
    assert sh.ssim(img, img) == pytest.approx(1.0, abs=1e-9)


def test_known_noise_level_psnr_and_ssim_drop():
    rng = np.random.default_rng(1)
    img = np.full((96, 96, 3), 0.5, np.float32)
    noise = rng.standard_normal(img.shape).astype(np.float32) * 0.05
    noisy = img + noise
    expected = -10 * np.log10(float((noise ** 2).mean()))
    assert _psnr_of(noisy, img) == pytest.approx(expected, abs=0.1)
    assert abs(expected - 26.02) < 0.3  # sigma 0.05 -> ~26 dB
    s = sh.ssim(noisy, img)
    assert 0.0 < s < 0.9


def test_summarize_per_component_weights_and_worst_decile():
    def row(kind, p, s):
        return {"kind": kind, "psnr": p, "psnr_masked": p + 1, "ssim": s, "l1": 0.01}
    rows = [row("hero", 30.0, 0.9)] + [row("orbit", 20.0 + i, 0.5) for i in range(10)]
    out = sh.summarize(rows, {"hero": 0.15, "orbit": 0.2, "fly": 0.1})  # fly absent: renormalised away
    assert out["per_component"]["hero"] == {"n": 1, "psnr": 30.0, "psnr_masked": 31.0, "ssim": 0.9, "psnr_min": 30.0}
    assert out["per_component"]["orbit"]["n"] == 10
    orbit_mean = 24.5
    assert out["v_weighted_psnr"] == pytest.approx((0.15 * 30 + 0.2 * orbit_mean) / 0.35, abs=1e-3)
    assert out["v_weighted_ssim"] == pytest.approx((0.15 * 0.9 + 0.2 * 0.5) / 0.35, abs=1e-3)
    assert out["worst_decile_psnr"] == pytest.approx(np.mean([20.0, 21.0]), abs=1e-3)  # ceil(11/10) = 2 views
    assert "v_weighted_psnr" not in sh.summarize(rows)


def _ply(path, splats):
    header = ("ply\nformat binary_little_endian 1.0\nelement vertex %d\nproperty float x\nproperty float y\n"
              "property float z\nproperty float opacity\nproperty float scale_0\nproperty float scale_1\n"
              "property float scale_2\nend_header\n" % len(splats))
    with open(path, "wb") as f:
        f.write(header.encode())
        for s in splats:
            f.write(struct.pack("<7f", *s))


def _free(path, dims=(20, 20, 20), occupied_slab_z=0, volume_box=None):
    occ = np.zeros(dims, bool)
    occ[:, :, occupied_slab_z] = True  # floor
    reach = ~occ
    vol = np.zeros(dims, bool)
    if volume_box:
        x, y, z = volume_box
        vol[x, y, z] = True
    pack = lambda g: np.packbits(g.ravel())
    np.savez(path, origin=np.zeros(3), cell=1.0, dims=np.array(dims), occupied=pack(occ), reachable=pack(reach),
             volume_mask=pack(vol), particle_mask=pack(np.zeros(dims, bool)), clearance=0.03)


def test_floater_mass_and_volume_split(tmp_path):
    _free(tmp_path / "f.npz", volume_box=(slice(15, 18), slice(15, 18), slice(15, 18)))
    logit = 0.0  # opacity 0.5 each
    _ply(tmp_path / "m.ply", [
        (5.5, 5.5, 1.5, logit, 0, 0, 0),    # on the floor surface (1 voxel above slab): not a floater
        (5.5, 5.5, 10.5, logit, 0, 0, 0),   # hanging in empty space: floater
        (16.5, 16.5, 16.5, logit, 0, 0, 0), # inside a volume: volume_mass, not a floater
    ])
    v = fl.read_ply(tmp_path / "m.ply")
    with np.load(tmp_path / "f.npz") as z:
        out = fl.floater_stats(np.stack([v["x"], v["y"], v["z"]], 1), v["opacity"], {k: z[k] for k in z.files})
    assert out["count"] == 1
    assert out["mass_frac"] == pytest.approx(1 / 3, abs=1e-5)
    assert out["volume_mass"] == pytest.approx(1 / 3, abs=1e-5)
    assert out["particle_mass"] == 0.0


def test_floaters_cli(tmp_path):
    import json
    import sys
    _free(tmp_path / "f.npz")
    _ply(tmp_path / "m.ply", [(5.5, 5.5, 10.5, 0.0, 0, 0, 0), (5.5, 5.5, 1.2, 0.0, 0, 0, 0)])
    subprocess.run([sys.executable, str(SPIKE / "splat_floaters.py"), "--ply", str(tmp_path / "m.ply"),
                    "--free-space", str(tmp_path / "f.npz"), "--out", str(tmp_path / "o.json")], check=True)
    assert json.load(open(tmp_path / "o.json"))["mass_frac"] == pytest.approx(0.5)


def _brush_ply(path, rows):
    """rows: (x, y, z, opacity_logit); Brush's property set and order (f_rest trimmed to 3), a comment line."""
    props = (["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2"] + ["f_rest_%d" % i for i in range(3)]
             + ["opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"])
    arr = np.zeros(len(rows), dtype=[(n, "<f4") for n in props])
    for i, (x, y, z, o) in enumerate(rows):
        arr["x"][i], arr["y"][i], arr["z"][i], arr["opacity"][i] = x, y, z, o
        arr["f_dc_0"][i] = i  # payload that must survive the copy
        arr["rot_0"][i] = 1.0
    header = "ply\nformat binary_little_endian 1.0\ncomment made by a test\nelement vertex %d\n" % len(rows)
    header += "".join("property float %s\n" % n for n in props) + "end_header\n"
    with open(path, "wb") as f:
        f.write(header.encode())
        f.write(arr.tobytes())


def test_prune_drops_only_bright_floaters_in_reachable_free_space(tmp_path):
    _free(tmp_path / "f.npz", volume_box=(slice(15, 18), slice(15, 18), slice(15, 18)))
    hi, lo = 2.0, -4.0  # sigmoid 0.88 / 0.018 against the 0.1 floor
    _brush_ply(tmp_path / "m.ply", [
        (5.5, 5.5, 10.5, hi),    # 0 floater, bright: pruned
        (5.5, 5.5, 11.5, lo),    # 1 floater, faint: kept
        (5.5, 5.5, 1.5, hi),     # 2 next to the floor surface: kept
        (16.5, 16.5, 16.5, hi),  # 3 inside a volume: kept
        (50.5, 5.5, 10.5, hi),   # 4 outside the grid: kept
        (-3.0, 5.5, 10.5, hi),   # 5 outside the grid (negative side): kept
    ])
    out = fl.prune_ply(str(tmp_path / "m.ply"), str(tmp_path / "p.ply"), str(tmp_path / "f.npz"), 0.1)
    assert out["kept"] == 5 and out["pruned"] == 1
    m = 1 / (1 + np.exp(-np.array([2.0, -4.0, 2.0, 2.0, 2.0, 2.0])))
    assert out["pruned_mass_frac"] == pytest.approx(m[0] / m.sum(), abs=1e-5)
    src, dst = fl.read_ply(tmp_path / "m.ply"), fl.read_ply(tmp_path / "p.ply")
    assert dst.dtype == src.dtype and len(dst) == 5  # every Brush property survives, in order
    assert list(dst["f_dc_0"]) == [1, 2, 3, 4, 5] and list(dst["rot_0"]) == [1.0] * 5
    assert b"comment made by a test" in open(tmp_path / "p.ply", "rb").read(200)
    assert not (tmp_path / "p.ply.tmp").exists()


def test_prune_floor_zero_drops_faint_floaters_too_and_empty_ply_is_fine(tmp_path):
    _free(tmp_path / "f.npz")
    _brush_ply(tmp_path / "m.ply", [(5.5, 5.5, 10.5, -6.0), (5.5, 5.5, 1.5, 3.0)])
    out = fl.prune_ply(str(tmp_path / "m.ply"), str(tmp_path / "p.ply"), str(tmp_path / "f.npz"), 0.0)
    assert (out["kept"], out["pruned"]) == (1, 1)
    _brush_ply(tmp_path / "e.ply", [])
    out = fl.prune_ply(str(tmp_path / "e.ply"), str(tmp_path / "pe.ply"), str(tmp_path / "f.npz"))
    assert out == {"kept": 0, "pruned": 0, "pruned_mass_frac": 0.0}


def test_prune_agrees_with_the_floater_grade(tmp_path):
    """Pruning everything above a zero floor removes exactly the mass floater_stats reports."""
    _free(tmp_path / "f.npz", volume_box=(slice(15, 18), slice(15, 18), slice(15, 18)))
    rows = [(5.5, 5.5, 10.5, 0.5), (7.5, 5.5, 12.5, 1.0), (5.5, 5.5, 1.5, 0.0), (16.5, 16.5, 16.5, 0.0)]
    _brush_ply(tmp_path / "m.ply", rows)
    v = fl.read_ply(tmp_path / "m.ply")
    with np.load(tmp_path / "f.npz") as z:
        stats = fl.floater_stats(np.stack([v["x"], v["y"], v["z"]], 1), v["opacity"], {k: z[k] for k in z.files})
    out = fl.prune_ply(str(tmp_path / "m.ply"), str(tmp_path / "p.ply"), str(tmp_path / "f.npz"), 0.0)
    assert out["pruned"] == stats["count"] == 2
    assert out["pruned_mass_frac"] == pytest.approx(stats["mass_frac"], abs=1e-5)


def test_prune_cli_and_blender_style_argv(tmp_path):
    import json
    import sys
    _free(tmp_path / "f.npz")
    _brush_ply(tmp_path / "m.ply", [(5.5, 5.5, 10.5, 2.0), (5.5, 5.5, 1.5, 2.0)])
    # Blender passes its own flags first; the script must read only what follows "--"
    subprocess.run([sys.executable, str(SPIKE / "splat_floaters.py"), "-b", "--factory-startup", "--", "--ply",
                    str(tmp_path / "m.ply"), "--free-space", str(tmp_path / "f.npz"), "--prune",
                    str(tmp_path / "p.ply"), "--min-opacity", "0.1", "--out", str(tmp_path / "o.json")],
                   check=True)
    res = json.load(open(tmp_path / "o.json"))
    assert (res["kept"], res["pruned"], res["min_opacity"]) == (1, 1, 0.1)
    assert len(fl.read_ply(tmp_path / "p.ply")) == 1


def test_build_sheet_layout_from_arrays():
    a = np.zeros((50, 80, 3), np.float32)
    b = np.ones((60, 60, 4), np.float32)
    sheet = mt.build_sheet([("x", a, b), ("y", b, a)], tile=32, header=8)
    assert sheet.shape == (2 * (8 + 32), 64, 3)
    assert sheet[8:40, 32:, :].min() == 1.0  # splat tile (opaque white over black) of row 0


@pytest.mark.skipif(os.environ.get("BLENDERBENCH_IT") != "1", reason="runs headless Blender (OIIO)")
def test_contact_sheet_and_score_cli_in_blender(tmp_path):
    import json
    from blenderbench.config import load_config
    exe = load_config(Path(__file__).resolve().parents[1] / "config.toml").blender_exe
    prep = tmp_path / "prep.py"
    prep.write_text(textwrap.dedent(f'''
        import sys, json, numpy as np, OpenImageIO as oiio
        sys.path.insert(0, r"{SPIKE}")
        import montage
        def save(p, arr):
            h, w, c = arr.shape
            b = oiio.ImageBuf(oiio.ImageSpec(w, h, c, oiio.UINT8))
            b.set_pixels(oiio.ROI(0, w, 0, h, 0, 1, 0, c), arr.astype(np.uint8))
            assert b.write(p)
        gt = np.full((40, 40, 3), 128, np.uint8)
        save(r"{tmp_path / 'gt.png'}", gt)
        save(r"{tmp_path / 'pred_same.png'}", gt)
        out = montage.contact_sheet([("probe1", r"{tmp_path / 'gt.png'}", r"{tmp_path / 'pred_same.png'}")],
                                    r"{tmp_path / 'sheet.png'}", tile=32, header=16)
        assert oiio.ImageInput.open(out) is not None
    '''))
    subprocess.run([str(exe), "--factory-startup", "-b", "-P", str(prep)], check=True, timeout=120)
    assert (tmp_path / "sheet.png").exists()
    (tmp_path / "ev").mkdir()
    (tmp_path / "ev" / "gt.png").write_bytes((tmp_path / "pred_same.png").read_bytes())
    (tmp_path / "man.json").write_text(json.dumps({"images": [
        {"name": "gt.png", "eval": True, "source": str(tmp_path / "gt.png")}]}))
    (tmp_path / "views.json").write_text(json.dumps({"views": [{"name": "gt.png", "kind": "orbit"}]}))
    subprocess.run([str(exe), "--factory-startup", "-b", "-P", str(SPIKE / "score_heldout.py"), "--",
                    "--manifest", str(tmp_path / "man.json"), "--eval-dir", str(tmp_path / "ev"),
                    "--views", str(tmp_path / "views.json"), "--weights", '{"orbit": 0.2}',
                    "--out", str(tmp_path / "o.json")], check=True, timeout=120)
    out = json.load(open(tmp_path / "o.json"))
    assert out["psnr_mean"] == 99.0 and out["ssim_mean"] == 1.0
    assert out["per_component"]["orbit"]["n"] == 1 and out["v_weighted_psnr"] == 99.0
