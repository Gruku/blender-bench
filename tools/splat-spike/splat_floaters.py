# User intent: grade a trained splat for floaters - Gaussians hanging in empty reachable space where the scene
# has no surface - by comparing splat centres against the scene model's free-space grid, so bad training shows
# up as a number (mass_frac) instead of only being noticed by eye.
"""Plain numpy (also runs inside Blender python):

    python splat_floaters.py --ply model.ply --free-space free_space.npz --out floaters.json

Reads a Brush binary PLY (x, y, z, opacity logit, scale_0..2 log) and the free_space.npz of scene_model.py
(Blender world frame, the same frame as the COLMAP poses). A floater is a splat centre in a reachable,
unoccupied voxel that is at least 2 voxels from any occupied voxel and outside the volume/particle masks.
mass_frac = sum(sigmoid(opacity)) over floaters / over all splats. volume_mass / particle_mass are the same
fraction for splats inside the flagged volume / particle voxels (excluded from the floater count).

Pruning (scene-loading-013, training side only): the same floater test, restricted to splats above an opacity
floor, writes a copy of the PLY without them. Splats outside the grid, inside volume/particle masks or near
surfaces are never dropped.

    python splat_floaters.py --ply model.ply --free-space free_space.npz --prune pruned.ply [--min-opacity 0.1] [--out prune.json]
"""
import argparse
import json
import os
import sys

import numpy as np

_PLY_TYPES = {"float": "f4", "float32": "f4", "double": "f8", "float64": "f8", "uchar": "u1", "uint8": "u1",
              "char": "i1", "int8": "i1", "short": "i2", "int16": "i2", "ushort": "u2", "uint16": "u2",
              "int": "i4", "int32": "i4", "uint": "u4", "uint32": "u4"}


def _read_header(f, path):
    """Parse a binary_little_endian PLY header from open file f (left at the first data byte).
    Returns (header_lines, vertex_count, fields, other_elements_after_vertex)."""
    if f.readline().strip() != b"ply":
        raise ValueError("not a PLY file: %s" % path)
    lines = [b"ply\n"]
    fmt, n, fields, in_vertex, after = None, 0, [], False, False
    while True:
        line = f.readline()
        if not line:
            raise ValueError("PLY header not terminated: %s" % path)
        lines.append(line)
        tok = line.decode("ascii", "replace").split()
        if not tok:
            continue
        if tok[0] == "format":
            fmt = tok[1]
        elif tok[0] == "element":
            in_vertex = tok[1] == "vertex"
            if in_vertex:
                n = int(tok[2])
            elif n:
                after = True
        elif tok[0] == "property" and in_vertex:
            if tok[1] == "list":
                raise ValueError("list property in vertex element is unsupported")
            fields.append((tok[2], "<" + _PLY_TYPES[tok[1]]))
        elif tok[0] == "end_header":
            break
    if fmt != "binary_little_endian":
        raise ValueError("only binary_little_endian PLY is supported, got %s" % fmt)
    return lines, n, fields, after


def read_ply(path):
    """Vertex element of a binary_little_endian PLY as a numpy structured array."""
    with open(path, "rb") as f:
        _lines, n, fields, _after = _read_header(f, path)
        return np.fromfile(f, dtype=np.dtype(fields), count=n)


def write_ply_subset(path_in, path_out, keep):
    """Copy path_in to path_out keeping the vertices where boolean mask 'keep' is True; the header (comments,
    property order and types) is preserved with the vertex count rewritten. Atomic (tmp + replace)."""
    with open(path_in, "rb") as f:
        lines, n, fields, after = _read_header(f, path_in)
        if after:
            raise ValueError("PLY has elements after vertex; refusing to drop them silently")
        data = np.fromfile(f, dtype=np.dtype(fields), count=n)
    keep = np.asarray(keep, dtype=bool)
    if len(keep) != len(data):
        raise ValueError("keep mask has %d entries for %d vertices" % (len(keep), len(data)))
    out = []
    for line in lines:
        tok = line.split()
        out.append(b"element vertex %d\n" % int(keep.sum()) if tok[:2] == [b"element", b"vertex"] else line)
    tmp = path_out + ".tmp"
    with open(tmp, "wb") as f:
        f.write(b"".join(out))
        f.write(np.ascontiguousarray(data[keep]).tobytes())
    os.replace(tmp, path_out)


def _unpack(packed, dims):
    return np.unpackbits(np.asarray(packed, dtype=np.uint8))[: int(np.prod(dims))].reshape(tuple(dims)).astype(bool)


def _dilate(occ, steps):
    """Chebyshev dilation by 'steps' voxels."""
    out = occ.copy()
    for _ in range(steps):
        p = np.pad(out, 1)
        acc = np.zeros_like(out)
        for dx in (0, 1, 2):
            for dy in (0, 1, 2):
                for dz in (0, 1, 2):
                    acc |= p[dx:dx + out.shape[0], dy:dy + out.shape[1], dz:dz + out.shape[2]]
        out = acc
    return out


