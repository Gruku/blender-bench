# User intent: pin the operator-marked weak views ("anchors"): what an anchor is and how it is saved per run
# (splat_anchors.py), how its focus region is summarised for the planner (tools/splat-spike/anchor_views.py, no Blender), and that the
# viewer's camera convention round-trips to the Blender poses the planner renders from.
# Run: uv run --with numpy python -m pytest tests/test_splat_anchors.py
import importlib.util
import json
import math

import pytest

from blenderbench import jobs, splat, splat_anchors as sa

np = pytest.importorskip("numpy")  # the region geometry is numpy (Blender's); the harness env has none

spec = importlib.util.spec_from_file_location("anchor_views", splat.SPIKE_DIR / "anchor_views.py")
av = importlib.util.module_from_spec(spec)
spec.loader.exec_module(av)

BOUNDS = ([-5.0, -5.0, 0.0], [5.0, 5.0, 4.0])
ANCHOR = {"id": "a1", "position": [0.0, 4.0, 1.5], "target": [0.0, 0.0, 1.0], "fov_deg": 50.0}  # behind the subject


def raw(**kw):
    return {**ANCHOR, **kw}


def test_an_anchor_is_validated_and_trimmed():
    out = sa.sanitize_anchor({**raw(), "note": "  back of the dog  ", "junk": 1})
    assert out == {**ANCHOR, "note": "back of the dog"}
    for bad in (raw(id="bad id"), raw(position=[0, 0]), raw(position=[0, float("nan"), 0]), raw(target=ANCHOR["position"]),
                raw(fov_deg="wide"), "x"):
        with pytest.raises(ValueError):
            sa.sanitize_anchor(bad)
    assert sa.sanitize_anchor(raw(fov_deg=400))["fov_deg"] == 110.0 and sa.sanitize_anchor(raw(fov_deg=1))["fov_deg"] == 15.0


def test_anchors_are_saved_per_run_listed_and_removed(tmp_path):
    assert sa.load(tmp_path) == []
    one = sa.add(tmp_path, {k: v for k, v in raw().items() if k != "id"})
    assert len(one) == 1 and sa.load(tmp_path) == one and one[0]["created_at"]
    two = sa.add(tmp_path, raw(note="second"))  # a fresh id is made when the client's is taken
    assert [a["note"] for a in two] == ["", "second"] and len({a["id"] for a in two}) == 2
    left = sa.remove(tmp_path, two[0]["id"])
    assert [a["id"] for a in left] == [two[1]["id"]] and sa.load(tmp_path) == left
    assert sa.remove(tmp_path, "nope") is None
    assert (tmp_path / "splat" / sa.ANCHORS_FILE).is_file()


def test_a_run_holds_a_bounded_number_of_anchors(tmp_path):
    for i in range(sa.MAX_ANCHORS):
        sa.add(tmp_path, raw(id=f"b{i}"))
    with pytest.raises(ValueError, match="marked views"):
        sa.add(tmp_path, raw(id="extra"))


def test_a_broken_file_is_no_anchors(tmp_path):
    (tmp_path / "splat").mkdir()
    (tmp_path / "splat" / sa.ANCHORS_FILE).write_text("{not json")
    assert sa.load(tmp_path) == []
    (tmp_path / "splat" / sa.ANCHORS_FILE).write_text(json.dumps({"anchors": [raw(), {"id": "x"}]}))
    assert [a["id"] for a in sa.load(tmp_path)] == ["a1"]  # the bad entry is skipped


def test_job_params_carry_validated_anchors():
    spec_ = jobs.JOBS["splat-upgrade"]
    params = jobs.normalize_params(spec_, {"anchors": [{**raw(), "created_at": "x"}], "anchor_frac": 0.3})
    assert params["anchors"] == [{**ANCHOR, "note": ""}] and params["anchor_frac"] == 0.3
    assert jobs.normalize_params(spec_, {})["anchors"] is None and jobs.normalize_params(spec_, {"anchors": []})["anchors"] is None
    with pytest.raises(ValueError, match="anchors"):
        jobs.normalize_params(spec_, {"anchors": [raw(position=[1, 2])]})
    with pytest.raises(ValueError, match="at most"):
        jobs.normalize_params(spec_, {"anchors": [raw(id=f"b{i}") for i in range(sa.MAX_ANCHORS + 1)]})
    with pytest.raises(ValueError, match="unique"):
        jobs.normalize_params(spec_, {"anchors": [raw(), raw()]})


def test_config_knows_the_anchor_keys():
    from blenderbench.config import SplatSettings
    s = SplatSettings.from_raw({"upgrade_anchor_frac": 0.25, "upgrade_anchor_views": 6})
    assert (s.upgrade_anchor_frac, s.upgrade_anchor_views) == (0.25, 6)
    assert SplatSettings.from_raw({}).upgrade_anchor_frac == 0.65  # the config.toml value (most of the added views)


