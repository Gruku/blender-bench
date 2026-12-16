"""User intent: the runner window and the /dev/splats tracker read a running job's progress and a small
preview from the console - prove the routes only ever serve a bounded JPEG of a whitelisted file and degrade to
404/null instead of failing.
"""
import json
import os
import time

import pytest
from PIL import Image

import console.app as appmod
from console import job_progress
from test_app import FIXTURE_METRICS, client, repo  # noqa: F401  (repo/client are fixtures)

RUN = FIXTURE_METRICS["run_id"]


def _png(path, size=(1024, 768), color=(200, 80, 40, 255), age_s=30.0):
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGBA", size, color).save(path)
    t = time.time() - age_s
    os.utime(path, (t, t))
    return path


def _work(repo, monkeypatch):
    monkeypatch.delenv("BENCH_SPLAT_WORK_DIR", raising=False)
    return repo / "runs" / RUN / "splat" / "work"


def _splat_progress(preview, updated_at=None, **extra):
    from datetime import datetime, timezone
    return {"schema": 1, "kind": "splat", "run_id": RUN, "state": "running", "stage": "views",
            "updated_at": updated_at or datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "pct": 0.2, "eta_s": 300, "stages": [], "views": {"done": 5, "total": 222}, "train": {},
            "preview": preview, **extra}


@pytest.fixture
def running(monkeypatch):
    jobs = {}

    def add(job_type, **kw):
        job = appmod.Job(id=f"jp{len(jobs) + 1}", type=job_type, status="running",
                         started_iso=appmod.datetime.now(appmod.timezone.utc).isoformat(), **kw)
        appmod._CPU_RUNNING[job.id] = (job, None)
        jobs[job.id] = job
        return job

    yield add
    for job_id in jobs:
        appmod._CPU_RUNNING.pop(job_id, None)


def _write_progress(work, data):
    work.mkdir(parents=True, exist_ok=True)
    (work / "progress.json").write_text(json.dumps(data), encoding="utf-8")


def test_splat_progress_is_in_the_job_dict_and_its_own_route(client, repo, running, monkeypatch):
    work = _work(repo, monkeypatch)
    _png(work / "dataset" / "images" / "view_0004.png")
    _write_progress(work, _splat_progress({"kind": "view", "image": "dataset/images/view_0004.png",
                                           "label": "latest view view_0004.png"}))
    job = running("splat", subject={"run_id": RUN}, run_id=RUN)
    listed = client.get("/api/jobs", params={"type": "splat"}).json()
    assert listed[0]["progress"]["views"] == {"done": 5, "total": 222}
    assert listed[0]["progress"]["stale"] is False
    assert listed[0]["progress"]["preview"]["stamp"]
    assert "image" not in listed[0]["progress"]["preview"]  # paths stay on the runner
    routed = client.get(f"/api/jobs/{job.id}/progress").json()
    assert routed["status"] == "running" and routed["progress"]["pct"] == 0.2
    queue = client.get("/api/queue").json()
    assert queue["running_jobs"][0]["progress"]["stage"] == "views"


def test_a_job_that_stopped_updating_is_reported_stale(client, repo, running, monkeypatch):
    work = _work(repo, monkeypatch)
    _write_progress(work, _splat_progress(None, updated_at="2020-01-01T00:00:00+00:00"))
    job = running("splat", subject={"run_id": RUN}, run_id=RUN)
    assert client.get(f"/api/jobs/{job.id}/progress").json()["progress"]["stale"] is True


def test_progress_route_404_for_unknown_and_null_when_nothing_reported(client, repo, running, monkeypatch):
    _work(repo, monkeypatch)
    assert client.get("/api/jobs/nope/progress").status_code == 404
    job = running("splat", subject={"run_id": RUN}, run_id=RUN)  # no progress.json yet
    assert client.get(f"/api/jobs/{job.id}/progress").json()["progress"] is None
    pending = appmod.Job(id="jp-pending", type="splat", status="pending", subject={"run_id": RUN})
    appmod._PENDING.append(pending)
    try:
        assert client.get("/api/jobs/jp-pending/progress").json()["progress"] is None
        assert client.get("/api/jobs/jp-pending/preview").status_code == 404
    finally:
        appmod._PENDING.remove(pending)


