# User intent: pin per-view render reuse (tools/splat-spike/render_keys.py) without Blender: an image stands in for a
# render only when its own key (pose, FOV, shift, size, render settings) matches, from this dir or another one, and
# datasets rendered before per-view keys are still trusted when their old whole-set signature verifies.
import importlib.util
import json
import os
import types

import pytest

from blenderbench import splat

spec = importlib.util.spec_from_file_location("render_keys", splat.SPIKE_DIR / "render_keys.py")
rk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rk)


def _view(i, x=0.0):
    return {"name": "view_%04d.png" % i, "kind": "hero" if i == 0 else "shell",
            "matrix_world": [[1, 0, 0, i + x], [0, 1, 0, 0], [0, 0, 1, 2], [0, 0, 0, 1]],
            "hfov_deg": 50.0 + i * 0.1, "shift": [0.0, 0.0]}


def _args(reuse_from="", **kw):
    return types.SimpleNamespace(res=64, samples=32, transparent=True, frame=None, no_denoise=False,
                                 no_volumes=False, resume=True, reuse_from=reuse_from, **kw)


def _dataset(root, views, frame=1, legacy=False, a=None):
    """A finished render_views output: images, views.json and its render signature."""
    a = a or _args()
    (root / "images").mkdir(parents=True)
    for v in views:
        (root / "images" / v["name"]).write_bytes(v["name"].encode())
    (root / "views.json").write_text(json.dumps({"res": a.res, "samples": a.samples, "transparent": True,
                                                 "frame": frame, "views": views}))
    if legacy:
        (root / "render_sig.txt").write_text(rk.legacy_render_sig(a.res, a.samples, True, a.frame, False, False, views))
    else:
        common = rk.render_common(a.res, a.samples, True, frame)
        (root / "render_sig.json").write_text(json.dumps({"schema": 1, "keys": {v["name"]: rk.view_key(common, v)
                                                                                for v in views}}))
    return root


@pytest.mark.parametrize("legacy", [True, False])
def test_sky_separation_invalidates_old_images(tmp_path, legacy):
    views = [_view(0)]
    root = _dataset(tmp_path, views, legacy=legacy)
    args = _args(sky_shells=["Hawkshead • cumulus"])
    args.out = str(root)
    assert rk.prepare_resume(args, views, str(root / "images"), 1) == (set(), set())
    assert not (root / "images" / views[0]["name"]).exists()


def test_view_key_depends_on_pose_and_settings_only():
    common = rk.render_common(64, 32, True, 1)
    v = _view(3)
    assert rk.view_key(common, v) == rk.view_key(common, {**v, "name": "other.png", "kind": "detail"})
    assert rk.view_key(common, v) != rk.view_key(common, _view(3, x=0.001))
    assert rk.view_key(common, v) != rk.view_key(rk.render_common(64, 16, True, 1), v)
    assert rk.view_key(common, v) != rk.view_key(rk.render_common(64, 32, True, 2), v)
    assert rk.view_key(common, v) != rk.view_key(common, {**v, "res": 128})


def test_resume_keeps_matching_images_and_deletes_stale_ones(tmp_path):
    views = [_view(i) for i in range(4)]
    out = _dataset(tmp_path / "out", views)
    (out / "images" / "view_0003.png.partial.png").write_bytes(b"torn")
    moved = [*views[:3], _view(3, x=0.5)]  # view 3 moved: its old image must go
    kept, reused = rk.prepare_resume(_args(), moved, str(out / "images"), 1)
    assert kept == {"view_0000.png", "view_0001.png", "view_0002.png"} and not reused
    assert sorted(os.listdir(out / "images")) == ["view_0000.png", "view_0001.png", "view_0002.png"]
    keys = json.loads((out / "render_sig.json").read_text())["keys"]
    assert set(keys) == {v["name"] for v in moved}


def test_no_resume_flag_trusts_nothing(tmp_path):
    views = [_view(i) for i in range(3)]
    out = _dataset(tmp_path / "out", views)
    a = types.SimpleNamespace(**{**vars(_args()), "resume": False})
    kept, _ = rk.prepare_resume(a, views, str(out / "images"), 1)
    assert kept == set() and os.listdir(out / "images") == []


def test_reuse_hard_links_matching_views_from_another_set(tmp_path):
    base = [_view(i) for i in range(5)]
    src = _dataset(tmp_path / "base", base)
    grown = [*base, _view(5), _view(6)]  # the upgrade: the base views verbatim plus new ones
    out = tmp_path / "up"
    (out / "images").mkdir(parents=True)
    kept, reused = rk.prepare_resume(_args(reuse_from=str(src)), grown, str(out / "images"), 1)
    assert kept == set() and reused == {v["name"] for v in base}
    for v in base:
        assert os.path.samefile(out / "images" / v["name"], src / "images" / v["name"])  # no extra disk
    assert not (out / "images" / "view_0005.png").exists()  # new views are left to render
    # a set rendered with other settings lends nothing
    other = tmp_path / "up2"
    (other / "images").mkdir(parents=True)
    _k, reused2 = rk.prepare_resume(types.SimpleNamespace(**{**vars(_args(reuse_from=str(src))), "samples": 64}),
                                    grown, str(other / "images"), 1)
    assert reused2 == set()


def test_reuse_matches_by_key_not_by_name(tmp_path):
    base = [_view(i) for i in range(3)]
    src = _dataset(tmp_path / "base", base)
    renamed = [{**base[2], "name": "view_0000.png"}]
    out = tmp_path / "up"
    (out / "images").mkdir(parents=True)
    _k, reused = rk.prepare_resume(_args(reuse_from=str(src)), renamed, str(out / "images"), 1)
    assert reused == {"view_0000.png"}
    assert (out / "images" / "view_0000.png").read_bytes() == b"view_0002.png"


@pytest.mark.parametrize("frame_arg", [None, 1])
def test_a_legacy_dataset_is_trusted_when_its_signature_verifies(tmp_path, frame_arg):
    base = [_view(i) for i in range(4)]
    a = types.SimpleNamespace(**{**vars(_args()), "frame": frame_arg})
    src = _dataset(tmp_path / "base", base, frame=1, legacy=True, a=a)
    keys = rk.dataset_keys(str(src))
    assert set(keys) == {v["name"] for v in base}
    out = tmp_path / "up"
    (out / "images").mkdir(parents=True)
    _k, reused = rk.prepare_resume(_args(reuse_from=str(src)), [*base, _view(4)], str(out / "images"), 1)
    assert len(reused) == 4


def test_a_legacy_dataset_whose_signature_does_not_verify_lends_nothing(tmp_path):
    base = [_view(i) for i in range(4)]
    src = _dataset(tmp_path / "base", base, legacy=True)
    (src / "render_sig.txt").write_text("0" * 40)
    assert rk.dataset_keys(str(src)) == {}


def test_an_interrupted_legacy_render_of_the_same_set_resumes(tmp_path):
    views = [_view(i) for i in range(3)]
    out = tmp_path / "out"
    (out / "images").mkdir(parents=True)
    (out / "images" / "view_0000.png").write_bytes(b"x")
    a = _args()
    (out / "render_sig.txt").write_text(rk.legacy_render_sig(a.res, a.samples, True, a.frame, False, False, views))
    kept, _ = rk.prepare_resume(a, views, str(out / "images"), 1)
    assert kept == {"view_0000.png"}
    assert not (out / "render_sig.txt").exists() and (out / "render_sig.json").exists()