# --- the planner's geometry ------------------------------------------------------------------------------------

def test_budget_splits_a_share_of_the_added_views_across_anchors():
    assert av.budget(200, 2, 0.65, 100) == [65, 65]           # 130 asked, shared evenly
    assert av.budget(200, 2, 0.65, 40) == [40, 40]            # ... capped per anchor
    assert av.budget(100, 3, 0.65, 100) == [22, 22, 21]       # 65 shared, earlier anchors take the remainder
    assert av.budget(200, 0, 0.65, 100) == [] and av.budget(0, 2, 0.65, 100) == []
    assert av.budget(100, 3, 0.0, 10) == [1, 1, 1]            # a marked view is always rendered
    assert av.budget(2, 5, 0.65, 10) == [1, 1, 0, 0, 0]       # ...but never more than the upgrade adds
    assert sum(av.budget(50, 4, 1.0, 40)) == 50


def _wall_points(n=400):
    """A flat 2 x 2 sign facing +Y (normals +Y) and a subject blob around the origin with outward normals."""
    rng = np.random.default_rng(1)
    sign = np.stack([rng.uniform(-1, 1, n), np.full(n, 3.0), rng.uniform(0.5, 2.5, n)], axis=1)
    sign_n = np.tile([0.0, 1.0, 0.0], (n, 1))
    d = rng.normal(size=(n, 3))
    d /= np.linalg.norm(d, axis=1)[:, None]
    blob = d * 0.8 + [0, 0, 0.9]
    return sign, sign_n, blob, d


def test_frustum_weights_favour_the_centre_and_the_target_and_fade_the_background():
    w = av.frustum_weights([4.0, 4.0, 4.0, 6.0, 14.0], [0.0, 1.0, 0.0, 0.0, 0.0], 4.0, [0.0, 0.0, 3.0, 0.0, 0.0])
    assert w[0] == pytest.approx(1.0)
    assert w[1] < w[0] and w[2] < w[0]                 # frame edge, far from the target
    assert w[3] == pytest.approx(w[0]) and w[4] == 0.0  # in front of 1.6x the distance: full; past 3.2x: gone


def test_a_flat_face_is_viewed_from_its_front_hemisphere_and_a_subject_from_the_anchors_arc():
    sign, sign_n, blob, blob_n = _wall_points()
    cam = [0.0, 8.0, 1.5]
    s = av.summarize(sign, sign_n, np.ones(len(sign)), cam)
    assert s["flat"] and s["coherence"] > 0.99 and s["half_deg"] == av.FLAT_HALF_DEG
    assert s["axis"] == pytest.approx([0.0, 1.0, 0.0], abs=1e-6) and s["radius"] == pytest.approx(1.2, abs=0.35)
    assert s["center"] == pytest.approx([0.0, 3.0, 1.5], abs=0.2)
    back = av.summarize(blob, blob_n, np.ones(len(blob)), [0.0, 6.0, 0.9])     # camera behind (+Y side) of the blob
    assert not back["flat"] and back["half_deg"] == av.SUBJECT_HALF_DEG
    assert back["axis"] == pytest.approx([0.0, 1.0, 0.0], abs=0.1)
    # the facing normals flip toward the camera: the same sign seen from behind is still one flat face, axis flipped
    behind = av.summarize(sign, sign_n, np.ones(len(sign)), [0.0, -8.0, 1.5])
    assert behind["flat"] and behind["axis"] == pytest.approx([0.0, -1.0, 0.0], abs=1e-6)


def test_summarize_uses_the_core_and_the_weights():
    sign, sign_n, blob, blob_n = _wall_points(200)
    pts, nrm = np.vstack([sign, blob]), np.vstack([sign_n, blob_n])
    w = np.r_[np.ones(len(sign)), np.full(len(blob), 0.1)]   # the blob is below the core threshold
    s = av.summarize(pts, nrm, w, [0.0, 8.0, 1.5])
    assert s["flat"] and s["n"] == len(sign)


def test_cap_dirs_cover_the_hemisphere_evenly_and_respect_the_elevation_range():
    d = av.cap_dirs([0.0, 1.0, 0.0], 80.0, 200)
    assert len(d) == 200 and np.allclose(np.linalg.norm(d, axis=1), 1.0)
    ang = np.degrees(np.arccos(np.clip(d @ np.array([0.0, 1.0, 0.0]), -1, 1)))
    assert ang.max() <= 80.0 and ang.max() > 75.0 and (ang < 20).sum() > 5     # centre to rim, no gaps
    assert abs(d[:, 0].mean()) < 0.05 and abs(d[:, 2].mean()) < 0.05            # symmetric around the axis
    low = av.cap_dirs([0.0, 1.0, 0.0], 100.0, 400, (-10.0, 60.0))
    assert 0 < len(low) < 400 and np.degrees(np.arcsin(low[:, 2])).min() >= -10.0 - 1e-9 and np.degrees(np.arcsin(low[:, 2])).max() <= 60.0 + 1e-9
    up = av.cap_dirs([0.0, 0.0, 1.0], 80.0, 50)                                  # a vertical axis has its own basis
    assert np.allclose(np.linalg.norm(up, axis=1), 1.0) and (up[:, 2] > 0).all()