def test_splat_preview_is_a_small_jpeg_and_shows_render_beside_ground_truth(client, repo, running, monkeypatch):
    work = _work(repo, monkeypatch)
    _png(work / "train_out" / "eval_3000" / "view_0010.png", size=(1024, 1024))
    _png(work / "dataset" / "images" / "view_0010.png", size=(1024, 1024), color=(10, 10, 10, 0))
    _write_progress(work, _splat_progress({
        "kind": "eval", "image": "train_out/eval_3000/view_0010.png",
        "truth": "dataset/images/view_0010.png", "label": "held-out render at step 3000"}))
    job = running("splat", subject={"run_id": RUN}, run_id=RUN)
    r = client.get(f"/api/jobs/{job.id}/preview")
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
    from io import BytesIO
    im = Image.open(BytesIO(r.content))
    assert im.format == "JPEG" and max(im.size) <= 480
    assert im.size[0] == 2 * im.size[1]  # two square tiles side by side
    assert len(r.content) < 60_000
    assert client.get(f"/api/jobs/{job.id}/preview").content == r.content  # cached
    # The runner window's full-screen view asks for the large one.
    full = client.get(f"/api/jobs/{job.id}/preview", params={"full": 1})
    assert full.status_code == 200 and Image.open(BytesIO(full.content)).size == (2048, 1024)
    assert max(Image.open(BytesIO(client.get(f"/api/jobs/{job.id}/preview").content)).size) <= 480


@pytest.mark.parametrize("image", ["../../metrics.json", "dataset/images/../../../metrics.json",
                                   "metrics.json", "C:/Windows/win.ini", "logs/train.log", "model.ply",
                                   "dataset/images/missing.png"])
def test_preview_refuses_anything_outside_the_whitelist(client, repo, running, monkeypatch, image):
    work = _work(repo, monkeypatch)
    (repo / "runs" / RUN / "metrics.json").write_text("{}", encoding="utf-8")
    (work / "logs").mkdir(parents=True, exist_ok=True)
    (work / "logs" / "train.log").write_text("secret", encoding="utf-8")
    _write_progress(work, _splat_progress({"kind": "view", "image": image}))
    job = running("splat", subject={"run_id": RUN}, run_id=RUN)
    assert client.get(f"/api/jobs/{job.id}/preview").status_code == 404
    assert client.get(f"/api/jobs/{job.id}/progress").json()["progress"]["preview"] is None


def test_preview_404_when_the_file_is_not_an_image_or_over_the_size_cap(client, repo, running, monkeypatch):
    work = _work(repo, monkeypatch)
    bad = work / "dataset" / "images" / "view_0001.png"
    bad.parent.mkdir(parents=True)
    bad.write_bytes(b"not a png at all")
    _write_progress(work, _splat_progress({"kind": "view", "image": "dataset/images/view_0001.png"}))
    job = running("splat", subject={"run_id": RUN}, run_id=RUN)
    assert client.get(f"/api/jobs/{job.id}/preview").status_code == 404  # unreadable: 404, never a 500
    _png(bad)
    assert client.get(f"/api/jobs/{job.id}/preview").status_code == 200
    monkeypatch.setattr(job_progress, "MAX_SOURCE_BYTES", 100)
    assert client.get(f"/api/jobs/{job.id}/preview").status_code == 404


def test_preview_404_without_a_picture_and_for_finished_jobs(client, repo, running, monkeypatch):
    work = _work(repo, monkeypatch)
    _write_progress(work, _splat_progress(None, stage="lod"))
    job = running("splat", subject={"run_id": RUN}, run_id=RUN)
    assert client.get(f"/api/jobs/{job.id}/preview").status_code == 404  # lod shows nothing
    job.status = "ok"
    assert client.get(f"/api/jobs/{job.id}/preview").status_code == 404
    assert client.get("/api/jobs/nope/preview").status_code == 404


def test_eval_preview_is_the_newest_finished_screenshot_or_render(client, repo, running, monkeypatch):
    run_dir = repo / "runs" / RUN
    _png(run_dir / "screenshots" / "old.png", age_s=60)
    _png(run_dir / "screenshots" / "new.png", size=(1600, 900), age_s=20)
    _png(run_dir / "renders" / "fresh.png", age_s=0.0)  # still being written: skipped
    job = running("eval", task="smoke-cube", contestant="sonnet-5/raw", run_id=RUN)
    assert job_progress.eval_preview_file(run_dir).name == "new.png"
    progress = client.get(f"/api/jobs/{job.id}/progress").json()["progress"]
    assert progress["preview"]["kind"] == "screenshot" and progress["preview"]["stamp"]
    assert "llm_calls" in progress and "tool_calls" in progress  # the existing summary is still there
    r = client.get(f"/api/jobs/{job.id}/preview")
    from io import BytesIO
    im = Image.open(BytesIO(r.content))
    assert r.status_code == 200 and max(im.size) <= 480 and im.size[0] > im.size[1]


