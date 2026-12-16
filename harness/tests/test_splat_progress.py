"""User intent: the live splat progress file must report honest stage/view/train progress from the files the job
leaves behind, and its Brush log parser must not invent numbers.
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

from blenderbench.splat_progress import (PREVIEW_PATH, ProgressTracker, checkpoint_every, parse_brush_log)

FIXTURE = Path(__file__).parent / "fixtures" / "brush_train_sample.txt"


def _writer(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def _touch(path: Path, age_s: float = 30.0) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"png")
    t = time.time() - age_s
    os.utime(path, (t, t))
    return path


def test_parse_brush_log_takes_the_last_progress_line_of_a_recorded_sample():
    # SYNTHETIC fixture: Brush 0.3 prints nothing to a pipe (4 recorded train.log files are 0 bytes), so this
    # is its indicatif-style bar text reconstructed, with carriage-return redraws and an ANSI clear.
    got = parse_brush_log(FIXTURE.read_text(encoding="utf-8"))
    assert got == {"step": 3150, "total": 15000, "loss": 0.0398, "splats": 421777}


def test_parse_brush_log_says_nothing_for_empty_or_unrelated_output():
    assert parse_brush_log("") == {}
    assert parse_brush_log("[2026-11-23T10:00:00] $ brush_app.exe D:/x --total-steps 15000\n") == {}
    assert parse_brush_log("step 9/3 nonsense") == {}  # a step beyond its total is not progress


def test_checkpoint_every_divides_steps_so_the_final_step_is_a_checkpoint():
    assert checkpoint_every(15000) == 3000
    assert checkpoint_every(7000) == 1400
    assert checkpoint_every(20) == 20  # a smoke run: one checkpoint at the end, like before
    for steps in (1000, 1500, 7000, 12345, 15000, 30000):
        n = checkpoint_every(steps)
        assert steps % n == 0


def test_preview_whitelist_is_only_dataset_images_and_eval_folders():
    ok = ["dataset/images/view_0001.png", "train_out/eval_3000/view_0010.png"]
    bad = ["../secret.png", "dataset/../x.png", "dataset/images/../../x.png", "model.ply", "logs/train.log",
           "C:/x/view.png", "/etc/passwd", "dataset/images/a/b.png", "train_out/eval_x/a.png",
           "dataset/images/view.exe", "status.json"]
    assert all(PREVIEW_PATH.match(p) for p in ok)
    assert not any(PREVIEW_PATH.match(p) for p in bad)


def _tracker(tmp_path, clock, planned=("views", "sky", "trained", "lod")):
    return ProgressTracker(tmp_path, "run-a", steps=15000, views_total=222, writer=_writer,
                           planned=list(planned), hero_name=lambda: "view_0000.png", clock=clock)


def test_views_stage_counts_images_estimates_eta_and_previews_the_newest_finished_view(tmp_path):
    now = [1000.0]
    tr = _tracker(tmp_path, lambda: now[0])
    tr.begin("views")
    images = tmp_path / "dataset" / "images"
    for i in range(50):
        _touch(images / f"view_{i:04d}.png", age_s=50 - i + 2)
    (images / "view_0050.png").write_bytes(b"half written")  # too fresh to show
    now[0] = 1100.0
    snap = tr.snapshot()
    assert snap["state"] == "running" and snap["stage"] == "views"
    assert snap["views"]["done"] == 50 and snap["views"]["total"] == 222
    assert snap["views"]["eta_s"] == int((222 - 50) / (50 / 100.0))
    assert snap["preview"] == {"kind": "view", "image": "dataset/images/view_0049.png",
                               "label": "latest view view_0049.png"}
    assert 0 < snap["pct"] < 0.5
    assert [s["state"] for s in snap["stages"]] == ["running", "pending", "pending", "pending"]


def test_resumed_views_do_not_fake_an_eta(tmp_path):
    now = [1000.0]
    images = tmp_path / "dataset" / "images"
    for i in range(100):
        _touch(images / f"view_{i:04d}.png")
    tr = _tracker(tmp_path, lambda: now[0])
    tr.begin("views")
    now[0] = 1060.0
    snap = tr.snapshot()
    assert snap["views"]["done"] == 100 and "eta_s" not in snap["views"]


def test_stages_not_planned_count_as_done_and_overall_progress_is_monotone(tmp_path):
    now = [0.0]
    tr = _tracker(tmp_path, lambda: now[0], planned=("trained", "lod"))
    assert [s["state"] for s in tr.snapshot()["stages"]] == ["done", "done", "pending", "pending"]
    seen = []
    for stage in ("trained", "lod"):
        tr.begin(stage)
        seen.append(tr.snapshot()["pct"])
        tr.finish(stage)
        seen.append(tr.snapshot()["pct"])
    assert seen == sorted(seen) and seen[-1] == 1.0
    assert tr.snapshot()["state"] == "done"


def test_training_step_comes_from_eval_checkpoints_and_never_passes_the_next_one(tmp_path):
    t0 = time.time()
    now = [t0]
    tr = _tracker(tmp_path, lambda: now[0], planned=("trained", "lod"))
    tr.set_ply_counter(lambda p: 123456)
    tr.begin("trained")
    train_out = tmp_path / "train_out"
    snap = tr.snapshot()
    assert snap["train"]["step"] is None  # nothing written yet: honest, not guessed
    assert snap["preview"] == {"kind": "view", "image": "dataset/images/view_0000.png",
                               "label": "hero view (training data)"}
    tr.begun["trained"] = t0 - 300      # trained for 300 s when the first checkpoint landed ...
    ev = train_out / "eval_3000"
    _touch(ev / "view_0010.png", age_s=10)
    os.utime(ev, (t0 - 100, t0 - 100))  # ... 100 s ago: 3000 steps / 200 s = 15 steps/s
    _touch(train_out / "model.ply", age_s=100)
    snap = tr.snapshot()
    train = snap["train"]
    assert train["evals"] == 1 and train["splats"] == 123456 and not train["exact"]
    assert 3000 < train["step"] < 3000 + 3000  # advanced by the rate, bounded by the next checkpoint
    assert train["rate"] == 15.0
    assert snap["eta_s"] is not None and snap["eta_s"] > 0
    assert snap["preview"]["kind"] == "eval"
    assert snap["preview"]["image"] == "train_out/eval_3000/view_0010.png"
    assert snap["preview"]["truth"] == "dataset/images/view_0010.png"  # shown beside its ground truth
    assert PREVIEW_PATH.match(snap["preview"]["image"]) and PREVIEW_PATH.match(snap["preview"]["truth"])


def test_a_brush_log_with_a_step_makes_the_step_exact(tmp_path):
    tr = _tracker(tmp_path, lambda: 50.0, planned=("trained",))
    tr.begin("trained")
    logs = tmp_path / "logs"
    logs.mkdir()
    (logs / "train.log").write_text("Training 4200/15000 steps | loss 0.05 | 99,000 splats", encoding="utf-8")
    train = tr.snapshot()["train"]
    assert (train["step"], train["exact"], train["loss"], train["splats"]) == (4200, True, 0.05, 99000)


def test_lod_and_sky_have_no_preview_and_a_failure_is_recorded(tmp_path):
    tr = _tracker(tmp_path, lambda: 5.0, planned=("lod",))
    tr.begin("lod")
    assert tr.snapshot()["preview"] is None
    tr.fail("lod", "lod: splat-transform exploded")
    snap = tr.snapshot()
    assert snap["state"] == "failed" and snap["stage"] == "lod" and "exploded" in snap["error"]


def test_flush_writes_the_file_and_survives_a_locked_target(tmp_path):
    calls = []

    def flaky(path, data):
        calls.append(path)
        if len(calls) == 1:
            raise PermissionError("held open by a reader")
        _writer(path, data)

    tr = ProgressTracker(tmp_path, "r", steps=1000, views_total=10, writer=flaky, planned=["views"])
    tr.flush()   # skipped, never raises
    tr.flush()
    data = json.loads((tmp_path / "progress.json").read_text(encoding="utf-8"))
    assert data["schema"] == 1 and data["run_id"] == "r" and data["kind"] == "splat"


def test_a_failing_snapshot_never_escapes_flush_and_the_ticker_survives(tmp_path, caplog):
    boom = {"n": 0}

    def hero():
        boom["n"] += 1
        raise RuntimeError("views is null")

    tr = ProgressTracker(tmp_path, "r", steps=1000, views_total=10, writer=_writer, planned=["trained"],
                         hero_name=hero, interval_s=0.01)
    tr.start()
    tr.begin("trained")      # begin/finish/fail run on the job thread: none may raise
    time.sleep(0.15)
    tr.finish("trained")
    tr.fail("lod", "x")
    tr.stop()
    assert boom["n"] >= 2    # the ticker kept going after the first failure
    assert sum("snapshot failed" in r.getMessage() for r in caplog.records) <= 1  # logged once


def test_weird_eval_dir_names_and_null_views_do_not_break_progress(tmp_path):
    (tmp_path / "train_out" / "eval_\xb2").mkdir(parents=True)   # str.isdigit() is true for a superscript two
    (tmp_path / "train_out" / "eval_").mkdir()
    (tmp_path / "train_out" / "eval_12abc").mkdir()
    (tmp_path / "train_out" / "eval_3000").mkdir()
    tr = ProgressTracker(tmp_path, "r", steps=15000, views_total=10, writer=_writer, planned=["trained"])
    tr.begin("trained")
    snap = tr.snapshot()
    assert snap["train"]["evals"] == 1


def test_splat_job_hero_lookup_survives_a_null_views_list(tmp_path):
    import json as _json
    from blenderbench import splat
    (tmp_path / "scene.blend").write_bytes(b"x")
    job = splat.SplatJob(tmp_path, splat.Params(steps=1000, views=10, resolution=256, hero_budget=0.4, force=False),
                         None, lambda m: None)
    job.dataset.mkdir(parents=True)
    (job.dataset / "views.json").write_text(_json.dumps({"views": None}), encoding="utf-8")
    tracker = job.start_progress(["trained"])
    try:
        tracker.begin("trained")
        assert tracker.snapshot()["preview"] is None
    finally:
        tracker.stop()
