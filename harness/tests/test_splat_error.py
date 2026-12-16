# User intent: pin the splat-error scoring behind the error-driven extra-views planner (tools/splat-spike/splat_error.py)
# without Blender: the model.ply reader, the CPU rasteriser's camera convention and compositing, the per-view error,
# the cheap hole / blur / floater signals and the diverse top-K pick that turns errors into views.
# Run: uv run --with numpy python -m pytest tests/test_splat_error.py
import importlib.util
import math
import struct

import pytest

from blenderbench import splat

np = pytest.importorskip("numpy")  # as test_splat_scoring: the harness env has no numpy; run with uv run --with numpy python -m pytest

spec = importlib.util.spec_from_file_location("splat_error", splat.SPIKE_DIR / "splat_error.py")
se = importlib.util.module_from_spec(spec)
spec.loader.exec_module(se)

EYE = np.array([[1.0, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 5.0], [0, 0, 0, 1]])  # at z=5 looking down -z at the origin


def splats(xyz, opacity=0.9, sigma=0.05, rgb=(1.0, 0.0, 0.0)):
    xyz = np.atleast_2d(np.asarray(xyz, float))
    n = len(xyz)
    sig = np.broadcast_to(np.asarray(sigma, float).reshape(-1, 1) if np.ndim(sigma) else np.full((n, 1), sigma), (n, 3))
    col = np.broadcast_to(np.asarray(rgb, float), (n, 3))
    return se.make_splats(xyz, np.broadcast_to(opacity, n), sig, np.tile([1.0, 0, 0, 0], (n, 1)), col)


def write_ply(path, rows, extra=("nx", "f_rest_0")):
    names = list(se.USED) + list(extra)
    head = "ply\nformat binary_little_endian 1.0\ncomment brush\nelement vertex %d\n" % len(rows)
    head += "".join("property float %s\n" % n for n in names) + "end_header\n"
    with open(path, "wb") as f:
        f.write(head.encode())
        for r in rows:
            f.write(struct.pack("<%df" % len(names), *[r.get(n, 0.0) for n in names]))


def test_read_splats_decodes_the_brush_layout(tmp_path):
    p = tmp_path / "model.ply"
    logit = lambda o: math.log(o / (1 - o))  # noqa: E731
    write_ply(p, [{"x": 1, "y": 2, "z": 3, "opacity": logit(0.8), "scale_0": math.log(0.1), "scale_1": math.log(0.2),
                   "scale_2": math.log(0.3), "rot_0": 2.0, "f_dc_0": 1.0, "f_dc_1": 0.0, "f_dc_2": -1.0},
                  {"x": 9, "opacity": logit(0.001), "rot_0": 1.0}])  # below 1/255: dropped
    s = se.read_splats(p)
    assert s["n"] == 1 and s["n_file"] == 2
    assert s["xyz"][0].tolist() == [1, 2, 3] and s["opacity"][0] == pytest.approx(0.8)
    assert s["size"][0] == pytest.approx(0.3) and s["mid"][0] == pytest.approx(0.2)
    assert s["rgb"][0] == pytest.approx([0.5 + se.SH_C0, 0.5, 0.5 - se.SH_C0])
    assert np.diag(s["cov"][0]) == pytest.approx([0.01, 0.04, 0.09])  # normalised quaternion: identity


def test_read_splats_rejects_other_layouts(tmp_path):
    p = tmp_path / "a.ply"
    p.write_bytes(b"ply\nformat ascii 1.0\nelement vertex 0\nend_header\n")
    with pytest.raises(ValueError):
        se.read_splats(p)
    q = tmp_path / "b.ply"
    q.write_bytes(b"ply\nformat binary_little_endian 1.0\nelement vertex 0\nproperty float x\nend_header\n")
    with pytest.raises(ValueError, match="no y"):
        se.read_splats(q)


def test_camera_follows_the_colmap_convention_of_render_views():
    cam = se.camera(EYE, math.radians(90), 64)
    pr = se.project(splats([[0, 0, 0], [1, 0, 0], [0, 1, 0]]), cam)
    by_x = dict(zip(pr["idx"].tolist(), zip(pr["u"].tolist(), pr["v"].tolist())))
    assert by_x[0] == pytest.approx((32, 32))
    assert by_x[1][0] > 32 and by_x[1][1] == pytest.approx(32)  # +x right
    assert by_x[2][1] < 32  # +y up = smaller row
    shifted = se.camera(EYE, math.radians(90), 64, shift=(0.25, 0.0))
    assert se.project(splats([[0, 0, 0]]), shifted)["u"][0] == pytest.approx(32 - 16)