def test_eval_without_pictures_has_no_preview(client, repo, running):
    job = running("eval", task="smoke-cube", contestant="sonnet-5/raw", run_id=RUN)
    assert client.get(f"/api/jobs/{job.id}/progress").json()["progress"]["preview"] is None
    assert client.get(f"/api/jobs/{job.id}/preview").status_code == 404


def test_preview_refuses_a_link_that_leaves_the_work_dir(client, repo, running, monkeypatch):
    work = _work(repo, monkeypatch)
    outside = _png(repo / "outside" / "secret.png")
    link = work / "dataset" / "images" / "view_0001.png"
    link.parent.mkdir(parents=True)
    try:
        link.symlink_to(outside)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks not permitted here")
    _write_progress(work, _splat_progress({"kind": "view", "image": "dataset/images/view_0001.png"}))
    job = running("splat", subject={"run_id": RUN}, run_id=RUN)
    assert client.get(f"/api/jobs/{job.id}/preview").status_code == 404


def _make_junction(link, target):
    import subprocess
    import sys
    if sys.platform == "win32":
        r = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], capture_output=True)
        if r.returncode != 0:
            pytest.skip("cannot create a junction here")
    else:
        try:
            link.symlink_to(target, target_is_directory=True)
        except OSError:
            pytest.skip("cannot create a symlink here")


def test_eval_preview_never_follows_a_junction_out_of_the_run(repo):
    run_dir = repo / "runs" / RUN
    outside = repo / "elsewhere"
    _png(outside / "secret.png", age_s=1000)
    (run_dir / "renders").mkdir(exist_ok=True)
    _make_junction(run_dir / "renders" / "link", outside)
    _make_junction(run_dir / "screenshots", outside)
    try:
        assert job_progress.eval_preview_file(run_dir) is None
        own = _png(run_dir / "renders" / "real.png", age_s=500)
        assert job_progress.eval_preview_file(run_dir) == own  # the real file beside the link still shows
    finally:
        for link in (run_dir / "renders" / "link", run_dir / "screenshots"):  # links: rmdir, never rmtree
            try:
                link.rmdir()
            except OSError:
                link.unlink(missing_ok=True)


def test_eval_preview_walk_is_bounded(repo, monkeypatch):
    run_dir = repo / "runs" / RUN
    deep = run_dir / "renders" / "a" / "b" / "c" / "d" / "e" / "f"
    _png(deep / "toodeep.png", age_s=100)
    assert job_progress.eval_preview_file(run_dir) is None
    monkeypatch.setattr(job_progress, "MAX_WALK_ENTRIES", 3)
    for i in range(10):
        _png(run_dir / "renders" / f"f{i}.png", age_s=100 + i)
    assert job_progress.eval_preview_file(run_dir) is not None  # stops counting, still answers


def test_preview_refuses_a_png_that_declares_gigapixels_without_decoding_it(client, repo, running, monkeypatch):
    work = _work(repo, monkeypatch)
    big = work / "dataset" / "images" / "view_0001.png"
    big.parent.mkdir(parents=True)
    Image.new("L", (30000, 3000), 0).save(big)  # tiny on disk, 90 M pixels
    assert big.stat().st_size < 1_000_000
    _write_progress(work, _splat_progress({"kind": "view", "image": "dataset/images/view_0001.png"}))
    job = running("splat", subject={"run_id": RUN}, run_id=RUN)
    assert client.get(f"/api/jobs/{job.id}/preview").status_code == 404
    assert job_progress.render_preview([big]) is None



# --- incremental transcript fold (queue polls must not re-parse a 70 MB transcript) ------------------

def _event_line(**event) -> str:
    return json.dumps(event) + "\n"


