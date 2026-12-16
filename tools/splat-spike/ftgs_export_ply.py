# User intent: ship a trained 4D splat (openftgs FTGS-IF) to the web the way the 4D-splat plan proposes: one PLY with the
# standard 3DGS columns plus per-Gaussian time centre, duration and velocity, which splat-transform packs into one SOG v3
# file with those as blind fields, so PlayCanvas can move and fade each Gaussian by time in a shader hook.
"""python ftgs_export_ply.py MODEL.ftgs.safetensors --out model4d.ply --meta fg_meta.json [--velocity-frame y-up]

Runs in the ftgs venv (openftgs + torch + numpy). Columns: x y z nx ny nz f_dc_0..2 f_rest_* (channel-major, as
openftgs.io.write_ply) opacity (logit of the base opacity) scale_0..2 (log) rot_0..3 (w x y z), then t_center
(seconds), t_duration (seconds) and vel_x vel_y vel_z (world units per second). Positions are each Gaussian's position
at its own time centre. At time t: centre = position + velocity * (t - t_center); opacity = opacity *
exp(-0.5 * ((t - t_center) / t_duration)^2).

Positions, rotations and SH stay in Blender's Z-up world (the frame the cameras were written in). The web LOD is baked
Y-up by splat-transform "-r 90,0,0", which maps (x, y, z) to (x, z, -y) but leaves extra columns alone, so
--velocity-frame y-up writes the velocity already turned that way; convert with -r 90,0,0 and every column agrees.
The meta JSON has the count, time span, background, SH degree, the formula and the Y-up bounds of where the Gaussians
travel while visible (a customAabb for the viewer).
"""
import argparse
import json
from pathlib import Path

import numpy as np

CULL = 1.0 / 255.0   # gsplat drops Gaussians whose effective opacity is below this
F16_SAFE = 60000.0   # the blind fields are float16 (max 65504); a duration this long is "always on" for any clip
DURATION_CAP_S = 1000.0   # longer than any clip: temporal opacity is 1 throughout, so capping changes nothing visible


def to_y_up(v):
    """splat-transform -r 90,0,0: (x, y, z) -> (x, z, -y)."""
    return np.stack([v[:, 0], v[:, 2], -v[:, 1]], axis=1)


def columns(arrays, velocity_frame="y-up"):
    """(names, float32 [N, C] table) for the PLY body."""
    pos = np.asarray(arrays["position"], np.float64)
    n = pos.shape[0]
    sh = np.asarray(arrays["sh"], np.float64)
    k = sh.shape[1]
    opacity = np.clip(np.asarray(arrays["opacity"], np.float64), 1e-7, 1 - 1e-7)
    vel = np.asarray(arrays["velocity"], np.float64)
    if velocity_frame == "y-up":
        vel = to_y_up(vel)
    cols = [pos, np.zeros((n, 3)), sh[:, 0, :], sh[:, 1:, :].transpose(0, 2, 1).reshape(n, 3 * (k - 1)),
            np.log(opacity / (1 - opacity))[:, None], np.log(np.asarray(arrays["scale"], np.float64)),
            np.asarray(arrays["rotation"], np.float64),
            np.clip(np.asarray(arrays["time_center"], np.float64), -F16_SAFE, F16_SAFE)[:, None],
            np.minimum(np.asarray(arrays["duration"], np.float64), DURATION_CAP_S)[:, None],
            np.clip(vel, -F16_SAFE, F16_SAFE)]
    names = ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2", *("f_rest_%d" % i for i in range(3 * (k - 1))),
             "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3",
             "t_center", "t_duration", "vel_x", "vel_y", "vel_z"]
    return names, np.concatenate(cols, axis=1).astype("<f4")


def write_ply(path, names, body):
    header = ["ply", "format binary_little_endian 1.0", "element vertex %d" % body.shape[0],
              *("property float %s" % name for name in names), "end_header"]
    with open(path, "wb") as fh:
        fh.write(("\n".join(header) + "\n").encode("ascii"))
        fh.write(np.ascontiguousarray(body).tobytes())


def travel_bounds(arrays, tau0, tau1, lo_pct=0.5, hi_pct=99.5):
    """Y-up bounds of the positions each Gaussian takes while it can be seen (base x temporal opacity above the cull,
    clipped to the clip's span), as percentiles so a few strays do not blow the box up."""
    pos = np.asarray(arrays["position"], np.float64)
    vel = np.asarray(arrays["velocity"], np.float64)
    tc = np.asarray(arrays["time_center"], np.float64)
    dur = np.asarray(arrays["duration"], np.float64)
    op = np.asarray(arrays["opacity"], np.float64)
    reach = np.sqrt(np.maximum(0.0, 2.0 * np.log(np.maximum(op, CULL) / CULL))) * dur  # |t - tc| where it fades out
    keep = op > CULL
    if not keep.any():
        return None
    t_lo = np.clip(tc - reach, tau0, tau1)[keep]
    t_hi = np.clip(tc + reach, tau0, tau1)[keep]
    p, v, c = pos[keep], vel[keep], tc[keep]
    ends = np.concatenate([p + v * (t_lo - c)[:, None], p + v * (t_hi - c)[:, None]], axis=0)
    ends = to_y_up(ends)
    return {"min": np.percentile(ends, lo_pct, axis=0).tolist(), "max": np.percentile(ends, hi_pct, axis=0).tolist(),
            "percentiles": [lo_pct, hi_pct]}


def export(model_path, out, meta_path=None, velocity_frame="y-up"):
    from openftgs.io import read_exchange
    model = read_exchange(Path(model_path))
    arrays = {k: v.detach().cpu().numpy() for k, v in model.arrays.items()}
    names, body = columns(arrays, velocity_frame)
    if not np.isfinite(body).all():
        raise SystemExit("the exported table has values that are not finite")
    write_ply(out, names, body)
    meta = {"format": "blender-bench-splat4d", "version": 1, "count": int(body.shape[0]),
            "tau0": model.tau0, "tau1": model.tau1, "time_unit": model.time_unit, "sh_degree": model.sh_degree,
            "background": list(model.background), "producer": model.producer,
            "columns": {"t_center": "s", "t_duration": "s", "vel": "world units per s"},
            "frame": {"positions": "blender z-up in the PLY; y-up after splat-transform -r 90,0,0",
                      "velocity": velocity_frame},
            "formula": {"centre": "position + velocity * (t - t_center)",
                        "opacity": "opacity * exp(-0.5 * ((t - t_center) / t_duration)^2)"},
            "bounds_y_up": travel_bounds(arrays, model.tau0, model.tau1),
            "duration_s": {"median": float(np.median(arrays["duration"])), "min": float(np.min(arrays["duration"])),
                           "max": float(np.max(arrays["duration"]))},
            "speed": {"median": float(np.median(np.linalg.norm(arrays["velocity"], axis=1))),
                      "p99": float(np.percentile(np.linalg.norm(arrays["velocity"], axis=1), 99))}}
    if meta_path:
        with open(meta_path, "w") as fh:
            json.dump(meta, fh, indent=1)
    return meta


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("--out", required=True)
    ap.add_argument("--meta")
    ap.add_argument("--velocity-frame", choices=("y-up", "z-up"), default="y-up")
    a = ap.parse_args(argv)
    meta = export(a.model, a.out, a.meta, a.velocity_frame)
    print("[export] %d Gaussians, %.2f-%.2f %s -> %s" % (meta["count"], meta["tau0"], meta["tau1"], meta["time_unit"], a.out))


if __name__ == "__main__":
    main()
