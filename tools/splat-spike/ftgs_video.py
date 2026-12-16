# User intent: let the operator judge a trained 4D splat by eye: render it from held-out cameras the trainer never saw
# (a smooth orbit around the movers, and the run's own camera) at every frame, and put it next to Blender's ground
# truth in one side-by-side MP4 per path.
"""Runs in the ftgs venv (openftgs + torch + Pillow + NumPy).

python ftgs_video.py request SCENE_RGB.json --kind orbit --bg 0,0.6,0 --out-dir DIR [--chunk 24]
    writes DIR/<kind>_<i>.request.json (ftgs-render-request v1, one item per test image of that kind, id = its camera)
    and DIR/<kind>.requests.json listing them; render each with ftgs render MODEL --request R --out R.renders.safetensors
python ftgs_video.py compose SCENE_RGB.json --kind orbit --dir DIR --out OUT.mp4 --ffmpeg FFMPEG [--fps 24] [--height 720]
    reads those renders, writes DIR/<kind>_frames/%05d.png ([ground truth | 4D splat], captions, frame number), a
    poster PNG (first / middle / last frame) next to OUT, and encodes OUT (H.264, yuv420p). Prints per-frame PSNR of
    the 4D render against the ground truth (the same images the eval scores) into OUT's .json sidecar.
The test images are named f<frame>_<kind> by render_video.py (kind orbit, hero or h00...).
"""
import argparse
import hashlib
import json
import math
import os
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

CAPTION_H = 28


def load_manifest(path):
    with open(path) as fh:
        return json.load(fh)


def kind_of(camera_id):
    return camera_id.rsplit("_", 1)[-1] if "_" in camera_id else camera_id


def test_images(manifest, kind):
    """The manifest's test images of one kind (orbit, hero, h00...), in frame order."""
    rows = [im for im in manifest["images"] if im.get("split") == "test" and kind_of(im["camera"]) == kind]
    return sorted(rows, key=lambda im: (im.get("frame_index", 0), im["timestamp"]))