def test_focus_distances_frame_the_region_within_reach_and_keep_a_minimum():
    d = av.focus_distances(0.5, math.radians(50), 3.0, 0.1)
    fit = 1.2 * 0.5 / math.tan(math.radians(25))
    assert d == sorted(d) and d[0] == pytest.approx(0.5 * fit, rel=1e-3) and d[-1] == pytest.approx(2.4 * fit, rel=1e-3)
    assert min(av.focus_distances(0.01, math.radians(50), 3.0, 0.4)) == pytest.approx(0.4)       # min distance wins
    assert max(av.focus_distances(5.0, math.radians(50), 3.0, 0.1)) == pytest.approx(av.MAX_REACH * 3.0)  # reach caps it


def test_inside_allows_a_margin_around_the_scene_bounds():
    assert av.inside([0, 0, 2], BOUNDS) and av.inside([5 + 0.7 * 10, 0, 2], BOUNDS)
    assert not av.inside([5 + 0.8 * 10, 0, 2], BOUNDS)


def test_look_at_matches_blenders_camera_convention():
    m = np.array(av.look_at([0, 4, 1.5], [0, 0, 1.0]))
    fwd = -m[:3, 2]
    assert fwd == pytest.approx((np.array([0, 0, 1.0]) - np.array([0, 4, 1.5])) / np.linalg.norm([0, 4, 0.5]))
    assert m[:3, 1][2] > 0 and np.linalg.det(m[:3, :3]) == pytest.approx(1.0)  # +Y up, a proper rotation
    assert m[:3, 3].tolist() == [0, 4, 1.5]
    straight = np.array(av.look_at([0, 0, 5], [0, 0, 0]))  # looking down: still a valid rotation
    assert np.linalg.det(straight[:3, :3]) == pytest.approx(1.0)
    with pytest.raises(ValueError):
        av.look_at([1, 1, 1], [1, 1, 1])


def test_an_anchor_pose_round_trips_through_the_viewers_frame():
    """The planner renders the matrix look_at gives; the viewer (lib/splatView.ts) keeps Y-up positions and a glTF
    quaternion. Turning that matrix into the viewer's camera (hero_pose, the site's own converter) and walking its
    forward axis the anchor's distance has to land on the anchor's target."""
    from blenderbench import splat_share
    m = np.array(av.look_at(ANCHOR["position"], ANCHOR["target"]))
    to_y = np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]], float)  # Blender Z-up -> glTF Y-up, (x, y, z) -> (x, z, -y)
    r = to_y @ m[:3, :3]
    x, y, z, w = _quat(r)
    cam = {"type": "PERSP", "position": (to_y @ m[:3, 3]).tolist(), "quaternion": [x, y, z, w], "fov_y_deg": 50.0}
    d = float(np.linalg.norm(np.array(ANCHOR["position"]) - np.array(ANCHOR["target"])))
    tgt_y = to_y @ np.array(ANCHOR["target"])
    pose = splat_share.hero_pose(cam, {"hero_target": ANCHOR["target"]})  # pivots on the view axis at hero_target
    assert pose["position"] == pytest.approx((to_y @ np.array(ANCHOR["position"])).tolist(), abs=1e-6)
    assert pose["target"] == pytest.approx(tgt_y.tolist(), abs=1e-5)
    assert np.linalg.norm(np.array(pose["target"]) - np.array(pose["position"])) == pytest.approx(d, abs=1e-5)


def _quat(r):
    t = r[0, 0] + r[1, 1] + r[2, 2]
    if t > 0:
        s = math.sqrt(t + 1) * 2
        return ((r[2, 1] - r[1, 2]) / s, (r[0, 2] - r[2, 0]) / s, (r[1, 0] - r[0, 1]) / s, s / 4)
    i = int(np.argmax(np.diag(r)))
    j, k = (i + 1) % 3, (i + 2) % 3
    s = math.sqrt(1 + r[i, i] - r[j, j] - r[k, k]) * 2
    q = [0.0, 0.0, 0.0]
    q[i], q[j], q[k] = s / 4, (r[j, i] + r[i, j]) / s, (r[k, i] + r[i, k]) / s
    return (q[0], q[1], q[2], (r[k, j] - r[j, k]) / s)


