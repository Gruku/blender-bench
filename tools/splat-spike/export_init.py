# User intent: 4D-splat video spike - seed a FreeTimeGS-style 4D trainer with points Blender knows exactly (positions,
# exact velocities and timestamps of every moving surface, fur strand and spray droplet per frame) instead of the
# feature matching real-camera pipelines must do; writes openftgs's ftgs-init v1 safetensors. CPU only.
"""blender -b --factory-startup scene.blend --python export_init.py -- --manifest DIR/scene.json --out init.safetensors
       [--per-frame 6000] [--frame-step 2] [--spray-share 0.4] [--static 150000]

Frames, fps, movers and the layer come from the manifest render_video.py wrote (video_views.json beside it), so the
time axis matches the images exactly (timestamp = (frame - first) / fps seconds). Per sampled frame: up to
--per-frame points drawn from the movers' evaluated vertices / curve points (fur), with --spray-share of the budget kept
for instance centres (droplets). Velocity = displacement to the same element half a frame later (exact for constant
topology; instancers are matched by order only when the count is unchanged, else 0 and the trainer's own k-NN takes over).
Colour = the object's material base colour (sRGB), a rough start the trainer corrects. --layer all manifests also get
--static points on the non-moving surfaces, with a duration covering the clip (static content lives the whole time).
"""
import json
import os
import struct
import sys

import numpy as np

import bpy

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from render_views import lin_to_srgb, material_colour  # noqa: E402


def args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    o = {"--per-frame": "6000", "--frame-step": "2", "--spray-share": "0.4", "--static": "150000", "--seed": "7"}
    o.update(dict(zip(argv[0::2], argv[1::2])))
    return o


def colour_of(ob):
    mat = ob.material_slots[0].material if getattr(ob, "material_slots", None) and len(ob.material_slots) else None
    return [lin_to_srgb(c) for c in material_colour(mat)]


def element_positions(scene, names, dg):
    """{name: (N,3) world positions} for mesh vertices / curve points, and instance centres under '<inst>:name'."""
    out = {}
    for n in names:
        ob = bpy.data.objects[n].evaluated_get(dg)
        mw = np.array(ob.matrix_world, dtype=np.float64)
        data = ob.data
        co = None
        if ob.type == "MESH" and len(data.vertices):
            co = np.empty(len(data.vertices) * 3, np.float32)
            data.vertices.foreach_get("co", co)
        elif ob.type == "CURVES" and len(data.points):
            co = np.empty(len(data.points) * 3, np.float32)
            data.attributes["position"].data.foreach_get("vector", co)
        if co is not None:
            co = co.reshape(-1, 3).astype(np.float64)
            out[n] = co @ mw[:3, :3].T + mw[:3, 3]
    inst = {}
    for i in dg.object_instances:
        if i.is_instance and i.parent and i.parent.original.name in names:
            inst.setdefault(i.parent.original.name, []).append(tuple(i.matrix_world.translation))
    for n, pts in inst.items():
        out["<inst>:" + n] = np.array(pts, np.float64)
    return out


def write_safetensors(path, tensors, meta):
    header, blobs, off = {}, [], 0
    for k, arr in tensors.items():
        arr = np.ascontiguousarray(arr)
        dt = {np.float32: "F32", np.float64: "F64", np.int64: "I64"}[arr.dtype.type]
        b = arr.tobytes()
        header[k] = {"dtype": dt, "shape": list(arr.shape), "data_offsets": [off, off + len(b)]}
        blobs.append(b)
        off += len(b)
    header["__metadata__"] = {k: str(v) for k, v in meta.items()}
    h = json.dumps(header, separators=(",", ":")).encode()
    h += b" " * ((8 - len(h) % 8) % 8)
    with open(path, "wb") as fh:
        fh.write(struct.pack("<Q", len(h)))
        fh.write(h)
        for b in blobs:
            fh.write(b)