def make_requests(manifest_path, kind, bg, out_dir, chunk=24):
    m = load_manifest(manifest_path)
    rows = test_images(m, kind)
    if not rows:
        raise SystemExit("no test images of kind %r in %s" % (kind, manifest_path))
    os.makedirs(out_dir, exist_ok=True)
    listing = []
    for i in range(0, len(rows), max(1, chunk)):
        items = []
        for im in rows[i:i + chunk]:
            cam = dict(m["cameras"][im["camera"]])
            for key in ("K", "world_to_camera"):  # per-image overrides of a moving camera
                if key in im:
                    cam[key] = im[key]
            items.append({"id": im["camera"], "timestamp": im["timestamp"],
                          "camera": {k: cam[k] for k in ("width", "height", "K", "world_to_camera")}})
        req = {"format": "ftgs-render-request", "version": 1, "time_unit": m.get("time_unit", "s"),
               "background": list(bg), "sh_degree": None, "items": items}
        name = "%s_%03d" % (kind, i // max(1, chunk))
        path = os.path.join(out_dir, name + ".request.json")
        with open(path, "w") as fh:
            json.dump(req, fh)
        listing.append({"request": name + ".request.json", "renders": name + ".renders.safetensors", "n": len(items)})
    with open(os.path.join(out_dir, kind + ".requests.json"), "w") as fh:
        json.dump({"kind": kind, "manifest": os.path.abspath(manifest_path), "chunks": listing}, fh, indent=1)
    return listing


def to_u8(rgb):
    a = rgb.detach().cpu().numpy() if hasattr(rgb, "detach") else np.asarray(rgb)
    return np.clip(a * 255.0 + 0.5, 0, 255).astype(np.uint8)


def psnr(a, b):
    mse = float(np.mean((a.astype(np.float64) / 255.0 - b.astype(np.float64) / 255.0) ** 2))
    return 100.0 if mse <= 0 else min(100.0, 10.0 * math.log10(1.0 / mse))


def side_by_side(truth, pred, frame, height):
    h, w = truth.shape[:2]
    scale = height / float(h)
    size = (max(2, int(round(w * scale / 2)) * 2), height)
    left = Image.fromarray(truth).resize(size, Image.LANCZOS)
    right = Image.fromarray(pred).resize(size, Image.LANCZOS)
    canvas = Image.new("RGB", (size[0] * 2, height + CAPTION_H), (24, 24, 24))
    canvas.paste(left, (0, CAPTION_H))
    canvas.paste(right, (size[0], CAPTION_H))
    draw = ImageDraw.Draw(canvas)
    draw.text((8, 8), "BLENDER (ground truth)", fill=(230, 230, 230))
    draw.text((size[0] + 8, 8), "4D SPLAT (held-out camera)", fill=(230, 230, 230))
    label = "frame %d" % frame
    draw.text((size[0] * 2 - 8 - 7 * len(label), 8), label, fill=(160, 160, 160))
    return canvas


def compose(manifest_path, kind, work_dir, out, ffmpeg, fps=24.0, height=720):
    from openftgs.io import read_renders
    m = load_manifest(manifest_path)
    root = os.path.dirname(os.path.abspath(manifest_path))
    rows = {im["camera"]: im for im in test_images(m, kind)}
    with open(os.path.join(work_dir, kind + ".requests.json")) as fh:
        listing = json.load(fh)["chunks"]
    frames_dir = os.path.join(work_dir, kind + "_frames")
    os.makedirs(frames_dir, exist_ok=True)
    for old in os.listdir(frames_dir):
        os.remove(os.path.join(frames_dir, old))
    height -= height % 2  # H.264 / yuv420p needs even sides
    per_frame, index = [], 0
    for chunk in listing:
        req_path = os.path.join(work_dir, chunk["request"])
        digest = hashlib.sha256(open(req_path, "rb").read()).hexdigest()
        renders = read_renders(Path(work_dir) / chunk["renders"], request_sha256=digest)
        with open(req_path) as fh:
            ids = [item["id"] for item in json.load(fh)["items"]]
        for cid in ids:
            im = rows[cid]
            truth = np.asarray(Image.open(os.path.join(root, im["path"])).convert("RGB"))
            pred = to_u8(renders.rgb[cid])
            if pred.shape != truth.shape:
                raise SystemExit("render %s is %s, ground truth %s" % (cid, pred.shape, truth.shape))
            frame = int(im.get("frame_index", index))
            per_frame.append({"camera": cid, "frame": frame, "psnr": round(psnr(truth, pred), 3)})
            canvas = side_by_side(truth, pred, frame, height)
            canvas.save(os.path.join(frames_dir, "%05d.png" % index))
            index += 1
    if not index:
        raise SystemExit("nothing rendered for kind %r" % kind)
    picks = sorted({0, index // 2, index - 1})
    posters = {i: Image.open(os.path.join(frames_dir, "%05d.png" % i)).convert("RGB") for i in picks}
    w, h = posters[picks[0]].size
    sheet = Image.new("RGB", (w, h * len(picks)), (24, 24, 24))
    for row, i in enumerate(picks):
        sheet.paste(posters[i], (0, h * row))
    base = os.path.splitext(out)[0]
    os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
    sheet.save(base + ".poster.png")
    tmp = base + ".tmp.mp4"
    cmd = [ffmpeg, "-y", "-loglevel", "error", "-framerate", "%g" % fps, "-i", os.path.join(frames_dir, "%05d.png"),
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-movflags", "+faststart", tmp]
    subprocess.run(cmd, check=True)
    os.replace(tmp, out)
    values = [r["psnr"] for r in per_frame]
    info = {"kind": kind, "frames": len(per_frame), "fps": fps, "psnr_mean": round(sum(values) / len(values), 3),
            "psnr_min": min(values), "per_frame": per_frame, "video": os.path.basename(out),
            "poster": os.path.basename(base + ".poster.png")}
    with open(base + ".json", "w") as fh:
        json.dump(info, fh, indent=1)
    return info


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("request")
    r.add_argument("manifest")
    r.add_argument("--kind", required=True)
    r.add_argument("--bg", default="0,0.6,0")
    r.add_argument("--out-dir", required=True)
    r.add_argument("--chunk", type=int, default=24)
    c = sub.add_parser("compose")
    c.add_argument("manifest")
    c.add_argument("--kind", required=True)
    c.add_argument("--dir", required=True)
    c.add_argument("--out", required=True)
    c.add_argument("--ffmpeg", default="ffmpeg")
    c.add_argument("--fps", type=float, default=24.0)
    c.add_argument("--height", type=int, default=720)
    a = ap.parse_args(argv)
    if a.cmd == "request":
        listing = make_requests(a.manifest, a.kind, [float(x) for x in a.bg.split(",")], a.out_dir, a.chunk)
        print("[video] %s: %d request file(s), %d images" % (a.kind, len(listing), sum(x["n"] for x in listing)))
    else:
        info = compose(a.manifest, a.kind, a.dir, a.out, a.ffmpeg, a.fps, a.height)
        print("[video] %s: %d frames, PSNR mean %.2f dB -> %s" % (a.kind, info["frames"], info["psnr_mean"], a.out))


if __name__ == "__main__":
    main()