def test_rasterize_composites_front_to_back_whatever_the_input_order():
    cam = se.camera(EYE, math.radians(40), 32)
    front = splats([[0, 0, 1.0]], opacity=0.99, sigma=0.3, rgb=(1, 0, 0))
    back = splats([[0, 0, 0.0]], opacity=0.99, sigma=0.3, rgb=(0, 1, 0))
    out = []
    for a, b in ((front, back), (back, front)):
        both = {k: (np.concatenate([a[k], b[k]]) if isinstance(a[k], np.ndarray) else a[k] + b[k]) for k in a}
        rgb, al, info = se.rasterize(both, cam)
        assert al[16, 16] > 0.99 and rgb[16, 16, 0] > 0.95 and rgb[16, 16, 1] < 0.05  # the front one wins
        out.append(rgb)
    assert np.abs(out[0] - out[1]).max() < 1e-12
    rgb, al, _ = se.rasterize(splats([[0, 0, 0]], opacity=0.5, sigma=0.05), cam)
    assert al[16, 16] == pytest.approx(0.5 * math.exp(-0.5 * (0.5 ** 2 * 2) / (0.05 ** 2 * (cam["f"] / 5) ** 2 + 0.3)), rel=0.05)
    assert rgb[16, 16, 0] == pytest.approx(al[16, 16]) and al[0, 0] == 0  # premultiplied; nothing far away


def test_rasterize_chunking_and_the_coarse_grid_for_big_splats_match():
    rng = np.random.default_rng(1)
    s = splats(rng.uniform(-1, 1, (300, 3)) * [1, 1, 0.2], opacity=0.6, sigma=rng.uniform(0.01, 0.6, 300),
               rgb=rng.uniform(0, 1, 3))
    cam = se.camera(EYE, math.radians(50), 48)
    a = se.rasterize(s, cam, chunk_frags=1 << 24)
    b = se.rasterize(s, cam, chunk_frags=500)
    # equal up to the early stop on opaque pixels (transmittance < T_STOP), which chunking moves a little
    assert np.abs(a[0] - b[0]).max() < 1e-3 and np.abs(a[1] - b[1]).max() < 1e-3
    big = splats([[0, 0, 0]], opacity=0.8, sigma=2.0)  # ~ the whole frame: sampled every few px, blocks filled
    rgb, al, info = se.rasterize(big, cam)
    sig_px2 = (2.0 * cam["f"] / 5.0) ** 2 + se.DILATE
    yy, xx = np.mgrid[0:48, 0:48] + 0.5
    exact = 0.8 * np.exp(-0.5 * ((xx - 24) ** 2 + (yy - 24) ** 2) / sig_px2)
    assert info["generated"] < 48 * 48  # nearest-sample blocks: close to the exact gaussian, not equal
    assert np.abs(al - exact).max() < 0.08 and np.abs(al - exact).mean() < 0.02


def test_view_error_sees_holes_and_blur():
    cam = se.camera(EYE, math.radians(50), 48)
    g = np.stack(np.meshgrid(np.linspace(-1, 1, 30), np.linspace(-1, 1, 30)), -1).reshape(-1, 2)
    xyz = np.c_[g, np.zeros(len(g))]
    col = np.c_[(g[:, 0] > 0).astype(float), np.zeros(len(g)), np.ones(len(g))]
    full = se.make_splats(xyz, np.full(len(g), 0.95), np.full((len(g), 3), 0.04), np.tile([1.0, 0, 0, 0], (len(g), 1)), col)
    ref = se.rasterize(full, cam)
    keep = ~((g[:, 0] > 0.3) & (g[:, 1] > 0.3))
    holed = se.make_splats(xyz[keep], np.full(keep.sum(), 0.95), np.full((keep.sum(), 3), 0.04),
                           np.tile([1.0, 0, 0, 0], (keep.sum(), 1)), col[keep])
    blurry = se.make_splats(xyz, np.full(len(g), 0.95), np.full((len(g), 3), 0.2), np.tile([1.0, 0, 0, 0], (len(g), 1)), col)
    same = se.view_error(ref[0], ref[1], ref[0], ref[1])
    assert same["err"] == 0 and same["psnr"] >= 99
    e_hole = se.view_error(*se.rasterize(holed, cam)[:2], ref[0], ref[1])
    e_blur = se.view_error(*se.rasterize(blurry, cam)[:2], ref[0], ref[1])
    assert e_hole["err"] > 0.01 and e_blur["err"] > 0.005 and e_hole["psnr"] < 30