def test_transcript_fold_reads_only_appended_lines_and_matches_a_full_fold(tmp_path):
    job_progress.reset_transcript_folds()
    path = tmp_path / "transcript.jsonl"
    path.write_text(_event_line(type="system_prompt", ts="2026-11-29T10:00:00+00:00", text="x" * 5000)
                    + _event_line(type="llm_call", ts="2026-11-29T10:00:05+00:00",
                                  response={"tokens_in": 100, "tokens_out": 10, "cost_usd": 0.5}),
                    encoding="utf-8")
    first = job_progress.transcript_fold(path)
    assert first["llm_calls"] == 1 and first["tokens_in"] == 100 and first["phase"] == "modeling"

    with path.open("a", encoding="utf-8") as stream:
        stream.write(_event_line(type="tool_call", ts="2026-11-29T10:00:06+00:00", name="execute_blender_code"))
        stream.write('{"type": "llm_call", "response": {"tokens_in": 7')   # still being written
    second = job_progress.transcript_fold(path)
    assert second["tool_calls"] == 1 and second["current_tool"] == "execute_blender_code"
    assert second["llm_calls"] == 1, "a torn last line waits for its newline"

    with path.open("a", encoding="utf-8") as stream:
        stream.write(', "tokens_out": 3, "cost_usd": 0.25}}\n')
    third = job_progress.transcript_fold(path)
    assert third["llm_calls"] == 2 and third["tokens_in"] == 107 and third["tokens_out"] == 13
    assert third["cost_usd"] == 0.75 and third["last_event_type"] == "llm_call"

    job_progress.reset_transcript_folds()
    assert job_progress.transcript_fold(path) == third, "incremental and from-scratch folds agree"


def test_transcript_fold_starts_over_when_the_file_is_rewritten(tmp_path):
    job_progress.reset_transcript_folds()
    path = tmp_path / "transcript.jsonl"
    path.write_text(_event_line(type="system_prompt", text="first run")
                    + _event_line(type="tool_call", name="a") + _event_line(type="tool_call", name="b"),
                    encoding="utf-8")
    assert job_progress.transcript_fold(path)["tool_calls"] == 2
    # Same length or longer, different head: not an append.
    path.write_text(_event_line(type="system_prompt", text="other run")
                    + _event_line(type="status", status="ok") + _event_line(type="tool_call", name="c")
                    + _event_line(type="tool_call", name="d") + _event_line(type="tool_call", name="e"),
                    encoding="utf-8")
    assert job_progress.transcript_fold(path)["tool_calls"] == 3
    path.write_text(_event_line(type="system_prompt", text="tiny"), encoding="utf-8")   # shrank
    folded = job_progress.transcript_fold(path)
    assert folded["tool_calls"] == 0 and folded["phase"] == "starting"


def test_transcript_fold_of_a_missing_file_is_empty(tmp_path):
    job_progress.reset_transcript_folds()
    assert job_progress.transcript_fold(tmp_path / "nope.jsonl") == job_progress.new_transcript_fold()
    assert job_progress.transcript_fold(None) == job_progress.new_transcript_fold()


def test_splat_bench_progress_names_the_stage_and_counts_views(client, repo, running, monkeypatch):
    monkeypatch.delenv("BENCH_SPLAT_WORK_DIR", raising=False)
    from blenderbench import splat_bench as sb
    run_dir = repo / "runs" / RUN
    variant = "cov-v400"
    out = run_dir / sb.BENCH_DIR / variant
    out.mkdir(parents=True)
    (out / "status.json").write_text(json.dumps({"schema": 1, "stage": "views", "current": "views",
                                                  "updated_at": "2026-11-29T10:00:00+00:00"}), encoding="utf-8")
    images = sb.bench_work(run_dir) / variant / "dataset" / "images"
    for i in range(4):
        _png(images / f"view_{i:04d}.png", size=(8, 8))
    running("splat-bench", subject={"run_id": RUN}, run_id=RUN, params={"variant": variant, "views": 10, "steps": 1000})
    progress = client.get("/api/queue").json()["running_jobs"][0]["progress"]
    assert progress["kind"] == "splat-bench" and progress["stage"] == "views"
    assert progress["views"] == {"done": 4, "total": 10}
    assert [s["state"] for s in progress["stages"]][:3] == ["done", "running", "pending"]
    assert 0.1 < progress["pct"] < 0.5


def test_splat_bench_progress_is_none_before_a_status_exists(repo, monkeypatch):
    assert job_progress.splat_bench_progress(repo / "runs" / RUN, {"variant": "nothing-yet"}) is None
    assert job_progress.splat_bench_progress(repo / "runs" / RUN, {"variant": "../escape"}) is None


