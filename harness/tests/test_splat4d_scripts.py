# User intent: the spike scripts the probe job runs (frame spec, flatten, blank-image PSNR) are checked on the dev PC
# without a GPU: the pure parts always, the numpy / Pillow parts when those are installed (the ftgs venv has them).
import importlib.util
import json

import pytest

from blenderbench import splat


def load(name):
    spec = importlib.util.spec_from_file_location("t_" + name, splat.SPIKE_DIR / (name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_parse_frames():
    fs = load("framespec")
    assert fs.parse_frames("", 1, 4) == [1, 2, 3, 4]
    assert fs.parse_frames("41-52", 1, 72) == list(range(41, 53))
    assert fs.parse_frames("1-10:3", 1, 72) == [1, 4, 7, 10]
    assert fs.parse_frames("7", 1, 72) == [7]
    assert fs.parse_frames("mid:12", 1, 72) == list(range(31, 43))
    assert fs.parse_frames("mid:4", 1, 10) == [4, 5, 6, 7]
    assert fs.parse_frames("mid:12", 5, 8) == [5, 6, 7, 8]  # the range is shorter than N: all of it
    for bad in ("5-3", "mid:0", "1-5:0"):
        with pytest.raises(ValueError):
            fs.parse_frames(bad, 1, 72)


def test_count_frames():
    fs = load("framespec")
    assert fs.count_frames("41-52") == 12 and fs.count_frames("mid:12") == 12
    assert fs.count_frames("mid:12", 1, 5) == 5 and fs.count_frames("", 1, 72) == 72 and fs.count_frames("") is None


def test_render_video_uses_the_shared_frame_spec():
    text = (splat.SPIKE_DIR / "render_video.py").read_text(encoding="utf-8")
    assert "from framespec import parse_frames" in text and "return parse_frames(spec, scene.frame_start, scene.frame_end)" in text


def test_flatten_composites_over_the_background_and_resumes(tmp_path):
    np = pytest.importorskip("numpy")
    Image = pytest.importorskip("PIL.Image")
    fl = load("flatten_rgba")
    (tmp_path / "images" / "000001").mkdir(parents=True)
    rgba = np.zeros((4, 4, 4), np.uint8)
    rgba[:2, :, :] = (255, 0, 0, 255)   # opaque red top half; the bottom half is transparent
    Image.fromarray(rgba, "RGBA").save(tmp_path / "images" / "000001" / "c00.png")
    manifest = {"images": [{"camera": "a", "path": "images/000001/c00.png", "split": "train"}], "metadata": {}}
    (tmp_path / "scene.json").write_text(json.dumps(manifest))
    n, out = fl.flatten(str(tmp_path / "scene.json"), [0, 0.6, 0])
    assert n == 1
    flat = json.loads((tmp_path / "scene_rgb.json").read_text())
    assert flat["images"][0]["path"] == "images_rgb/000001/c00.png"
    assert flat["metadata"]["background"] == pytest.approx([0, 0.6, 0]) and flat["metadata"]["alpha"] is False
    px = np.asarray(Image.open(tmp_path / "images_rgb" / "000001" / "c00.png"))
    assert tuple(px[0, 0]) == (255, 0, 0) and tuple(px[3, 3]) == (0, 153, 0)
    stamp = (tmp_path / "images_rgb" / "000001" / "c00.png").stat().st_mtime_ns
    fl.flatten(str(tmp_path / "scene.json"), [0, 0.6, 0])  # an image already flattened is kept
    assert (tmp_path / "images_rgb" / "000001" / "c00.png").stat().st_mtime_ns == stamp
    with pytest.raises(ValueError):
        fl.parse_bg("0,2,0")


def test_blank_psnr_is_the_floor_a_trained_model_must_beat(tmp_path):
    np = pytest.importorskip("numpy")
    Image = pytest.importorskip("PIL.Image")
    bp = load("blank_psnr")
    img = np.zeros((10, 10, 3), np.uint8)
    img[:, :, 1] = 153                  # exactly the background colour (0, 0.6, 0)
    Image.fromarray(img).save(tmp_path / "empty.png")
    img2 = img.copy()
    img2[:5, :, :] = 255                # half the pixels differ
    Image.fromarray(img2).save(tmp_path / "half.png")
    (tmp_path / "s.json").write_text(json.dumps({"images": [
        {"path": "empty.png", "split": "test"}, {"path": "half.png", "split": "test"}, {"path": "half.png", "split": "train"}]}))
    res = bp.psnr_blank(str(tmp_path / "s.json"), [0, 0.6, 0], "test")
    assert res["n"] == 2 and res["psnr_min"] < 10 and res["psnr_mean"] > res["psnr_min"]
    assert bp.psnr_blank(str(tmp_path / "s.json"), [0, 0.6, 0], "nope")["psnr_mean"] is None
