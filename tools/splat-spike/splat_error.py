# User intent: an improve pass (splat-upgrade) should look at the trained splat itself and add views where it is weakest
# (blurry, floaty or holed from some directions), which the geometry-only coverage planner cannot see.
"""Splat-error scoring for the error-driven extra-views planner (view_planner.choose_error_views). No bpy: the
numpy here runs inside Blender on the runner and in the harness tests.

read_splats      the finished model.ply (Brush 0.3 / INRIA layout; positions in Blender world space, as the COLMAP set
                 render_views.py writes) -> positions, opacity, colour (SH DC), 3D covariances. Memory-mapped; only
                 the 14 columns used are read (1.5M splats ~ 140 MB).
rasterize        a CPU EWA splat renderer: DC colour, 2D covariance + 0.3 px dilation, front-to-back alpha compositing
                 in depth-sorted chunks with a bounded fragment budget. Close enough to Brush to rank views against a
                 low-res Cycles render of the same camera; not a viewer.
view_error       one view's error, splat render vs reference (premultiplied colour, alpha, luminance edges), as a
                 mean over the whole frame so a view showing more of the subject wrongly scores higher.
surface_defects  cheap per-surface-point signals from the splat field: hole (light passes the splats at the point)
                 and blur (the splats covering it are much wider than a pixel a viewer at the hero distance needs).
floaters         opaque splats away from every surface; floater_load is how much of them a camera sees in front of
                 what it looks at.
pick_diverse     greedy top-K by score, damping candidates near (position and direction) the views already taken.
error_field      per-candidate error from the probed candidates (pose-kernel regression, the cheap score as prior).
"""
import math

import numpy as np

SH_C0 = 0.28209479177387814
PLY_TYPES = {"float": "<f4", "float32": "<f4", "double": "<f8", "float64": "<f8", "uchar": "u1", "uint8": "u1",
             "char": "i1", "int8": "i1", "short": "<i2", "int16": "<i2", "ushort": "<u2", "uint16": "<u2",
             "int": "<i4", "int32": "<i4", "uint": "<u4", "uint32": "<u4"}
USED = ("x", "y", "z", "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3",
        "f_dc_0", "f_dc_1", "f_dc_2")
DILATE = 0.3          # px added to the 2D covariance (as 3DGS / Brush do)
ALPHA_MIN = 1.0 / 255
ALPHA_MAX = 0.99
T_STOP = 1e-4         # a pixel whose transmittance fell below this takes no more fragments


# ---------------------------------------------------------------- model.ply

def read_splats(path, min_opacity=ALPHA_MIN):
    with open(path, "rb") as f:
        if f.readline().strip() != b"ply":
            raise ValueError("%s: not a PLY file" % path)
        fmt, n, props, element = None, None, [], None
        while True:
            line = f.readline()
            if not line:
                raise ValueError("%s: no end_header" % path)
            t = line.decode("ascii", "replace").split()
            if not t:
                continue
            if t[0] == "format":
                fmt = t[1]
            elif t[0] == "element":
                if element is None and t[1] != "vertex":
                    raise ValueError("%s: the first element is %r, not vertex" % (path, t[1]))
                element = t[1]
                if t[1] == "vertex":
                    n = int(t[2])
            elif t[0] == "property" and element == "vertex":
                if t[1] == "list":
                    raise ValueError("%s: list properties are not supported" % path)
                props.append((t[2], PLY_TYPES[t[1]]))
            elif t[0] == "end_header":
                break
        offset = f.tell()
    if fmt != "binary_little_endian":
        raise ValueError("%s: format %r (binary_little_endian expected)" % (path, fmt))
    dt = np.dtype(props)
    missing = [k for k in USED if k not in dt.names]
    if missing:
        raise ValueError("%s: no %s property" % (path, ", ".join(missing)))
    rec = np.memmap(path, dtype=dt, mode="r", offset=offset, shape=(n,))
    try:
        col = lambda k: np.asarray(rec[k], dtype=np.float32)  # noqa: E731
        opacity = 1.0 / (1.0 + np.exp(-col("opacity")))
        keep = np.nonzero(opacity >= min_opacity)[0]
        opacity = opacity[keep]
        xyz = np.stack([col(k)[keep] for k in "xyz"], 1)
        scale = np.exp(np.stack([col("scale_%d" % i)[keep] for i in range(3)], 1))
        q = np.stack([col("rot_%d" % i)[keep] for i in range(4)], 1)
        rgb = np.clip(0.5 + SH_C0 * np.stack([col("f_dc_%d" % i)[keep] for i in range(3)], 1), 0.0, 1.0)
    finally:
        del rec
    return make_splats(xyz, opacity, scale, q, rgb, n_file=n)