def test_splat_4d_probe_progress_names_the_stage_and_counts_images_and_steps(client, repo, running, monkeypatch):
    monkeypatch.delenv("BENCH_SPLAT_WORK_DIR", raising=False)
    from blenderbench import splat4d_probe as probe
    run_dir = repo / "runs" / RUN
    out = run_dir / probe.PROBE_REL
    out.mkdir(parents=True)
    work = _work(repo, monkeypatch) / "splat4d-probe"
    (out / "status.json").write_text(json.dumps({"schema": 1, "stage": "render", "current": "render",
                                                  "updated_at": "2026-11-30T10:00:00+00:00"}), encoding="utf-8")
    for i in range(6):
        _png(work / "video" / "images" / "000001" / f"c{i:02d}.png", size=(8, 8))
    _png(work / "video" / "images" / "000001" / "c09.tmp.png", size=(8, 8))  # a render in flight is not counted
    params = {"frames": "mid:12", "cams": 16, "heldout": 1, "iterations": 2000}
    running("splat-4d-probe", subject={"run_id": RUN}, run_id=RUN, params=params)
    progress = client.get("/api/queue").json()["running_jobs"][0]["progress"]
    assert progress["kind"] == "splat-4d-probe" and progress["stage"] == "render"
    assert progress["images"] == {"done": 6, "total": 216}
    assert [s["state"] for s in progress["stages"]][:4] == ["done", "done", "running", "pending"]  # install, env, render
    # training: the iteration comes from the trainer's own log
    (out / "status.json").write_text(json.dumps({"schema": 1, "stage": "train", "current": "train",
                                                  "updated_at": "2026-11-30T10:30:00+00:00"}), encoding="utf-8")
    (work / "train_run").mkdir(parents=True)
    (work / "train_run" / "train_log.jsonl").write_text('{"iteration": 500}\n{"iteration": 1000, "N": 5}\n', encoding="utf-8")
    p2 = job_progress.splat_4d_probe_progress(run_dir, params)
    assert p2["train"] == {"step": 1000, "total": 2000} and p2["images"] is None
    assert p2["pct"] > progress["pct"]
    (out / "status.json").write_text(json.dumps({"schema": 1, "stage": "failed", "failed_stage": "env",
                                                  "updated_at": "2026-11-30T10:31:00+00:00"}), encoding="utf-8")
    p3 = job_progress.splat_4d_probe_progress(run_dir, params)
    assert p3["stage"] == "failed" and [s["state"] for s in p3["stages"]][:3] == ["done", "failed", "pending"]


def test_splat_4d_progress_counts_frames_from_the_render_log_and_gives_an_eta(client, repo, running, monkeypatch):
    from datetime import datetime, timedelta, timezone
    from blenderbench import splat4d as s4
    run_dir = repo / "runs" / RUN
    out = run_dir / s4.FULL_REL
    (out / "logs").mkdir(parents=True)
    work = _work(repo, monkeypatch) / "splat4d"
    started = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat(timespec="seconds")
    (out / "status.json").write_text(json.dumps({"schema": 1, "stage": "render", "current": "render",
                                                  "stage_started_at": started, "updated_at": started}), encoding="utf-8")
    (out / "logs" / "render.log").write_text("[video] frame 1 (1/72) 36 shots\n[video] frame 10 (10/72) 36 shots\n",
                                             encoding="utf-8")
    for i in range(5):
        _png(work / "video" / "images" / "000010" / f"c{i:02d}.png", size=(8, 8))
    params = {"cams": 32, "heldout": 2, "iterations": 30000}
    running("splat-4d", subject={"run_id": RUN}, run_id=RUN, params=params)
    progress = client.get("/api/queue").json()["running_jobs"][0]["progress"]
    assert progress["kind"] == "splat-4d" and progress["stage"] == "render"
    assert progress["images"] == {"done": 10 * 36, "total": 72 * 36}   # from the log, not the 5 PNGs on disk
    # 10 frames in 10 min -> 62 min left on the render, plus the budget of train, background and the rest
    budget = s4.default_budget(s4.Splat4dParams.from_params(params))
    want = 62 * 60 + 3600 * (budget["train_h"] + budget["background_h"] + budget["eval_video_export_h"])
    assert abs(progress["eta_s"] - want) < 120
    # training: the step from the trainer's log, the ETA from the train clock, never past the cap
    (out / "status.json").write_text(json.dumps({"schema": 1, "stage": "train", "current": "train",
                                                  "stage_started_at": started, "updated_at": started}), encoding="utf-8")
    (work / "train_run").mkdir(parents=True)
    (work / "train_run" / "train_log.jsonl").write_text('{"iteration": 3000}\n', encoding="utf-8")
    (work / "train_clock.json").write_text(json.dumps({"spent_s": 900}), encoding="utf-8")
    p2 = job_progress.splat_4d_probe_progress(run_dir, params, "splat-4d")
    assert p2["train"]["step"] == 3000 and p2["train"]["spent_s"] == 900 and p2["train"]["cap_s"] == 2.5 * 3600
    cap_left = 2.5 * 3600 - 900
    assert abs(p2["eta_s"] - (cap_left + 3600 * (budget["background_h"] + budget["eval_video_export_h"]))) < 5
    assert p2["pct"] > progress["pct"]