def _classify(xyz, free):
    """Per-splat grid classes: inside the grid, in a clear reachable voxel (>= 2 voxels from anything
    occupied), in a volume voxel, in a particle voxel (not volume)."""
    dims = [int(d) for d in free["dims"]]
    origin = np.asarray(free["origin"], dtype=np.float64)
    cell = float(np.asarray(free["cell"]))
    occ = _unpack(free["occupied"], dims)
    reach = _unpack(free["reachable"], dims)
    vol = _unpack(free["volume_mask"], dims) if "volume_mask" in free else np.zeros(dims, bool)
    par = _unpack(free["particle_mask"], dims) if "particle_mask" in free else np.zeros(dims, bool)
    clear = reach & ~occ & ~_dilate(occ, 2)
    idx = np.floor((np.asarray(xyz, dtype=np.float64) - origin) / cell).astype(np.int64)
    inside = np.all((idx >= 0) & (idx < np.array(dims)), axis=1)
    i = np.clip(idx, 0, np.array(dims) - 1)
    in_vol = inside & vol[i[:, 0], i[:, 1], i[:, 2]]
    in_par = inside & par[i[:, 0], i[:, 1], i[:, 2]] & ~in_vol
    fl = inside & clear[i[:, 0], i[:, 1], i[:, 2]] & ~in_vol & ~in_par
    return fl, in_vol, in_par


def _opacity(opacity_logit):
    return 1.0 / (1.0 + np.exp(-np.asarray(opacity_logit, dtype=np.float64)))


def floater_stats(xyz, opacity_logit, free):
    """xyz (N,3) Blender world, opacity_logit (N,), free = dict-like of the free_space.npz arrays."""
    fl, in_vol, in_par = _classify(xyz, free)
    m = _opacity(opacity_logit)
    total = float(m.sum())
    frac = (lambda sel: round(float(m[sel].sum() / total), 6) if total > 0 else 0.0)
    return {"mass_frac": frac(fl), "count": int(fl.sum()), "volume_mass": frac(in_vol),
            "particle_mass": frac(in_par), "n_splats": int(len(m))}


def prune_mask(xyz, opacity_logit, free, min_opacity=0.1):
    """Boolean (N,) of splats to drop: a floater (see floater_stats) whose opacity sigmoid(logit) is above
    min_opacity. Faint splats in free space are left alone (they cost little and may carry soft haze)."""
    fl, _vol, _par = _classify(xyz, free)
    return fl & (_opacity(opacity_logit) > float(min_opacity))


def prune_ply(ply_in, ply_out, free_space_npz, min_opacity=0.1):
    """Write ply_out = ply_in minus the splats prune_mask selects. Returns
    dict(kept, pruned, pruned_mass_frac) with pruned_mass_frac = opacity mass of the dropped splats / all."""
    v = read_ply(ply_in)
    xyz = np.stack([v["x"], v["y"], v["z"]], axis=1)
    with np.load(free_space_npz) as npz:
        free = {k: npz[k] for k in npz.files}
    drop = prune_mask(xyz, v["opacity"], free, min_opacity)
    m = _opacity(v["opacity"])
    total = float(m.sum())
    write_ply_subset(ply_in, ply_out, ~drop)
    return {"kept": int((~drop).sum()), "pruned": int(drop.sum()),
            "pruned_mass_frac": round(float(m[drop].sum() / total), 6) if total > 0 else 0.0}


def main(argv=None):
    if argv is None:  # inside Blender (-b --python x -- args) only what follows "--" is ours
        argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    ap = argparse.ArgumentParser()
    ap.add_argument("--ply", required=True)
    ap.add_argument("--free-space", required=True)
    ap.add_argument("--out", help="result JSON (required unless --prune)")
    ap.add_argument("--prune", metavar="OUT_PLY", help="write the PLY without floaters instead of grading it")
    ap.add_argument("--min-opacity", type=float, default=0.1)
    a = ap.parse_args(argv)
    if a.prune:
        out = prune_ply(a.ply, a.prune, a.free_space, a.min_opacity)
        out["min_opacity"] = a.min_opacity
        if a.out:
            tmp = a.out + ".tmp"
            with open(tmp, "w") as f:
                json.dump(out, f, indent=1)
            os.replace(tmp, a.out)
        print("[prune] kept %d, pruned %d (mass %s)" % (out["kept"], out["pruned"], out["pruned_mass_frac"]))
        return
    if not a.out:
        ap.error("--out is required unless --prune is given")
    v = read_ply(a.ply)
    xyz = np.stack([v["x"], v["y"], v["z"]], axis=1)
    with np.load(a.free_space) as free:
        out = floater_stats(xyz, v["opacity"], {k: free[k] for k in free.files})
    tmp = a.out + ".tmp"
    with open(tmp, "w") as f:
        json.dump(out, f, indent=1)
    os.replace(tmp, a.out)
    print("[floaters] %d splats, %d floaters, mass_frac %s" % (out["n_splats"], out["count"], out["mass_frac"]))


if __name__ == "__main__":
    main()