def make_splats(xyz, opacity, scale, quat_wxyz, rgb, n_file=None):
    xyz = np.asarray(xyz, np.float32).reshape(-1, 3)
    q = np.asarray(quat_wxyz, np.float64).reshape(-1, 4)
    q = q / np.maximum(np.linalg.norm(q, axis=1, keepdims=True), 1e-12)
    w, x, y, z = q.T
    R = np.stack([1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
                  2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
                  2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)], 1).reshape(-1, 3, 3)
    scale = np.asarray(scale, np.float64).reshape(-1, 3)
    M = R * scale[:, None, :]
    cov = np.einsum("nij,nkj->nik", M, M).astype(np.float32)
    srt = np.sort(scale, axis=1)
    return {"xyz": xyz, "opacity": np.asarray(opacity, np.float32).reshape(-1), "rgb": np.asarray(rgb, np.float32),
            "cov": cov, "size": srt[:, 2].astype(np.float32), "mid": srt[:, 1].astype(np.float32),
                        "n": len(xyz), "n_file": len(xyz) if n_file is None else n_file}


# ---------------------------------------------------------------- cameras + rasteriser

def camera(mw, hfov, size, shift=(0.0, 0.0)):
    """Square pinhole camera from a Blender camera-to-world matrix (x right, y up, looking down -z): the intrinsics
    render_views.py writes for COLMAP (f from the horizontal FOV, principal point moved by the lens shift)."""
    mw = np.asarray(mw, np.float64).reshape(4, 4)
    f = (size / 2.0) / math.tan(hfov / 2.0)
    return {"R": mw[:3, :3], "C": mw[:3, 3], "f": f, "cx": size / 2.0 - shift[0] * size,
            "cy": size / 2.0 + shift[1] * size, "W": int(size), "H": int(size)}


def project(spl, cam, near=1e-3):
    """Splats in front of the camera with their screen mean, conic (inverse 2D covariance) and screen extent, sorted
    front to back. The extent is where the splat's alpha can still reach 1/255 (k = sqrt(2 ln(255 opacity)) sigmas,
    at most 3), per axis."""
    rel = spl["xyz"].astype(np.float64) - cam["C"]
    pc = rel @ cam["R"]
    Z = -pc[:, 2]
    W, H, f = cam["W"], cam["H"], cam["f"]
    reach = (max(W, H) / f) * 1.5 + 0.2  # loose frustum cull before the covariances (extent cull follows)
    ok = (Z > near) & (np.abs(pc[:, 0]) < Z * reach + spl["size"] * 3) & (np.abs(pc[:, 1]) < Z * reach + spl["size"] * 3)
    idx = np.nonzero(ok)[0]
    X, Y, Z = pc[idx, 0], pc[idx, 1], Z[idx]
    u = cam["cx"] + f * X / Z
    v = cam["cy"] - f * Y / Z
    J = np.zeros((len(idx), 2, 3))
    J[:, 0, 0] = f / Z
    J[:, 0, 2] = f * X / Z ** 2
    J[:, 1, 1] = -f / Z
    J[:, 1, 2] = -f * Y / Z ** 2
    T = J @ cam["R"].T
    S = np.einsum("nij,njk,nlk->nil", T, spl["cov"][idx].astype(np.float64), T)
    a, b, c = S[:, 0, 0] + DILATE, S[:, 0, 1], S[:, 1, 1] + DILATE
    det = a * c - b * b
    op = spl["opacity"][idx].astype(np.float64)
    k = np.sqrt(2 * np.log(np.maximum(op / ALPHA_MIN, 1.0 + 1e-6)))
    k = np.minimum(k, 3.0)
    ex, ey = k * np.sqrt(np.maximum(a, 0)), k * np.sqrt(np.maximum(c, 0))
    ok = (det > 0) & (op >= ALPHA_MIN) & (u + ex >= 0) & (u - ex <= W) & (v + ey >= 0) & (v - ey <= H)
    sel = np.nonzero(ok)[0]
    o = sel[np.argsort(Z[sel], kind="stable")]
    det = det[o]
    return {"idx": idx[o], "u": u[o], "v": v[o], "z": Z[o], "ex": ex[o], "ey": ey[o],
            "A": c[o] / det, "B": -b[o] / det, "Cc": a[o] / det}