def test_splat_4d_render_progress_counts_frame_folders_while_the_log_is_still_buffered(client, repo, running, monkeypatch):
    # Blender block-buffers render_video.py's "[video] frame i/n" prints into the log until it exits (j717 on Renderbox
    # showed none 17 min in), so a running render is counted from its per-frame folders.
    from datetime import datetime, timedelta, timezone
    from blenderbench import splat4d as s4
    run_dir = repo / "runs" / RUN
    out = run_dir / s4.FULL_REL
    (out / "logs").mkdir(parents=True)
    (out / "logs" / "render.log").write_text("17:10.078  render | Saved: 'x/000011/c12.tmp.png'\n", encoding="utf-8")
    (run_dir / "renders").mkdir(exist_ok=True)
    (run_dir / "renders" / "capture_result.json").write_text(json.dumps({"anim_frames_expected": 72}), encoding="utf-8")
    work = _work(repo, monkeypatch) / "splat4d"
    for f in range(1, 11):
        (work / "video" / "images" / f"{f:06d}").mkdir(parents=True)
    newest = work / "video" / "images" / "000011"
    for i in range(18):
        _png(newest / f"c{i:02d}.png", size=(4, 4))
    _png(newest / "c18.tmp.png", size=(4, 4))   # in flight, not counted
    started = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat(timespec="seconds")
    (out / "status.json").write_text(json.dumps({"schema": 1, "stage": "render", "current": "render",
                                                  "stage_started_at": started, "updated_at": started}), encoding="utf-8")
    running("splat-4d", subject={"run_id": RUN}, run_id=RUN, params={"cams": 32, "heldout": 2, "frames": ""})
    progress = client.get("/api/queue").json()["running_jobs"][0]["progress"]
    assert progress["images"] == {"done": 378, "total": 72 * 36}   # 10 full frames + half of the 11th
    assert progress["pct"] > 0.03 and progress["eta_s"] > 10 * 60 / 10.5 * 61   # the render's own rate, plus later stages
    # an explicit frames spec sets the total without the capture
    p2 = job_progress.splat_4d_probe_progress(run_dir, {"cams": 32, "heldout": 2, "frames": "1-20"}, "splat-4d")
    assert p2["images"]["total"] == 20 * 36


def test_the_probe_is_installing_only_while_its_status_says_so(repo):
    from blenderbench import splat4d_probe as probe
    run_dir = repo / "runs" / RUN
    assert job_progress.splat_4d_probe_installing(run_dir) is False and job_progress.splat_4d_probe_installing(None) is False
    out = run_dir / probe.PROBE_REL
    out.mkdir(parents=True)
    for doc, want in (({"stage": "install", "current": "install"}, True), ({"stage": "train", "current": "train"}, False),
                      ({"stage": "failed", "current": "install", "failed_stage": "install"}, False),
                      ({"stage": "done", "current": "install"}, False)):
        (out / "status.json").write_text(json.dumps(doc), encoding="utf-8")
        assert job_progress.splat_4d_probe_installing(run_dir) is want, doc


def test_splat_4d_probe_progress_is_none_before_a_status_exists(repo):
    assert job_progress.splat_4d_probe_progress(repo / "runs" / RUN, {}) is None
    assert job_progress.splat_4d_probe_progress(None, {}) is None
