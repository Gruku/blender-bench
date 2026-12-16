# User intent: one side-by-side image per scene for the spike write-up - Cycles hero | splat in the browser |
# today's GLB viewer - so the fidelity difference is visible at a glance.
"""uv run --no-project --with pillow python montage.py <compare_dir> <name> [<name> ...]

Reads <name>_cycles_hero.png, <name>_splat_sog.png, <name>_glb.png; writes <name>_montage.png.
The GLB shot is the live viewer's canvas (not square): it is centre-cropped to a square, so its framing
is approximate - it opens from the same contestant camera but at the page's aspect ratio.
"""
import os
import sys

try:  # the spike CLI below needs PIL; contact_sheet (numpy + OIIO) does not
    from PIL import Image, ImageDraw
except ImportError:  # pragma: no cover
    Image = ImageDraw = None


def square(im, size=768):
    w, h = im.size
    s = min(w, h)
    im = im.crop(((w - s) // 2, (h - s) // 2, (w - s) // 2 + s, (h - s) // 2 + s))
    return im.resize((size, size), Image.LANCZOS)


def _as_rgb(img):
    """Path (via OIIO) or array -> float32 (H, W, 3) in [0, 1]; RGBA is premultiplied over black."""
    import numpy as np
    if isinstance(img, (str, bytes, os.PathLike)):
        import OpenImageIO as oiio
        inp = oiio.ImageInput.open(os.fspath(img))
        if inp is None:
            raise FileNotFoundError("cannot read %s: %s" % (img, oiio.geterror()))
        arr = np.asarray(inp.read_image(oiio.UINT8), dtype=np.float32) / 255.0
        inp.close()
    else:
        arr = np.asarray(img, dtype=np.float32)
    if arr.ndim == 2:
        arr = arr[..., None]
    if arr.shape[2] == 1:
        arr = np.repeat(arr, 3, axis=2)
    if arr.shape[2] >= 4:
        arr = arr[..., :3] * arr[..., 3:4]
    return arr[..., :3]


def _fit(arr, tile):
    """Centre-crop square and nearest-neighbour resize to tile x tile."""
    import numpy as np
    h, w = arr.shape[:2]
    s = min(h, w)
    y0, x0 = (h - s) // 2, (w - s) // 2
    arr = arr[y0:y0 + s, x0:x0 + s]
    idx = (np.arange(tile) * s // tile)
    return arr[idx][:, idx]


def build_sheet(pairs, tile=384, header=22):
    """pairs: [(label, gt, splat)], each image a path or an array. Returns float32 (H, W, 3):
    one row per pair, GT | splat tiles, with a header strip per row (text drawn by contact_sheet)."""
    import numpy as np
    rows = []
    for _label, gt, sp in pairs:
        strip = np.full((header, tile * 2, 3), 0.05, np.float32)
        rows.append(np.concatenate([strip, np.concatenate([_fit(_as_rgb(gt), tile), _fit(_as_rgb(sp), tile)], axis=1)], axis=0))
    return np.concatenate(rows, axis=0) if rows else np.zeros((0, tile * 2, 3), np.float32)


def contact_sheet(pairs, out, tile=384, header=22):
    """Write a GT | splat contact sheet PNG. pairs: [(label, gt_path_or_array, splat_path_or_array)].
    Needs OpenImageIO (Blender python) for file IO and the labels."""
    import numpy as np
    import OpenImageIO as oiio
    sheet = build_sheet(pairs, tile, header)
    h, w = sheet.shape[:2]
    buf = oiio.ImageBuf(oiio.ImageSpec(w, h, 3, oiio.FLOAT))
    buf.set_pixels(oiio.ROI(0, w, 0, h, 0, 1, 0, 3), np.ascontiguousarray(sheet))
    row_h = header + tile
    for i, (label, _g, _s) in enumerate(pairs):
        for text, x in ((str(label) + "  GT", 6), ("splat", tile + 6)):
            oiio.ImageBufAlgo.render_text(buf, x, i * row_h + header - 7, text, 13, "", (0.85, 0.87, 0.9, 1.0))
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    if not buf.write(out):
        raise OSError("cannot write %s: %s" % (out, buf.geterror()))
    return out


def main():
    d = sys.argv[1]
    for name in sys.argv[2:]:
        tiles = [("Cycles hero (ground truth)", f"{name}_cycles_hero.png"),
                 ("Splat in browser (Spark, SOG)", f"{name}_splat_sog.png"),
                 ("GLB viewer today (live site)", f"{name}_glb.png")]
        out = Image.new("RGB", (768 * 3, 768 + 28), (13, 15, 18))
        draw = ImageDraw.Draw(out)
        for i, (label, fn) in enumerate(tiles):
            p = os.path.join(d, fn)
            if os.path.exists(p):
                out.paste(square(Image.open(p).convert("RGB")), (768 * i, 28))
            draw.text((768 * i + 8, 8), label, fill=(216, 221, 227))
        out.save(os.path.join(d, f"{name}_montage.png"))
        print(os.path.join(d, f"{name}_montage.png"))


if __name__ == "__main__":
    main()