_LADDER = np.array([0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96, 128, 160, 192, 256, 320, 384,
                    512, 640, 768, 1024, 1280, 1536, 2048, 4096])
SAMPLES_HALF = 8  # a splat wider than this many px each side is sampled on a coarser grid
BLOCK = 8  # occlusion test granularity (px): a splat whose box covers only opaque blocks makes no fragments


def _sat(mask):
    s = np.zeros((mask.shape[0] + 1, mask.shape[1] + 1), np.int64)
    s[1:, 1:] = np.cumsum(np.cumsum(mask, 0), 1)
    return s


def rasterize(spl, cam, near=1e-3, chunk_frags=1 << 21, max_frags=120_000_000):
    """(premultiplied rgb HxWx3, alpha HxW, info). Fragments cover each splat's extent box (rounded up to a ladder so
    boxes batch), are composited front to back chunk by chunk, and skip pixels and 8 px blocks already opaque."""
    W, H = cam["W"], cam["H"]
    pr = project(spl, cam, near)
    n = len(pr["u"])
    logT = np.zeros(W * H)
    acc = np.zeros((W * H, 3))
    info = {"splats": n, "frags": 0, "generated": 0, "truncated": False}
    if n == 0:
        return acc.reshape(H, W, 3), np.zeros((H, W)), info
    q = lambda e, lim: _LADDER[np.minimum(np.searchsorted(_LADDER, np.ceil(np.minimum(e, lim))), len(_LADDER) - 1)]  # noqa: E731
    ex, ey = np.minimum(pr["ex"], W // 2 + 1), np.minimum(pr["ey"], H // 2 + 1)
    # big splats are smooth at pixel scale: evaluated on a grid of stride st px (a power of two, at most ~2 * SAMPLES_HALF
    # samples across) and each sample fills its st x st block
    st = np.maximum(1, 2 ** np.ceil(np.log2(np.maximum(np.maximum(ex, ey) / SAMPLES_HALF, 1.0)))).astype(np.int64)
    hx, hy = q(ex / st, W), q(ey / st, H)
    cum = np.cumsum((2 * hx + 1) * (2 * hy + 1) * st * st)
    op = spl["opacity"][pr["idx"]].astype(np.float64)
    rgb = spl["rgb"][pr["idx"]].astype(np.float64)
    u0, v0 = np.floor(pr["u"]).astype(np.int64), np.floor(pr["v"]).astype(np.int64)
    log_stop = math.log(T_STOP)
    nbx, nby = -(-W // BLOCK), -(-H // BLOCK)
    sat = _sat(np.ones((nby, nbx), np.int64))
    s, budget_used = 0, 0
    while s < n:
        if budget_used >= max_frags:
            info["truncated"] = True
            break
        done = cum[s - 1] if s else 0
        e = max(s + 1, int(np.searchsorted(cum, done + chunk_frags, side="right")))
        sel_all = np.arange(s, e)
        s = e
        rx, ry = hx[sel_all] * st[sel_all] + st[sel_all], hy[sel_all] * st[sel_all] + st[sel_all]
        bx0 = np.clip((u0[sel_all] - rx) // BLOCK, 0, nbx - 1)
        bx1 = np.clip((u0[sel_all] + rx) // BLOCK, 0, nbx - 1) + 1
        by0 = np.clip((v0[sel_all] - ry) // BLOCK, 0, nby - 1)
        by1 = np.clip((v0[sel_all] + ry) // BLOCK, 0, nby - 1) + 1
        open_ = sat[by1, bx1] - sat[by0, bx1] - sat[by1, bx0] + sat[by0, bx0]
        sel_all = sel_all[open_ > 0]
        if not len(sel_all):
            continue
        pix_l, rank_l, al_l = [], [], []
        key = (st[sel_all] * 10000 + hx[sel_all]) * 10000 + hy[sel_all]
        for kv in np.unique(key):
            sel = sel_all[key == kv]
            s_, gx, gy = int(kv // 10 ** 8), int(kv // 10000 % 10000), int(kv % 10000)
            dx = np.tile(np.arange(-gx, gx + 1), 2 * gy + 1) * s_
            dy = np.repeat(np.arange(-gy, gy + 1), 2 * gx + 1) * s_
            px = u0[sel, None] + dx[None, :]
            py = v0[sel, None] + dy[None, :]
            ctr = 0.5 if s_ == 1 else 0.0  # pixel centre; for a block (even s_) the centre of its s_ x s_ pixels
            ddx = px + ctr - pr["u"][sel, None]
            ddy = py + ctr - pr["v"][sel, None]
            power = -0.5 * (pr["A"][sel, None] * ddx * ddx + 2 * pr["B"][sel, None] * ddx * ddy
                            + pr["Cc"][sel, None] * ddy * ddy)
            al = np.minimum(ALPHA_MAX, op[sel, None] * np.exp(np.minimum(power, 0.0)))
            info["generated"] += px.size
            budget_used += px.size * s_ * s_
            m_ = s_ // 2 + 1 if s_ > 1 else 0  # a sample just outside still fills block pixels inside
            ok = (px >= -m_) & (px < W + m_) & (py >= -m_) & (py < H + m_) & (al >= ALPHA_MIN)
            rk = np.broadcast_to(sel[:, None], px.shape)[ok]
            px, py, al = px[ok], py[ok], al[ok]
            if s_ > 1:  # each sample fills the s_ x s_ block centred on it
                o = np.arange(s_) - s_ // 2
                bxo, byo = np.tile(o, s_), np.repeat(o, s_)
                px = (px[:, None] + bxo[None, :]).ravel()
                py = (py[:, None] + byo[None, :]).ravel()
                al = np.repeat(al, s_ * s_)
                rk = np.repeat(rk, s_ * s_)
                ok = (px >= 0) & (px < W) & (py >= 0) & (py < H)
                px, py, al, rk = px[ok], py[ok], al[ok], rk[ok]
            pix_l.append(py * W + px)
            rank_l.append(rk)
            al_l.append(al)
        pix, rank, al = np.concatenate(pix_l), np.concatenate(rank_l), np.concatenate(al_l)
        live = logT[pix] > log_stop
        pix, rank, al = pix[live], rank[live], al[live]
        info["frags"] += len(pix)
        if not len(pix):
            continue
        order = np.lexsort((rank, pix))
        pix, rank, al = pix[order], rank[order], al[order]
        lg = np.log1p(-al)
        cs = np.cumsum(lg)
        starts = np.r_[0, np.nonzero(np.diff(pix))[0] + 1]
        grp = np.zeros(len(pix), np.int64)
        grp[starts] = 1
        grp = np.cumsum(grp) - 1
        base = (cs - lg)[starts]
        excl = cs - lg - base[grp]
        wgt = al * np.exp(logT[pix] + excl)
        for ch in range(3):
            acc[:, ch] += np.bincount(pix, wgt * rgb[rank, ch], minlength=W * H)
        ends = np.r_[starts[1:] - 1, len(pix) - 1]
        logT[pix[starts]] += cs[ends] - base
        unsat = np.zeros((nby * BLOCK, nbx * BLOCK), bool)
        unsat[:H, :W] = (logT > log_stop).reshape(H, W)
        sat = _sat(unsat.reshape(nby, BLOCK, nbx, BLOCK).any(axis=(1, 3)).astype(np.int64))
    return acc.reshape(H, W, 3), (1.0 - np.exp(logT)).reshape(H, W), info


# ---------------------------------------------------------------- per-view error

def _edges(img):
    lum = img @ np.array([0.299, 0.587, 0.114])
    g = np.zeros_like(lum)
    g[:, :-1] += np.abs(np.diff(lum, axis=1))
    g[:-1, :] += np.abs(np.diff(lum, axis=0))
    return g


def view_error(est_rgb, est_a, ref_rgb, ref_a):
    """Whole-frame mean of 0.5 |colour| + 0.25 |alpha| + 0.25 |edge| differences (premultiplied colour in [0, 1]):
    holes and floaters show in colour and alpha, blur as missing edges. Also PSNR and the share of the frame
    either side covers."""
    est_rgb, ref_rgb = np.asarray(est_rgb, np.float64), np.asarray(ref_rgb, np.float64)
    d = (0.5 * np.abs(est_rgb - ref_rgb).mean(2) + 0.25 * np.abs(np.asarray(est_a) - np.asarray(ref_a))
         + 0.25 * np.abs(_edges(est_rgb) - _edges(ref_rgb)))
    mse = float(np.mean((est_rgb - ref_rgb) ** 2))
    return {"err": float(d.mean()), "psnr": float(-10 * math.log10(max(mse, 1e-10))),
            "cover": float((np.maximum(est_a, ref_a) > 0.02).mean())}


# ---------------------------------------------------------------- cheap signals

BLUR_PX = 4.0  # splats wider (second-largest sigma) than this many needed pixels start counting as blur
_OFF27 = np.array([(i, j, k) for i in (-1, 0, 1) for j in (-1, 0, 1) for k in (-1, 0, 1)], np.int64)


def _pack(keys):
    k = np.clip(keys + (1 << 20), 0, (1 << 21) - 1).astype(np.int64)
    return (k[:, 0] << 42) | (k[:, 1] << 21) | k[:, 2]


def surface_defects(spl, P, need, max_reach=None, step=4.0, chunk=8192):
    """Per surface point (P, n x 3) with the footprint a viewer needs there (need, metres per pixel), from the splat
    field itself: hole = transmittance through the splats at the point, prod(1 - opacity * G(p)) (1 = nothing there;
    each splat's covariance gets an isotropic (sigma_max / 2)^2, so flat discs trained a little off the mesh still
    count the surface points beside them), blur = how far the splats covering it (G * opacity weighted geometric mean of their second-largest sigma)
    exceed BLUR_PX needed pixels (log2 / 3, 0..1). Splats are bucketed by reach (3 sigma) into grids whose cell is at
    least that reach, so each point only tests the 27 cells around it per bucket. Splats reaching farther than
    max_reach (background and haze, metres-wide floor patches) are left out: with them every point would test them
    all, and the probes judge those regions."""
    P = np.asarray(P, np.float64)
    need = np.asarray(need, np.float64)
    n = spl["n"]
    logT, wsum, lsum = np.zeros(len(P)), np.zeros(len(P)), np.zeros(len(P))
    if n == 0 or not len(P):
        return np.ones(len(P)), np.zeros(len(P))
    xyz = spl["xyz"].astype(np.float64)
    op = spl["opacity"].astype(np.float64)
    reach = 3.0 * spl["size"].astype(np.float64)
    reg = (0.5 * spl["size"].astype(np.float64)) ** 2
    Sinv = np.linalg.inv(spl["cov"].astype(np.float64) + reg[:, None, None] * np.eye(3)[None])
    lmid = np.log(np.maximum(spl["mid"].astype(np.float64), 1e-9))
    c0 = max(float(np.quantile(reach, 0.05)), 1e-6)
    lvl = np.ceil(np.log(np.maximum(reach / c0, 1.0)) / math.log(step)).astype(np.int64)
    if max_reach is not None:
        lvl[reach > max_reach] = -1
    for L in np.unique(lvl[lvl >= 0]):
        ids = np.nonzero(lvl == L)[0]
        cell = c0 * step ** L
        keys = _pack(np.floor(xyz[ids] / cell).astype(np.int64))
        o = np.argsort(keys, kind="stable")
        ks, ids = keys[o], ids[o]
        for a in range(0, len(P), chunk):
            p = P[a:a + chunk]
            pk = np.floor(p / cell).astype(np.int64)
            for off in _OFF27:
                kk = _pack(pk + off)
                lo = np.searchsorted(ks, kk, "left")
                cnt = np.searchsorted(ks, kk, "right") - lo
                tot = int(cnt.sum())
                if not tot:
                    continue
                pi = np.repeat(np.arange(len(p)), cnt)
                si = ids[np.repeat(lo - np.r_[0, np.cumsum(cnt)[:-1]], cnt) + np.arange(tot)]
                d = p[pi] - xyz[si]
                g = np.minimum(op[si] * np.exp(-0.5 * np.einsum("ni,nij,nj->n", d, Sinv[si], d)), ALPHA_MAX)
                logT[a:a + len(p)] += np.bincount(pi, np.log1p(-g), minlength=len(p))
                wsum[a:a + len(p)] += np.bincount(pi, g, minlength=len(p))
                lsum[a:a + len(p)] += np.bincount(pi, g * lmid[si], minlength=len(p))
    hole = np.exp(logT)
    size = np.exp(lsum / np.maximum(wsum, 1e-30))
    blur = np.where(wsum > 1e-3, np.clip(np.log2(np.maximum(size / (BLUR_PX * need), 1.0)) / 3.0, 0.0, 1.0), 0.0)
    return hole, blur


def floaters(spl, surface_dist, need_at, min_opacity=0.3, max_check=200_000):
    """Opaque splats farther from every surface than 3 of their own sizes plus 4 needed pixels: surface_dist(points)
    and need_at(points) are vectorised callables (the BVH nearest-surface distance and the viewer footprint). At most
    max_check opaque splats are tested (evenly spaced in file order), which bounds the BVH queries; "scale" says how
    many splats each found floater stands for."""
    sel = np.nonzero(spl["opacity"] >= min_opacity)[0]
    of = len(sel)
    if of > max_check:
        sel = sel[np.linspace(0, of - 1, max_check).astype(np.int64)]
    if not len(sel):
        return {"xyz": np.zeros((0, 3)), "opacity": np.zeros(0), "size": np.zeros(0), "n": 0, "scale": 1.0}
    pts = spl["xyz"][sel].astype(np.float64)
    tol = 3 * spl["size"][sel] + 4 * np.asarray(need_at(pts), np.float64)
    far = np.asarray(surface_dist(pts), np.float64) > tol
    k = sel[far]
    return {"xyz": spl["xyz"][k].astype(np.float64), "opacity": spl["opacity"][k].astype(np.float64),
            "size": spl["size"][k].astype(np.float64), "n": int(len(k)), "scale": of / len(sel)}


def floater_load(fl, cam, depth):
    """Share of the frame the floaters cover in front of what the camera looks at (depth): sum of opacity x on-screen
    area (capped at the frame) over the frame area."""
    if not fl["n"]:
        return 0.0
    pc = (fl["xyz"] - cam["C"]) @ cam["R"]
    Z = -pc[:, 2]
    W, H, f = cam["W"], cam["H"], cam["f"]
    ok = (Z > 1e-3) & (Z < depth)
    if not ok.any():
        return 0.0
    u = cam["cx"] + f * pc[ok, 0] / Z[ok]
    v = cam["cy"] - f * pc[ok, 1] / Z[ok]
    ins = (u >= 0) & (u < W) & (v >= 0) & (v < H)
    r = f * fl["size"][ok][ins] / Z[ok][ins]
    a = np.minimum(math.pi * np.maximum(r, 0.5) ** 2, W * H)
    return float(np.sum(fl["opacity"][ok][ins] * a) / (W * H))


# ---------------------------------------------------------------- selection

def pose_dist(C, F, D, c, f, d):
    """Distance of every pose (C positions, F unit forward, D look distance) to one pose: position offset over the
    mean look distance plus (1 - cos) of the forward angle."""
    return np.linalg.norm(C - c, axis=1) / np.maximum(0.5 * (D + d), 1e-9) + (1.0 - F @ f)


def pick_diverse(score, C, F, D, n, pool=None, taken=(), d0=0.35):
    """Greedy top-n by score among pool (default all), each pick damping the rest by min(1, dist/d0)^2 (and so do
    the poses in taken: (c, f, d) tuples). Returns the picked indices in pick order."""
    score = np.asarray(score, np.float64)
    allowed = np.zeros(len(score), bool)
    allowed[np.arange(len(score)) if pool is None else np.asarray(pool, np.int64)] = True
    damp = np.ones(len(score))
    for c, f, d in taken:
        damp = np.minimum(damp, np.clip(pose_dist(C, F, D, c, f, d) / d0, 0.0, 1.0) ** 2)
    picked = []
    for _ in range(min(n, int(allowed.sum()))):
        eff = np.where(allowed, score * damp, -np.inf)
        if np.all(eff[allowed] <= 0):
            eff = np.where(allowed, score + 1e-9 * damp, -np.inf)  # nothing left with signal: best raw score
        i = int(np.argmax(eff))
        picked.append(i)
        allowed[i] = False
        damp = np.minimum(damp, np.clip(pose_dist(C, F, D, C[i], F[i], D[i]) / d0, 0.0, 1.0) ** 2)
    return picked


def error_field(probed, errs, prior_score, C, F, D, d0=0.35):
    """Estimated error of every candidate: a kernel-weighted mean of the probed errors (weight exp(-(dist/d0)^2)),
    with one unit of prior weight on the cheap score mapped onto the error scale by a least-squares line (clipped to
    the measured range; the median error when the cheap score does not predict it). Probed candidates keep their
    measured error."""
    probed = np.asarray(probed, np.int64)
    errs = np.asarray(errs, np.float64)
    prior_score = np.asarray(prior_score, np.float64)
    prior = np.full(len(prior_score), float(np.median(errs)) if len(errs) else 0.0)
    if len(probed) >= 2 and np.ptp(prior_score[probed]) > 0:
        slope, icept = np.polyfit(prior_score[probed], errs, 1)
        if slope > 0:  # the cheap score predicts the error: use the fit, never beyond the measured range
            prior = np.clip(icept + slope * prior_score, errs.min(), errs.max())
    num, den = prior.copy(), np.ones(len(prior))
    for j, e in zip(probed, errs):
        k = np.exp(-(pose_dist(C, F, D, C[j], F[j], D[j]) / d0) ** 2)
        num += k * e
        den += k
    est = num / den
    est[probed] = errs
    return est
