# User intent: the two helpers that run inside the runner's ftgs venv (the eval video and the web export) must write what
# the viewer and the operator expect - checked here on the CPU with tiny inputs, without openftgs or a GPU.
"""CPU checks of tools/splat-spike/ftgs_video.py and ftgs_export_ply.py (need NumPy + Pillow: run with
uv run --with numpy --with pillow pytest tests/test_splat4d_tools.py; skipped in the plain harness env)."""
import importlib.util
import json
import struct

import pytest

np = pytest.importorskip("numpy")
pytest.importorskip("PIL")

from blenderbench import splat  # noqa: E402


def _load(name):
    spec = importlib.util.spec_from_file_location(name, splat.SPIKE_DIR / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _manifest(tmp_path):
    cam = {"width": 8, "height": 8, "model": "pinhole", "K": [[8, 0, 4], [0, 8, 4], [0, 0, 1]],
           "world_to_camera": [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 2], [0, 0, 0, 1]]}
    images, cameras = [], {}
    for i, f in enumerate((10, 11, 12)):
        for name, split in (("c00", "train"), ("orbit", "test"), ("hero", "test"), ("h00", "test")):
            cid = "f%06d_%s" % (f, name)
            cameras[cid] = cam
            images.append({"camera": cid, "timestamp": i / 24, "frame_index": f, "path": f"images_rgb/{f:06d}/{name}.png",
                           "split": split})
    m = {"format": "ftgs-scene", "version": 1, "time_unit": "s", "cameras": cameras, "images": images,
         "metadata": {"fps": 24}}
    path = tmp_path / "scene_rgb.json"
    path.write_text(json.dumps(m))
    return path


def test_video_requests_cover_one_kind_in_frame_order_and_chunk(tmp_path):
    v = _load("ftgs_video")
    listing = v.make_requests(str(_manifest(tmp_path)), "orbit", [0, 0.6, 0], str(tmp_path / "req"), chunk=2)
    assert [c["n"] for c in listing] == [2, 1]
    req = json.loads((tmp_path / "req" / listing[0]["request"]).read_text())
    assert req["format"] == "ftgs-render-request" and req["background"] == [0, 0.6, 0]
    assert [it["id"] for it in req["items"]] == ["f000010_orbit", "f000011_orbit"]
    assert req["items"][1]["timestamp"] == pytest.approx(1 / 24)
    assert set(req["items"][0]["camera"]) == {"width", "height", "K", "world_to_camera"}
    assert json.loads((tmp_path / "req" / "orbit.requests.json").read_text())["kind"] == "orbit"
    with pytest.raises(SystemExit):
        v.make_requests(str(_manifest(tmp_path)), "nope", [0, 0, 0], str(tmp_path / "req2"))


def test_side_by_side_frame_and_psnr():
    v = _load("ftgs_video")
    truth = np.zeros((64, 64, 3), np.uint8)
    pred = truth.copy()
    pred[0, 0] = 255
    canvas = v.side_by_side(truth, pred, 12, 64)
    assert canvas.size == (128, 64 + v.CAPTION_H)
    assert v.psnr(truth, truth) == 100.0 and 30 < v.psnr(truth, pred) < 50


def _model(n=3):
    rng = np.random.default_rng(0)
    return {"position": rng.normal(size=(n, 3)).astype(np.float32), "velocity": np.array([[1, 2, 3]] * n, np.float32),
            "time_center": np.array([0.1, 0.5, 1.0])[:n], "duration": np.array([0.05, 0.2, 0.5])[:n],
            "scale": np.full((n, 3), 0.01, np.float32), "rotation": np.tile([1, 0, 0, 0], (n, 1)).astype(np.float32),
            "opacity": np.array([0.5, 0.9, 0.001], np.float32)[:n], "sh": np.zeros((n, 16, 3), np.float32)}


def test_export_ply_columns_and_y_up_velocity(tmp_path):
    e = _load("ftgs_export_ply")
    names, body = e.columns(_model())
    assert names[:9] == ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2"]
    assert names[-5:] == ["t_center", "t_duration", "vel_x", "vel_y", "vel_z"] and len(names) == 9 + 45 + 8 + 5
    row = dict(zip(names, body[0]))
    # splat-transform -r 90,0,0 maps (x, y, z) -> (x, z, -y) and leaves extra columns alone: velocity is pre-turned
    assert (row["vel_x"], row["vel_y"], row["vel_z"]) == (1.0, 3.0, -2.0)
    assert row["t_center"] == pytest.approx(0.1) and row["opacity"] == pytest.approx(0.0, abs=1e-6)  # logit(0.5)
    assert row["scale_0"] == pytest.approx(np.log(0.01))
    e.write_ply(tmp_path / "m.ply", names, body)
    data = (tmp_path / "m.ply").read_bytes()
    end = data.index(b"end_header\n") + len(b"end_header\n")
    assert b"element vertex 3" in data[:end] and len(data) - end == 3 * len(names) * 4
    first = struct.unpack_from("<%df" % len(names), data, end)
    assert first[names.index("vel_y")] == 3.0


def test_export_keeps_the_time_fields_inside_float16(tmp_path):
    # j717's diverged model had durations of ~8e6 s, which splat-transform refused for its f16 blind field
    e = _load("ftgs_export_ply")
    m = _model()
    m["duration"] = np.array([8.2e6, 0.2, 1e9])
    m["time_center"] = np.array([0.1, 9e5, -9e5])
    names, body = e.columns(m)
    col = {n: body[:, i] for i, n in enumerate(names)}
    assert col["t_duration"].max() == e.DURATION_CAP_S and col["t_duration"][1] == pytest.approx(0.2)
    assert np.abs(col["t_center"]).max() <= e.F16_SAFE


def test_travel_bounds_follow_motion_and_skip_invisible():
    e = _load("ftgs_export_ply")
    m = _model()
    m["position"] = np.zeros((3, 3), np.float32)
    b = e.travel_bounds(m, 0.0, 1.0, lo_pct=0, hi_pct=100)
    # the third Gaussian is below the cull everywhere: only the first two count; motion (1,2,3) m/s in y-up is (1,3,-2)
    assert b["max"][0] > 0 and b["max"][1] > b["max"][0] and b["min"][2] < 0
    reach = np.sqrt(2 * np.log(0.9 * 255)) * 0.2
    assert b["max"][0] == pytest.approx(min(reach, 0.5), rel=1e-6)