def main():
    o = args()
    scene = bpy.context.scene
    vv = json.load(open(os.path.join(os.path.dirname(o["--manifest"]), "video_views.json")))
    movers, frames, fps, layer = vv["movers"], vv["frames"], vv["fps"], vv["layer"]
    per_frame, share = int(o["--per-frame"]), float(o["--spray-share"])
    rng = np.random.default_rng(int(o["--seed"]))
    cols = {n: colour_of(bpy.data.objects[n]) for n in movers}
    P, C, T, V, D, F = [], [], [], [], [], []
    for f in frames[:: int(o["--frame-step"])]:
        scene.frame_set(f)
        a = element_positions(scene, movers, bpy.context.evaluated_depsgraph_get())
        scene.frame_set(f, subframe=0.5)
        b = element_positions(scene, movers, bpy.context.evaluated_depsgraph_get())
        inst_keys = [k for k in a if k.startswith("<inst>:")]
        surf_keys = [k for k in a if not k.startswith("<inst>:")]
        n_inst_tot = sum(len(a[k]) for k in inst_keys)
        n_inst = min(n_inst_tot, int(per_frame * share))
        n_surf = per_frame - n_inst
        sizes = np.array([len(a[k]) for k in surf_keys], np.float64)
        alloc = {k: 0 for k in a}
        if sizes.sum() > 0:
            for k, m in zip(surf_keys, rng.multinomial(n_surf, sizes / sizes.sum())):
                alloc[k] = int(m)
        for k in inst_keys:
            alloc[k] = int(round(n_inst * len(a[k]) / max(1, n_inst_tot)))
        for k, m in alloc.items():
            if m <= 0 or len(a[k]) == 0:
                continue
            idx = rng.choice(len(a[k]), size=min(m, len(a[k])), replace=False)
            p = a[k][idx]
            v = (b[k][idx] - p) / (0.5 / fps) if k in b and len(b[k]) == len(a[k]) else np.zeros_like(p)
            name = k.split(":", 1)[-1]
            P.append(p)
            V.append(v)
            C.append(np.tile(cols.get(name, [0.6, 0.6, 0.6]), (len(p), 1)))
            T.append(np.full(len(p), (f - frames[0]) / fps))
            D.append(np.full(len(p), 1.0 / fps))
            F.append(np.full(len(p), f))
        print("[init] frame %d: %d points (%d spray)" % (f, sum(min(m, len(a[k])) for k, m in alloc.items() if m > 0), n_inst))
    n_static = int(o["--static"]) if layer == "all" else 0
    if n_static:
        scene.frame_set(frames[len(frames) // 2])
        dg = bpy.context.evaluated_depsgraph_get()
        mset = set(movers)
        stat = [x.name for x in scene.objects if not x.hide_render and x.type == "MESH" and x.name not in mset]
        st = element_positions(scene, stat, dg)
        keys = [k for k in st if not k.startswith("<inst>:")]
        sizes = np.array([len(st[k]) for k in keys], np.float64)
        clip = (frames[-1] - frames[0]) / fps
        for k, m in zip(keys, rng.multinomial(n_static, sizes / sizes.sum())):
            if m <= 0:
                continue
            idx = rng.choice(len(st[k]), size=min(int(m), len(st[k])), replace=False)
            P.append(st[k][idx])
            V.append(np.zeros((len(idx), 3)))
            C.append(np.tile(colour_of(bpy.data.objects[k]), (len(idx), 1)))
            T.append(np.full(len(idx), clip / 2))
            D.append(np.full(len(idx), 4.0 * clip))
            F.append(np.full(len(idx), -1))
    tensors = {"positions": np.concatenate(P).astype(np.float32), "colors": np.clip(np.concatenate(C), 0, 1).astype(np.float32),
               "timestamps": np.concatenate(T).astype(np.float64), "velocities": np.concatenate(V).astype(np.float32),
               "durations": np.concatenate(D).astype(np.float64), "frame_ids": np.concatenate(F).astype(np.int64)}
    write_safetensors(o["--out"], tensors, {"format": "ftgs-init", "version": 1, "time_unit": "s", "producer": "blender-bench export_init.py"})
    sp = np.linalg.norm(tensors["velocities"], axis=1)
    print("[init] wrote %s: %d points (%d static), speed median %.3f m/s, p99 %.3f m/s, max %.3f m/s"
          % (o["--out"], len(sp), n_static, np.median(sp), np.percentile(sp, 99), sp.max()))


main()