# --- one writer at a time, and applied anchors ------------------------------------------------------------------

def test_concurrent_marks_and_removals_do_not_lose_each_other(tmp_path):
    import threading
    run = tmp_path / "run"
    errors = []

    def mark(i):
        try:
            sa.add(run, raw(position=[float(i), 4.0, 1.5]))
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=mark, args=(i,)) for i in range(sa.MAX_ANCHORS)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert not errors and len(sa.load(run)) == sa.MAX_ANCHORS and len({a["id"] for a in sa.load(run)}) == sa.MAX_ANCHORS
    ids = [a["id"] for a in sa.load(run)]
    threads = [threading.Thread(target=sa.remove, args=(run, i)) for i in ids[:6]]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert [a["id"] for a in sa.load(run)] == ids[6:]
    assert not list((run / "splat").glob("*.lock")) and not list((run / "splat").glob("*.tmp"))  # nothing left behind


def test_a_stale_lock_file_from_a_crashed_writer_is_taken_over(tmp_path):
    import os
    run = tmp_path / "run"
    (run / "splat").mkdir(parents=True)
    lock = run / "splat" / (sa.ANCHORS_FILE + ".lock")
    lock.write_text("")
    old = os.stat(lock).st_mtime - sa.LOCK_STALE_S - 5
    os.utime(lock, (old, old))
    assert len(sa.add(run, raw())) == 1


def test_applied_anchors_are_kept_but_not_planned_until_re_armed(tmp_path):
    run = tmp_path / "run"
    a, b = (sa.add(run, raw(position=[float(i), 4.0, 1.5]))[-1] for i in range(2))
    assert sa.active(sa.load(run)) == sa.load(run)
    after = sa.mark_applied(run, [a["id"], "nope"])
    assert [x["id"] for x in sa.active(after)] == [b["id"]] and sa.load(run)[0]["applied_at"]  # kept, stamped
    assert sa.sanitize_list([sa.load(run)[0]]) == [{k: v for k, v in sa.load(run)[0].items() if k not in ("created_at", "applied_at")}]
    back = sa.rearm(run, a["id"])
    assert all("applied_at" not in x for x in back) and sa.rearm(run, "nope") is None
    assert len(sa.add(run, raw())) == 3  # applied ones count toward the cap like any other (remove one to make room)


def test_the_plan_uses_only_unapplied_saved_anchors(tmp_path):
    from blenderbench import splat_upgrade as su
    from blenderbench.config import SplatSettings

    class Cfg:
        splat = SplatSettings()

    run = tmp_path / "run"
    a = sa.add(run, raw(id="one"))[-1]
    sa.add(run, raw(id="two"))
    sa.mark_applied(run, [a["id"]])
    got = su.resolve_anchor_params({}, Cfg, sa.load(run))
    assert [i["id"] for i in got["items"]] == ["two"] and got["frac"] == 0.65 and got["per_max"] == 100
    assert su.resolve_anchor_params({}, Cfg, sa.mark_applied(run, ["two"]))["items"] == []


def test_the_estimate_takes_the_anchor_share_off_the_error_views():
    from blenderbench import splat_upgrade as su
    est = su.anchor_estimate(266, {"items": [{"id": "a"}, {"id": "b"}], "frac": 0.65, "per_max": 100})
    assert est["views"] == 173 and sum(est["per_anchor"]) == 173


def test_a_splat_whose_only_held_out_views_are_marked_ones_is_not_gated_on_them(tmp_path, monkeypatch):
    import types
    manifest = tmp_path / "work" / "brush_data"
    manifest.mkdir(parents=True)
    ns = types.SimpleNamespace(work=tmp_path / "work", dataset=tmp_path / "ds", logs=tmp_path / "logs", tools=lambda: None)
    monkeypatch.setattr(splat, "latest_eval_dir", lambda p: tmp_path)

    def scores(rows):
        monkeypatch.setattr(splat, "score_views", lambda *a, **k: {"psnr_masked_mean": 5.0, "views": rows})

    split = {"split_every": 8}
    scores([{"name": "a", "kind": "anchor", "psnr_masked": 5.0}])
    _s, q = splat.SplatJob._score(ns, split, tmp_path)
    assert q["status"] == "unscored" and "marked" in q["reasons"][0]          # weak by definition: no gate on it
    scores([{"name": "a", "kind": "anchor", "psnr_masked": 5.0}, {"name": "b", "kind": "shell", "psnr_masked": 25.0}])
    assert splat.SplatJob._score(ns, split, tmp_path)[1]["status"] == "ok"    # the ordinary held-out views decide
    scores([{"name": "b", "kind": "shell", "psnr_masked": 9.0}])
    assert splat.SplatJob._score(ns, split, tmp_path)[1]["status"] == "low_quality"