def test_surface_defects_find_holes_and_blur():
    g = np.stack(np.meshgrid(np.linspace(-1, 1, 41), np.linspace(-1, 1, 41)), -1).reshape(-1, 2)
    xyz = np.c_[g, np.zeros(len(g))]
    keep = ~((np.abs(g[:, 0] - 0.5) < 0.2) & (np.abs(g[:, 1]) < 0.2))
    s = se.make_splats(xyz[keep], np.full(keep.sum(), 0.9), np.tile([0.05, 0.05, 0.005], (keep.sum(), 1)),
                       np.tile([1.0, 0, 0, 0], (keep.sum(), 1)), np.full((keep.sum(), 3), 0.5))
    P = np.array([[0.5, 0.0, 0.0], [-0.5, 0.0, 0.0], [0.0, 0.5, 0.003], [0.0, 0.0, 3.0]])
    need = np.full(len(P), 0.05)
    hole, blur = se.surface_defects(s, P, need)
    assert hole[0] > 0.9 and hole[1] < 0.1 and hole[2] < 0.1 and hole[3] > 0.99  # the gap, covered, just off, far
    assert blur[1] == 0  # sigma 0.05 is one needed pixel
    hole_f, blur_f = se.surface_defects(s, P, np.full(len(P), 0.05 / 32))
    assert blur_f[1] == pytest.approx(1.0)  # 32 needed px wide: log2(32 / 4) / 3 = 1
    big = se.make_splats([[0, 0, 0]], [0.9], [[50, 50, 50]], [[1, 0, 0, 0]], [[0.5, 0.5, 0.5]])
    assert se.surface_defects(big, P[:1], need[:1], max_reach=10)[0][0] == 1.0  # background left out


def test_floaters_and_what_a_camera_sees_of_them():
    s = splats([[0, 0, 0], [0, 0, 2.0], [0, 0, -3.0]], opacity=0.9, sigma=0.05)
    fl = se.floaters(s, lambda p: np.abs(p[:, 2]), lambda p: np.full(len(p), 0.01))  # the surface is z = 0
    assert fl["n"] == 2
    cam = se.camera(EYE, math.radians(50), 64)
    seen = se.floater_load(fl, cam, depth=5.0)  # only the one between the camera (z=5) and the surface counts
    assert seen > 0 and seen == pytest.approx(se.floater_load({k: (v[:1] if k not in ("n", "scale") else 1) for k, v in fl.items()}, cam, 5.0))
    assert se.floater_load(fl, cam, depth=2.0) == 0
    many = splats(np.c_[np.zeros(1000), np.zeros(1000), np.linspace(1, 2, 1000)], opacity=0.9, sigma=0.01)
    calls = []
    sampled = se.floaters(many, lambda p: calls.append(len(p)) or np.abs(p[:, 2]), lambda p: np.full(len(p), 0.01),
                          max_check=100)
    assert calls == [100] and sampled["n"] == 100 and sampled["scale"] == 10  # the BVH queries stay bounded


def test_pick_diverse_takes_the_best_and_spreads_out():
    C = np.array([[0, 0, 0], [0.01, 0, 0], [5, 0, 0], [10, 0, 0]], float)
    F = np.tile([0, 1.0, 0], (4, 1))
    D = np.full(4, 2.0)
    score = np.array([1.0, 0.99, 0.5, 0.1])
    assert se.pick_diverse(score, C, F, D, 2) == [0, 2]  # 1 is a near-duplicate of 0
    assert se.pick_diverse(score, C, F, D, 2, pool=[1, 2, 3]) == [1, 2]
    assert se.pick_diverse(score, C, F, D, 1, taken=[(C[0], F[0], D[0])]) == [2]  # finished views count as taken
    assert sorted(se.pick_diverse(score, C, F, D, 10)) == [0, 1, 2, 3]


def test_error_field_spreads_measured_errors_by_pose():
    C = np.array([[0, 0, 0], [0.1, 0, 0], [10, 0, 0], [10.1, 0, 0], [20, 0, 0]], float)
    F = np.tile([0, 1.0, 0], (5, 1))
    D = np.full(5, 2.0)
    cheap = np.array([0.9, 0.1, 0.2, 0.8, 0.5])  # predicts the opposite of the measured errors
    est = se.error_field([0, 2], [0.01, 0.2], cheap, C, F, D)
    assert est[0] == 0.01 and est[2] == 0.2
    assert est[3] > est[1]  # beside the bad probe, not beside the good one
    assert 0.01 <= est[4] <= 0.2  # unprobed and far: the median, never outside the measured range
