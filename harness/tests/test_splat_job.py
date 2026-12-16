"""User intent: pin the runner's splat job (scene-loading-007) without a GPU: real subprocesses of fake
Blender / Brush / splat-transform binaries prove stage skipping, resume after a kill, force, failure
reporting in status.json, the quality flag, param validation and the runner-only sync rule.
"""
import dataclasses
import json
import os
import sys
import textwrap
import types
from pathlib import Path

import pytest

from blenderbench import jobs, splat
from blenderbench.config import SplatSettings

from .splat_fakes import FAKE_BLENDER, FAKE_BRUSH, FAKE_ST, make_env  # noqa: F401 - shared fakes


@pytest.fixture
def env(tmp_path, monkeypatch):
    return make_env(tmp_path, monkeypatch)


def _status(run):
    return json.loads((run / "splat" / "status.json").read_text(encoding="utf-8"))


def _steps(log):
    return [c.get("script") or c["tool"] for c in log]


def test_retained_collapsed_plan_stops_before_brush(env):
    params, _ = splat.resolve_job_params({}, env.config)
    job = splat.SplatJob(env.run, params, env.config, print)
    job.dataset.mkdir(parents=True)
    plan = {"planner": "coverage", "shortfall": {"asked": 444, "selected": 57}}
    (job.dataset / "views.json").write_text(json.dumps({"plan": plan}))
    with pytest.raises(splat.StageError, match="57/444"):
        job.stage_trained()
    assert env.log() == []


def test_coverage_guard_counts_base_and_distinguishes_low_overlap():
    check = splat._spike_module("plan_quality").check_coverage
    plan = {"planner": "coverage", "shortfall": {"asked": 444, "selected": 386},
            "coverage": {"all": {"n": 4780, "seen_ge_k": 0.655, "median_obs": 165}}}
    check(plan)
    plan["shortfall"]["selected"] = 20
    plan["extended"] = {"base_views": 424}
    check(plan)
    plan["coverage"]["all"].update(seen_ge_k=0.0003, median_obs=1)
    with pytest.raises(ValueError, match="Collapsed"):
        check(plan)
    check({"planner": "coverage", "shortfall": {"asked": 10, "selected": 2}})
    check({})


def test_full_run_writes_the_contract_tree(env):
    result = env.go()
    out = env.run / "splat"
    assert result["status"] == "done" and result["ran"] == ["views", "sky", "trained", "lod"]
    st = _status(env.run)
    assert st["schema"] == 1 and st["stage"] == "done" and st["trainer"] == "brush@0.3"
    assert st["steps"] == 1000 and st["n_views"] == 20 and st["hero_budget"] == 0.4
    assert "published_at" not in st and "error" not in st and st["quality"] == "ok"
    views = json.loads((out / "views.json").read_text())
    assert views["views"][0]["kind"] == "hero" and "view_0000.png" not in views["heldout"]
    assert views["splat_job"]["n_train"] == 20 and views["splat_job"]["n_heldout"] == 2
    assert views["viewer"]["entry"] == "lod/lod-meta.json" and views["viewer"]["sog_version"] == 3
    assert views["viewer"]["num_splats"] == 1234
    assert views["viewer"]["lod_up"] == "y" and "up" not in views["viewer"]  # points stay Blender Z-up
    train = json.loads((out / "train.json").read_text())
    assert train["splats"] == 1234 and train["steps"] == 1000 and train["n_train"] == 20
    assert train["heldout"]["psnr_masked_mean"] == 30 and train["quality"]["status"] == "ok"
    assert (out / "sky_equirect.png").read_bytes() == b"sky"
    assert (out / "lod" / "lod-meta.json").is_file() and (out / "lod" / "0_0" / "meta.json").is_file()
    assert (out / "model.ply").is_file()  # runner-only, kept for re-conversion
    work = out / "work"
    assert not (work / "dataset").exists() and not (work / "brush_data").exists()  # scratch cleaned
    assert not (out / "lod.partial").exists() and not (work / "lod_tmp").exists()

    log = env.log()
    assert _steps(log) == ["render_views.py", "sky_equirect.py", "brush", "score_heldout.py",
                           "splat-transform", "splat-transform", "splat-transform", "splat-transform"]
    render = log[0]["args"]
    assert render[render.index("--views") + 1] == "22"  # 20 trained + 2 held out
    assert render[render.index("--planner") + 1] == "coverage,hero=0.4,ring=0.3"  # [splat] ring_share
    assert "--transparent" in render and "--resume" in render
    brush = log[2]["args"]
    assert brush[brush.index("--max-splats") + 1] == str(splat.MAX_SPLATS)
    assert brush[brush.index("--match-alpha-weight") + 1] == "0.1"
    assert brush[brush.index("--max-resolution") + 1] == "1024"
    assert "--eval-split-every" in brush and "--with-viewer" not in brush
    final = log[-1]["args"]
    assert final[-1].endswith(os.path.join("lod_tmp", "lod", "lod-meta.json"))
    assert final[final.index("--lod-chunk-count") + 1] == "128" and final[final.index("-r") + 1] == "90,0,0"
    assert [log[4]["args"][i] for i in (-3, -2)] == ["--decimate-adaptive", "25%"]


def test_second_run_is_a_no_op_and_touches_nothing(env):
    env.go()
    before = (env.run / "splat" / "status.json").stat().st_mtime_ns
    env.reset()
    result = env.go()
    assert result["status"] == "up-to-date" and env.log() == []
    assert (env.run / "splat" / "status.json").stat().st_mtime_ns == before


def test_changed_params_rerun_only_what_they_change(env):
    env.go()
    env.reset()
    env.go(steps=2000)  # training changes; the scratch views were cleaned, so they are re-rendered
    assert _steps(env.log())[:3] == ["render_views.py", "brush", "score_heldout.py"]
    assert "sky_equirect.py" not in _steps(env.log())  # the sky does not depend on the steps
    assert json.loads((env.run / "splat" / "train.json").read_text())["steps"] == 2000


def test_force_reruns_every_stage(env):
    env.go()
    env.reset()
    result = env.go(force=True)
    assert result["ran"] == ["views", "sky", "trained", "lod"]
    assert _steps(env.log())[:2] == ["render_views.py", "sky_equirect.py"]


def test_failure_marks_the_stage_failed_and_keeps_earlier_stages(env, monkeypatch):
    monkeypatch.setenv("FAKE_FAIL", "brush")
    with pytest.raises(splat.StageError, match="boom from fake brush"):
        env.go()
    st = _status(env.run)
    assert st["stage"] == "failed" and st["failed_stage"] == "trained" and "boom" in st["error"]
    assert (env.run / "splat" / "views.json").is_file() and (env.run / "splat" / "sky_equirect.png").is_file()
    assert not (env.run / "splat" / "train.json").exists()
    work = env.run / "splat" / "work"
    assert not (work / "dataset").exists() and not (work / "brush_data").exists()  # scratch never left behind
    assert (work / "logs" / "train.log").is_file()  # the logs say why
    assert str(env.run) not in st["error"] and ":\\" not in st["error"]  # no absolute runner paths
    assert "<work>" in st["error"] and "train.log" in st["error"]
    # retry: finished stages are skipped (the views re-render: their scratch was dropped)
    monkeypatch.delenv("FAKE_FAIL")
    env.reset()
    result = env.go()
    assert result["ran"] == ["views", "trained", "lod"] and _status(env.run)["stage"] == "done"
    assert "error" not in _status(env.run)


def test_blender_stage_failure_is_reported(env, monkeypatch):
    monkeypatch.setenv("FAKE_FAIL", "render_views.py")
    with pytest.raises(splat.StageError) as info:
        env.go()
    assert info.value.stage == "views" and "boom from fake render_views.py" in str(info.value)
    st = _status(env.run)
    assert st["stage"] == "failed" and st["failed_stage"] == "views"


def test_a_script_exception_blender_swallows_is_named_in_the_error(env, monkeypatch):
    monkeypatch.setenv("FAKE_SCRIPT_ERROR", "render_views.py")
    with pytest.raises(splat.StageError) as info:
        env.go()
    assert info.value.stage == "views" and "wrote no views.json (MemoryError: fake render_views.py)" in str(info.value)


def test_empty_model_is_a_failure(env, monkeypatch):
    monkeypatch.setenv("FAKE_BRUSH_EMPTY", "1")
    with pytest.raises(splat.StageError, match="no usable model"):
        env.go()
    assert _status(env.run)["failed_stage"] == "trained"


def test_resume_after_a_kill_mid_training(env, monkeypatch):
    real = splat.SplatJob.stage_trained

    def killed(self):
        (self.work / "train_out").mkdir(parents=True, exist_ok=True)
        (self.work / "train_out" / "model.ply").write_bytes(b"torn")  # partial output of the dead process
        raise KeyboardInterrupt  # the process dies: nothing gets to write status

    monkeypatch.setattr(splat.SplatJob, "stage_trained", killed)
    with pytest.raises(KeyboardInterrupt):
        env.go()
    st = _status(env.run)
    assert st["current"] == "trained" and st["stage"] == "views"
    monkeypatch.setattr(splat.SplatJob, "stage_trained", real)
    env.reset()
    result = env.go()
    assert result["ran"] == ["trained", "lod"]  # views and sky were finished: not redone
    assert _steps(env.log())[0] == "brush"
    assert splat.ply_vertex_count(env.run / "splat" / "model.ply") == 1234


def test_stale_outputs_without_a_record_are_redone(env):
    out = env.run / "splat"
    (out / "lod").mkdir(parents=True)
    (out / "lod" / "lod-meta.json").write_text("{}")  # left by something else: no signature
    (out / "lod" / "stale.webp").write_bytes(b"x")
    env.go()
    assert not (out / "lod" / "stale.webp").exists() and (out / "lod" / "0_0").is_dir()


def test_hero_mean_flags_soft_neighbours_despite_good_overall_score(env, monkeypatch, tmp_path):
    params, _ = splat.resolve_job_params({}, env.config)
    job = splat.SplatJob(env.run, params, env.config, print, tools_resolver=lambda _: None)
    monkeypatch.setattr(splat, "latest_eval_dir", lambda _: tmp_path)
    rows = [{"kind": "hero_nb", "name": "a", "psnr_masked": 16},
            {"kind": "hero_nb", "name": "b", "psnr_masked": 18},
            {"kind": "detail", "name": "c", "psnr_masked": 29}]
    monkeypatch.setattr(splat, "score_views", lambda *args: {"psnr_masked_mean": 21, "views": rows})
    _, qa = job._score({"split_every": 10}, tmp_path)
    assert qa["status"] == "low_quality" and qa["hero_nb_mean_db"] == 17
    assert len(qa["reasons"]) == 1 and "hero-neighbourhood mean" in qa["reasons"][0]


def test_quality_check_flags_only_clear_failures(env, monkeypatch):
    monkeypatch.setenv("FAKE_PSNR", "11")
    result = env.go()
    assert result["status"] == "done" and result["quality"] == "low_quality"  # flagged, not failed
    q = json.loads((env.run / "splat" / "train.json").read_text())["quality"]
    assert q["status"] == "low_quality" and any("held-out mean" in r for r in q["reasons"])
    assert any("hero-neighbourhood" in r for r in q["reasons"])
    assert _status(env.run)["quality"] == "low_quality"


def test_external_work_dir_keeps_scratch_and_model_off_runs(env, monkeypatch, tmp_path):
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(tmp_path / "data-disk"))
    env.go()
    assert (tmp_path / "data-disk" / env.run.name / "model.ply").is_file()
    assert not (env.run / "splat" / "model.ply").exists() and not (env.run / "splat" / "work").exists()
    assert _status(env.run)["stage"] == "done"


def test_run_without_scene_is_refused_without_writing(env):
    (env.run / "scene.blend").unlink()
    with pytest.raises(RuntimeError, match="no scene.blend"):
        env.go()
    assert not (env.run / "splat").exists()


def test_params_are_validated():
    spec = jobs.JOBS["splat"]
    assert spec.job_class == "maintenance" and spec.lane == "blender"
    assert set(spec.requires) == {"blender", "brush", "node", "splat-transform"}
    # Unset params are None: the defaults live in config.toml [splat] (SplatSettings), not in the spec.
    assert jobs.normalize_params(spec, {}) == {
        "steps": None, "views": None, "resolution": None, "hero_budget": None, "force": False,
        "planner": None, "samples": None, "growth_grad_threshold": None, "growth_select_fraction": None,
        "growth_stop_iter": None}
    for bad, msg in (({"resolution": 8192}, "between"), ({"planner": "magic"}, "must be one of"), ({"hero_budget": 1.0}, "between"),
                     ({"steps": "many"}, "must be int"), ({"force": 1}, "must be bool"),
                     ({"sky": True}, "unknown params")):
        with pytest.raises(ValueError, match=msg):
            jobs.normalize_params(spec, bad)


def test_missing_tools_are_named(monkeypatch, tmp_path):
    monkeypatch.setattr(splat, "BRUSH_EXE", tmp_path / "nope" / "brush_app.exe")
    monkeypatch.setattr(splat, "SPLAT_TRANSFORM_CLI", tmp_path / "nope" / "cli.mjs")
    cfg = types.SimpleNamespace(blender_exe=tmp_path / "blender.exe")
    with pytest.raises(RuntimeError) as info:
        splat.resolve_tools(cfg)
    assert "brush" in str(info.value) and "splat-transform" in str(info.value)
    assert "blender" in str(info.value) and "setup-and-start-runner.ps1" in str(info.value)


def test_contract_sync_rule_keeps_job_scratch_on_the_runner(env):
    from blenderbench.splat_contract import is_syncable
    env.go()
    out = env.run / "splat"
    (out / "work" / "logs").mkdir(parents=True, exist_ok=True)
    files = [p.relative_to(env.run).as_posix() for p in out.rglob("*") if p.is_file()]
    synced = {f for f in files if is_syncable(f)}
    assert {"splat/status.json", "splat/views.json", "splat/train.json", "splat/sky_equirect.png",
            "splat/lod/lod-meta.json", "splat/lod/0_0/meta.json"} <= synced
    assert not any(f.startswith("splat/work/") or f == "splat/model.ply" for f in synced)
    assert not hasattr(splat, "is_runner_only")  # one contract module


def test_total_views_adds_the_held_out_views():
    assert splat.total_views(200) == 222 and splat.total_views(20) == 22
    n = splat.total_views(200)
    assert n - (n - 1) // splat.HELDOUT_EVERY == 200


def test_split_dataset_trains_the_hero_and_holds_out_exactly_the_listed_views(tmp_path):
    data = tmp_path / "data"
    (data / "images").mkdir(parents=True)
    (data / "sparse" / "0").mkdir(parents=True)
    names = ["view_%04d.png" % i for i in range(22)]
    for n in names:
        (data / "images" / n).write_bytes(b"x")
    (data / "sparse" / "0" / "cameras.txt").write_text(
        "".join("%d PINHOLE 8 8 1 1 4 4\n" % (i + 1) for i in range(22)))
    (data / "sparse" / "0" / "images.txt").write_text(
        "".join("%d 1 0 0 0 0 0 0 %d %s\n\n" % (i + 1, i + 1, n) for i, n in enumerate(names)))
    (data / "sparse" / "0" / "points3D.txt").write_text("1 0 0 0 1 1 1 0\n")
    held = ["view_0010.png", "view_0020.png"]
    (data / "views.json").write_text(json.dumps({
        "views": [{"name": n, "kind": "hero" if i == 0 else "orbit"} for i, n in enumerate(names)],
        "heldout": held}))
    res = splat._eval_dataset_module().split_dataset(str(data), str(tmp_path / "out"))
    k = res["split_every"]
    evals = [m for m in res["images"] if m["eval"]]
    assert sorted(os.path.basename(m["source"]) for m in evals) == held
    assert res["n_train"] == 20 and all(i % k == 0 for i, m in enumerate(res["images"]) if m["eval"])
    order = sorted(os.listdir(tmp_path / "out" / "images"))  # Brush's order
    assert [i for i, n in enumerate(order) if "__heldout__" in n] == [i for i in range(len(order)) if i % k == 0]
    assert any(n.endswith("__train__view_0000.png") for n in order)


def test_cli_runs_the_same_registry_job(env, monkeypatch, capsys):
    from blenderbench import cli
    monkeypatch.setattr(cli, "load_config", lambda p: env.config)
    assert cli.main(["splat", "--run", env.run.name, "--views", "20", "--steps", "1000"]) == 0
    out = capsys.readouterr().out
    assert json.loads(out[out.index("\n{") + 1:])["status"] == "done"
    assert _status(env.run)["stage"] == "done"
    monkeypatch.setenv("FAKE_FAIL", "splat-transform")
    assert cli.main(["splat", "--run", env.run.name, "--views", "20", "--steps", "1000", "--force"]) == 1
    assert _status(env.run)["failed_stage"] == "lod"


def test_refuses_without_work_dir_unless_the_runs_drive_has_room(env, monkeypatch, tmp_path):
    monkeypatch.setattr(splat, "MIN_FREE_GB_RUNS_DRIVE", 1e9)
    with pytest.raises(RuntimeError, match="SplatWorkDir"):
        env.go()
    assert env.log() == []  # refused before any tool ran
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(tmp_path / "data-disk"))
    assert env.go()["status"] == "done"


def test_force_is_one_shot_per_job_id(env, monkeypatch):
    env.go()
    monkeypatch.setenv(splat.JOB_ID_ENV, "j7")
    real = splat.SplatJob.stage_trained
    monkeypatch.setattr(splat.SplatJob, "stage_trained", lambda self: (_ for _ in ()).throw(KeyboardInterrupt))
    env.reset()
    with pytest.raises(KeyboardInterrupt):  # forced job j7 preempted mid-training
        env.go(force=True)
    assert _steps(env.log())[:2] == ["render_views.py", "sky_equirect.py"]
    assert _status(env.run)["force_token"] == "j7"
    monkeypatch.setattr(splat.SplatJob, "stage_trained", real)
    env.reset()
    assert env.go(force=True)["ran"] == ["trained", "lod"]  # the requeued j7 resumes, no re-render
    monkeypatch.setenv(splat.JOB_ID_ENV, "j8")  # a new forced job redoes everything once
    env.reset()
    assert env.go(force=True)["ran"] == ["views", "sky", "trained", "lod"]


def test_blank_hero_runs_are_skipped_not_failed(env):
    (env.run / "renders").mkdir()
    (env.run / "renders" / "capture_result.json").write_text(json.dumps(
        {"hero_stats": {"mean": 0.0, "stddev": 0.0, "min": 0.0, "max": 0.0}}))
    result = env.go()
    assert result["status"] == "blank" and env.log() == []
    st = _status(env.run)
    assert st["stage"] == "blank" and "error" not in st
    assert "blank" in splat.STATUS_STAGES and "pending" in splat.STATUS_STAGES


def test_sky_layout_is_in_the_sky_signature_and_the_rotation_centres_plus_x():
    import ast
    import math
    src = (splat.SPIKE_DIR / "sky_equirect.py").read_text(encoding="utf-8")
    const = next(n for n in ast.parse(src).body if isinstance(n, ast.Assign)
                 and getattr(n.targets[0], "id", "") == "SKY_CAMERA_EULER_DEG")
    ax, ay, az = (math.radians(v) for v in ast.literal_eval(const.value))

    def rot(v):  # Blender XYZ Euler: R = Rz @ Ry @ Rx
        x, y, z = v
        y, z = y * math.cos(ax) - z * math.sin(ax), y * math.sin(ax) + z * math.cos(ax)
        x, z = x * math.cos(ay) + z * math.sin(ay), -x * math.sin(ay) + z * math.cos(ay)
        x, y = x * math.cos(az) - y * math.sin(az), x * math.sin(az) + y * math.cos(az)
        return [round(c, 9) + 0.0 for c in (x, y, z)]

    assert rot((0, 0, -1)) == [1, 0, 0]  # image centre (camera -Z) looks along +X: env-texture layout
    assert rot((0, 1, 0)) == [0, 0, 1]  # image up is +Z
    assert splat.SKY_LAYOUT == "env-texture-centre+X"


def test_status_errors_never_carry_absolute_paths(tmp_path):
    work = tmp_path / "w"
    msg = f"trained: exit 2: Error at C:\\Users\\x\\secret\\brush.exe; log: {work}\\logs\\train.log"
    out = splat.scrub_paths(msg, {"work": work})
    assert out.endswith("log: <work>\\logs\\train.log") and "brush.exe" in out and "Users" not in out


def test_job_worker_exposes_the_job_id(monkeypatch, tmp_path):
    from blenderbench import job_worker
    seen = {}
    monkeypatch.setitem(jobs.JOBS, "strip-transcript", jobs.JobSpec(
        **{**jobs.JOBS["strip-transcript"].__dict__,
           "run": lambda d, p, prog: seen.update(job=os.environ.get("BENCH_JOB_ID")) or {}}))
    monkeypatch.setenv("BENCH_JOB_ID", "")  # recorded, so teardown restores it after job_worker sets it
    assert job_worker.main(["strip-transcript", str(tmp_path), "--result", str(tmp_path / "r.json"),
                            "--job-id", "j42"]) == 0
    assert seen["job"] == "j42"



# --- cross-drive hand-offs (first Renderbox run: work dir on D:, runs on C:, WinError 17) -------------

def _cross_drive(monkeypatch, tmp_path, drive_of):
    """os.replace/os.rename fail like Windows across drives when drive_of(src) != drive_of(dst)."""
    import errno
    real_replace, real_rename = os.replace, os.rename
    refused = []

    def guard(real):
        def fake(src, dst, *a, **k):
            if drive_of(Path(src)) != drive_of(Path(dst)):
                refused.append(Path(dst).name)
                if os.name == "nt":
                    raise OSError(None, "cannot move the file to a different disk drive", str(src), 17)
                raise OSError(errno.EXDEV, "Invalid cross-device link")
            return real(src, dst, *a, **k)
        return fake

    monkeypatch.setattr(os, "replace", guard(real_replace))
    monkeypatch.setattr(os, "rename", guard(real_rename))
    return refused


def test_move_atomic_copies_across_drives_with_no_partial_left(monkeypatch, tmp_path):
    (tmp_path / "D").mkdir()
    (tmp_path / "C").mkdir()
    _cross_drive(monkeypatch, tmp_path, lambda p: p.resolve().relative_to(tmp_path).parts[0])
    src = tmp_path / "D" / "sky.partial.png"
    src.write_bytes(b"sky" * 1000)
    dst = tmp_path / "C" / "run" / "splat" / "sky_equirect.png"
    splat.move_atomic(src, dst)
    assert dst.read_bytes() == b"sky" * 1000 and not src.exists()
    tree = tmp_path / "D" / "lod_tmp" / "lod"
    (tree / "0_0").mkdir(parents=True)
    (tree / "lod-meta.json").write_text("{}")
    (tree / "0_0" / "meta.json").write_text("{}")
    old = tmp_path / "C" / "run" / "splat" / "lod"
    (old / "stale").mkdir(parents=True)
    splat.move_atomic(tree, old)
    assert sorted(p.relative_to(old).as_posix() for p in old.rglob("*")) == ["0_0", "0_0/meta.json", "lod-meta.json"]
    assert not tree.exists()
    assert not [p for p in (tmp_path / "C").rglob("*.partial")]


def test_move_atomic_failed_copy_leaves_nothing_half_written(monkeypatch, tmp_path):
    (tmp_path / "D").mkdir()
    (tmp_path / "C").mkdir()
    _cross_drive(monkeypatch, tmp_path, lambda p: p.resolve().relative_to(tmp_path).parts[0])
    src = tmp_path / "D" / "model.ply"
    src.write_bytes(b"ply")

    def broken(*a, **k):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(splat.shutil, "copyfileobj", broken)
    with pytest.raises(OSError, match="No space"):
        splat.move_atomic(src, tmp_path / "C" / "model.ply")
    assert src.read_bytes() == b"ply" and list((tmp_path / "C").iterdir()) == []


def test_full_run_with_the_work_dir_on_another_drive(env, monkeypatch, tmp_path):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))
    runs = env.run.parent.resolve()
    refused = _cross_drive(monkeypatch, tmp_path, lambda p: "C" if runs in p.resolve().parents else "D")
    assert env.go()["status"] == "done"
    assert {"sky_equirect.png", "lod"} <= set(refused)  # both hand-offs really crossed drives
    out = env.run / "splat"
    assert (out / "sky_equirect.png").read_bytes() == b"sky"
    assert (out / "lod" / "lod-meta.json").is_file() and (out / "lod" / "0_0" / "meta.json").is_file()
    assert json.loads((out / "train.json").read_text())["splats"] == 1234
    assert splat.ply_vertex_count(disk / env.run.name / "model.ply") == 1234
    assert _status(env.run)["stage"] == "done"
    assert not [p for p in tmp_path.rglob("*.partial*")]
    assert not (disk / env.run.name / "lod_tmp").exists()


def test_with_a_work_dir_a_failed_later_stage_keeps_the_renders(env, monkeypatch, tmp_path):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))
    monkeypatch.setenv("FAKE_FAIL", "brush")
    with pytest.raises(splat.StageError):
        env.go()
    work = disk / env.run.name
    assert (work / "dataset" / "images" / "view_0000.png").is_file()  # 11 min of renders kept
    assert not (work / "brush_data").exists() and not (work / "train_out").exists()
    monkeypatch.delenv("FAKE_FAIL")
    env.reset()
    result = env.go()
    assert result["ran"] == ["trained", "lod"]  # no re-render
    assert "render_views.py" not in _steps(env.log())
    assert (work / "dataset" / "images" / "view_0000.png").is_file()  # success now keeps the renders (018)
    assert not (work / "brush_data").exists() and not (work / "train_out").exists()



# --- kept training images (scene-loading-018) --------------------------------------------------------

def _work_root(env, monkeypatch, tmp_path, free_gb=500.0):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))
    monkeypatch.setattr(splat, "_free_gb", lambda path: free_gb)
    return disk


def test_dataset_is_kept_after_success_and_recorded(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    env.go()
    ds = disk / env.run.name / "dataset"
    assert (ds / "images" / "view_0000.png").is_file() and (ds / "views.json").is_file()
    assert (ds / "sparse" / "0" / "images.txt").is_file()  # the COLMAP set Brush reads
    rec = _status(env.run)["kept_dataset"]
    assert rec["kept"] is True and rec["files"] >= 22 and rec["bytes"] > 0
    assert str(tmp_path) not in json.dumps(_status(env.run))  # no runner paths leave the machine
    assert not (disk / env.run.name / "brush_data").exists()


def test_keeping_images_changes_no_signature_and_a_later_run_does_not_rerender(env, monkeypatch, tmp_path):
    _work_root(env, monkeypatch, tmp_path)
    env.go()
    env.reset()
    assert env.go()["status"] == "up-to-date" and env.log() == []
    env.go(steps=2000)  # retrain: the kept renders are reused
    assert "render_views.py" not in _steps(env.log()) and "brush" in _steps(env.log())
    assert _status(env.run)["kept_dataset"]["kept"] is True


def test_keep_is_off_by_setting_and_without_a_work_dir(env, monkeypatch, tmp_path):
    env.go()  # no work dir: the runs drive is too small to keep renders
    assert not (env.run / "splat" / "work" / "dataset").exists() and "kept_dataset" not in _status(env.run)
    _work_root(env, monkeypatch, tmp_path)
    monkeypatch.setenv(splat.KEEP_IMAGES_ENV, "0")
    env.go(force=True)
    assert not (tmp_path / "data-disk" / env.run.name / "dataset").exists()
    assert "kept_dataset" not in _status(env.run)


def _kept_set(disk, run, at, size):
    """A kept dataset of another run: `size` bytes recorded in its marker, kept (or last used) at `at`."""
    (run / "splat").mkdir(parents=True, exist_ok=True)
    (run / "splat" / "status.json").write_text(json.dumps({"kept_dataset": {"kept": True}}))
    ds = disk / run.name / "dataset"
    ds.mkdir(parents=True)
    (ds / "x.png").write_bytes(b"x")
    (ds / splat.KEPT_MARKER).write_text(json.dumps({"kept_at": at, "run": str(run), "run_id": run.name,
                                                    "bytes": size, "files": 1}))
    return ds


GB = 1024 ** 3
OLD = "2026-11-01T00:00:00+00:00"   # unused for weeks
RECENT_H = 5                        # hours ago: used within 72 h


def _recent(hours=RECENT_H):
    from datetime import datetime, timedelta, timezone
    return (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat(timespec="seconds")


def _reason(runs, name):
    return json.loads((runs / name / "splat" / "status.json").read_text())["kept_dataset"]


def test_up_to_the_soft_limit_nothing_expires(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    runs = tmp_path / "runs"
    a = _kept_set(disk, runs / "a__run", OLD, 14 * GB)
    b = _kept_set(disk, runs / "b__run", OLD, 14 * GB)  # 28 GB of month-old sets: under 30, all stay
    env.go()
    assert a.exists() and b.exists() and _status(env.run)["kept_dataset"]["kept"] is True
    assert splat.sweep_kept(disk, env.config) == []


def test_above_the_soft_limit_sets_unused_72h_go_lru_first_and_recent_ones_stay(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    runs = tmp_path / "runs"
    a = _kept_set(disk, runs / "a__run", OLD, 12 * GB)
    c = _kept_set(disk, runs / "c__run", "2026-11-05T00:00:00+00:00", 12 * GB)
    b = _kept_set(disk, runs / "b__run", _recent(), 12 * GB)   # used 5 h ago
    d = _kept_set(disk, runs / "d__run", _recent(1), 12 * GB)  # used 1 h ago
    env.go()  # 48 GB (+ the new set): the two long-unused go (oldest first); the recent two stay above 30 GB
    assert not a.exists() and not c.exists() and b.exists() and d.exists()
    assert _status(env.run)["kept_dataset"]["kept"] is True
    for gone in ("a__run", "c__run"):
        assert _reason(runs, gone)["reason"] == "evicted: unused 72 h while over the 30 GB soft limit"


def test_the_soft_tier_stops_once_back_at_the_soft_limit(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    runs = tmp_path / "runs"
    a = _kept_set(disk, runs / "a__run", OLD, 10 * GB)
    c = _kept_set(disk, runs / "c__run", "2026-11-05T00:00:00+00:00", 10 * GB)
    b = _kept_set(disk, runs / "b__run", "2026-11-06T00:00:00+00:00", 15 * GB)  # 35 GB: one eviction brings it to 25
    assert splat.sweep_kept(disk, env.config) == ["a__run"]
    assert not a.exists() and c.exists() and b.exists()


def test_the_hard_limit_is_never_exceeded_whatever_the_age(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    runs = tmp_path / "runs"
    a = _kept_set(disk, runs / "a__run", _recent(3), 25 * GB)
    b = _kept_set(disk, runs / "b__run", _recent(2), 25 * GB)
    c = _kept_set(disk, runs / "c__run", _recent(1), 15 * GB)  # 65 GB, all used today
    gone = splat.sweep_kept(disk, env.config)
    assert gone == ["a__run"] and not a.exists() and b.exists() and c.exists()  # 40 GB: recent sets may stay above 30
    assert _reason(runs, "a__run")["reason"] == "evicted: over the 60 GB hard limit"


def test_a_set_over_the_hard_limit_alone_is_not_kept_and_limits_come_from_config(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    other = _kept_set(disk, tmp_path / "runs" / "a__run", OLD, 100)
    ds = disk / env.run.name / "dataset"
    ds.mkdir(parents=True)
    (ds / "view_0000.png").write_bytes(b"x" * 1000)
    cfg = types.SimpleNamespace(splat=dataclasses.replace(env.config.splat, keep_renders_hard_gb=1e-7))
    rec = splat.keep_dataset(ds, env.run, config=cfg)
    assert rec["kept"] is False and "hard limit on its own" in rec["reason"]
    assert other.exists()  # nothing else is sacrificed for a set that cannot be kept anyway
    assert splat.keep_policy(cfg).hard_gb == 1e-7 and splat.keep_policy(cfg).soft_hours == 72.0


def test_a_sweep_never_touches_a_protected_run(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    runs = tmp_path / "runs"
    a = _kept_set(disk, runs / "a__run", OLD, 40 * GB)
    b = _kept_set(disk, runs / "b__run", OLD, 30 * GB)  # 70 GB: over the hard limit
    assert splat.sweep_kept(disk, env.config, protect_runs={"a__run"}) == ["b__run"]
    assert a.exists() and not b.exists()


def test_every_splat_job_sweeps_at_start_and_end_but_never_its_own_run(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    runs = tmp_path / "runs"
    calls = []
    real = splat.sweep_kept
    monkeypatch.setattr(splat, "sweep_kept", lambda root, config=None, protect_runs=(), now=None:
                        (calls.append(set(protect_runs)), real(root, config, protect_runs, now))[1])
    old = _kept_set(disk, runs / "old__run", OLD, 70 * GB)
    env.go()
    assert calls == [{env.run.name}, {env.run.name}] and not old.exists()


def test_a_nearly_full_disk_never_keeps_renders(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path, free_gb=5.0)  # under the 10 GB safety net
    other = _kept_set(disk, tmp_path / "runs" / "a__run", _recent(), 100)
    env.go()
    rec = _status(env.run)["kept_dataset"]
    assert rec["kept"] is False and "under 10 GB free" in rec["reason"] and rec["evicted"] == ["a__run"]
    assert not (disk / env.run.name / "dataset").exists() and not other.exists()


def test_retraining_on_the_kept_renders_renews_them(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    env.go()
    marker = disk / env.run.name / "dataset" / splat.KEPT_MARKER
    meta = json.loads(marker.read_text())
    marker.write_text(json.dumps({**meta, "kept_at": "2026-01-01T00:00:00+00:00"}))
    env.go(steps=2000)  # retrain only: the kept renders are reused
    assert json.loads(marker.read_text())["kept_at"] > "2026-11-01"


def test_a_rerender_replaces_the_kept_record(env, monkeypatch, tmp_path):
    _work_root(env, monkeypatch, tmp_path)
    env.go()
    monkeypatch.setenv(splat.KEEP_IMAGES_ENV, "0")
    env.go(views=30)  # new views signature: re-rendered, and now not kept
    assert "kept_dataset" not in _status(env.run)
    assert not (tmp_path / "data-disk" / env.run.name / "dataset").exists()


# --- floater prune stage (scene-loading-013) -----------------------------------------------------------

def _prune_job(env, **kw):
    params = splat.Params(steps=1000, views=20, resolution=1024, hero_budget=0.4, force=False,
                          planner=kw.pop("planner", "coverage"))
    return splat.SplatJob(env.run, params, env.config, lambda m: None, **kw)


def test_prune_is_off_by_default_and_changes_no_signature(env):
    env.go()
    assert "splat_floaters.py" not in _steps(env.log())
    assert _status(env.run)["stage"] == "done" and "prune" not in _status(env.run).get("stages", {})
    env.reset()
    assert _prune_job(env).run_all()["status"] == "up-to-date"  # prune off: the same signatures


def test_prune_stage_runs_between_trained_and_lod_and_feeds_the_lod(env):
    result = _prune_job(env, prune=True, planner="importance").run_all()
    assert result["ran"] == ["views", "sky", "trained", "prune", "lod"]
    steps = _steps(env.log())
    assert steps.index("brush") < steps.index("splat_floaters.py") < steps.index("splat-transform")
    args = [c for c in env.log() if c.get("script") == "splat_floaters.py"][0]["args"]
    assert args[args.index("--min-opacity") + 1] == "0.1" and args[args.index("--free-space") + 1].endswith("free_space.npz")
    st = _status(env.run)
    assert st["stage"] == "done" and st["stages"]["prune"]["info"] == {"kept": 1000, "pruned": 234, "pruned_mass_frac": 0.05}
    out = env.run / "splat"
    assert (out / "model.ply").is_file() and (out / "model.pruned.ply").is_file()  # raw stays for re-conversion
    first_lod = [c for c in env.log() if c["tool"] == "splat-transform"][0]["args"][2]
    assert first_lod.endswith("model.pruned.ply")
    assert json.loads((out / "views.json").read_text())["viewer"]["num_splats"] == 1000


def test_prune_off_to_on_reruns_only_prune_and_lod_and_on_to_off_restores_the_raw_lod(env, monkeypatch, tmp_path):
    _work_root(env, monkeypatch, tmp_path)  # the kept dataset carries the free-space grid
    env.go(planner="importance")
    env.reset()
    result = _prune_job(env, prune=True, planner="importance").run_all()
    assert result["ran"] == ["prune", "lod"]  # the model is not retrained
    assert "brush" not in _steps(env.log())
    env.reset()
    assert _prune_job(env, prune=True, prune_min_opacity=0.2, planner="importance").run_all()["ran"] == ["prune", "lod"]
    env.reset()
    assert _prune_job(env, prune=False, planner="importance").run_all()["ran"] == ["lod"]
    assert [c for c in env.log() if c["tool"] == "splat-transform"][0]["args"][2].endswith("model.ply")


def test_prune_without_a_free_space_grid_is_skipped_and_the_lod_uses_the_raw_model(env):
    result = _prune_job(env, prune=True, planner="coverage").run_all()  # coverage writes no free_space.npz
    assert "prune" in result["ran"] and "splat_floaters.py" not in _steps(env.log())
    assert "no free_space.npz" in _status(env.run)["stages"]["prune"]["info"]["skipped"]
    assert [c for c in env.log() if c["tool"] == "splat-transform"][0]["args"][2].endswith("model.ply")
    assert not (env.run / "splat" / "model.pruned.ply").exists()


def test_prune_failure_fails_the_job_at_that_stage(env, monkeypatch):
    monkeypatch.setenv("FAKE_FAIL", "splat_floaters.py")
    with pytest.raises(splat.StageError) as err:
        _prune_job(env, prune=True, planner="importance").run_all()
    assert err.value.stage == "prune" and _status(env.run)["failed_stage"] == "prune"
    assert (env.run / "splat" / "model.ply").is_file()  # the trained model is kept


def test_skipped_prune_signs_the_raw_lod_and_is_retried_when_the_grid_returns(env):
    env.go(planner="importance")  # no work dir: the dataset (and its grid) is gone afterwards
    env.reset()
    job = lambda: _prune_job(env, prune=True, planner="importance")  # noqa: E731
    assert job().run_all()["ran"] == ["prune", "lod"]  # prune skipped (no grid); the LOD is rebuilt from the raw model
    assert "splat_floaters.py" not in _steps(env.log())
    env.reset()
    assert job().run_all()["status"] == "up-to-date"  # skipped prune + raw LOD are consistent
    grid = env.run / "splat" / "work" / "dataset"
    grid.mkdir(parents=True)
    (grid / "free_space.npz").write_bytes(b"plan-free")
    env.reset()
    assert job().run_all()["ran"] == ["prune", "lod"]  # grid is back: prune really runs, LOD rebuilt from it
    assert "splat_floaters.py" in _steps(env.log())
    assert [c for c in env.log() if c["tool"] == "splat-transform"][0]["args"][2].endswith("model.pruned.ply")
    env.reset()
    assert job().run_all()["status"] == "up-to-date"


def test_failed_job_marks_its_kept_dataset_so_the_budget_can_evict_it(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    monkeypatch.setenv("FAKE_FAIL", "brush")
    with pytest.raises(splat.StageError):
        env.go()
    marker = json.loads((disk / env.run.name / "dataset" / splat.KEPT_MARKER).read_text())
    assert marker["failed"] is True
    assert [d.name for _a, d, _m in splat.kept_datasets(disk)] == ["dataset"]
    monkeypatch.delenv("FAKE_FAIL")
    env.go()  # the retry re-keeps it as a normal success
    assert json.loads((disk / env.run.name / "dataset" / splat.KEPT_MARKER).read_text()).get("failed") is None


def test_keep_decision_counts_the_scratch_cleanup_frees(env, monkeypatch, tmp_path):
    disk = _work_root(env, monkeypatch, tmp_path)
    seen = {}

    def free(path):
        seen["scratch_gone"] = not (disk / env.run.name / "brush_data").exists()
        return 500.0
    monkeypatch.setattr(splat, "_free_gb", free)
    env.go()
    assert seen["scratch_gone"] is True


# --- Brush split layout (second Renderbox run: 200 train + 22 held out had no --eval-split-every) -----

def _brush_split(n_images, k):
    """Brush 0.3 (brush-dataset formats/colmap.rs): sorted by name, index i is eval when i % k == 0."""
    return [i for i in range(n_images) if i % k == 0]


def test_fit_layout_always_finds_a_split_brush_can_realise():
    fit = splat._eval_dataset_module().fit_layout
    for n_train in range(150, 261):
        for n_eval in range(10, 41):
            k, m = fit(n_train, n_eval)
            assert k is not None and 2 <= k, (n_train, n_eval)
            assert m <= n_eval and m >= 0.8 * n_eval, (n_train, n_eval, m)  # few held-out views dropped
            assert len(_brush_split(n_train + m, k)) == m, (n_train, n_eval, k, m)
    assert fit(200, 22) == (11, 21) and fit(199, 23) == (10, 23)
    assert fit(200, 0) == (None, 0)


def _dataset(tmp_path, n, held, kinds):
    data = tmp_path / "data"
    (data / "images").mkdir(parents=True)
    (data / "sparse" / "0").mkdir(parents=True)
    names = ["view_%04d.png" % i for i in range(n)]
    for name in names:
        (data / "images" / name).write_bytes(b"x")
    (data / "sparse" / "0" / "cameras.txt").write_text("".join("%d PINHOLE 8 8 1 1 4 4\n" % (i + 1) for i in range(n)))
    (data / "sparse" / "0" / "images.txt").write_text(
        "".join("%d 1 0 0 0 0 0 0 %d %s\n\n" % (i + 1, i + 1, nm) for i, nm in enumerate(names)))
    (data / "sparse" / "0" / "points3D.txt").write_text("1 0 0 0 1 1 1 0\n")
    (data / "views.json").write_text(json.dumps({
        "views": [{"name": nm, "kind": kinds(i)} for i, nm in enumerate(names)], "heldout": held}))
    return data


def test_split_200_train_22_heldout_drops_one_non_hero_nb_view(tmp_path):
    n = 222
    held = ["view_%04d.png" % j for j in range(10, n, 10)]  # 22, as render_views --heldout-every 10
    data = _dataset(tmp_path, n, held, lambda i: "hero" if i == 0 else ("hero_nb" if i % 20 == 0 else "shell"))
    res = splat._eval_dataset_module().split_dataset(str(data), str(tmp_path / "out"))
    assert res["n_train"] == 200 and res["n_eval"] == 21 and res["split_every"] == 11
    assert len(res["dropped_heldout"]) == 1 and int(res["dropped_heldout"][0][5:9]) % 20 != 0  # a shell view
    order = sorted(os.listdir(tmp_path / "out" / "images"))  # what Brush sees
    assert [order[i] for i in _brush_split(len(order), 11)] == [nm for nm in order if "__heldout__" in nm]
    assert any(nm.endswith("__train__view_0000.png") for nm in order)  # the hero trains
    assert json.loads((tmp_path / "out" / "eval_manifest.json").read_text())["dropped_heldout"] == res["dropped_heldout"]


def test_a_layout_failure_keeps_the_renders_on_the_work_dir(env, monkeypatch, tmp_path):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))

    class Broken:
        @staticmethod
        def split_dataset(*a):
            raise SystemExit("no split-every layout")

    real = splat._eval_dataset_module
    monkeypatch.setattr(splat, "_eval_dataset_module", lambda: Broken)
    with pytest.raises(splat.StageError, match="Brush dataset"):
        env.go()
    assert (disk / env.run.name / "dataset" / "images" / "view_0000.png").is_file()
    monkeypatch.setattr(splat, "_eval_dataset_module", real)
    env.reset()
    assert env.go()["ran"] == ["trained", "lod"]  # the finished views stage is skipped: no re-render


def test_unset_job_params_take_config_splat_defaults_and_set_ones_win():
    from blenderbench.config import SplatSettings
    cfg = types.SimpleNamespace(splat=SplatSettings(views=120, planner="importance", growth_grad_threshold=None,
                                                          growth_select_fraction=None, growth_stop_iter=9000))
    p, knobs = splat.resolve_job_params({"steps": 20000, "views": None, "force": True}, cfg)
    assert (p.steps, p.views, p.resolution, p.planner, p.force) == (20000, 120, 1024, "importance", True)
    assert p.hero_budget == 0.4 and p.samples == SplatSettings().samples
    assert knobs.growth_stop_iter == 9000 and knobs.sig_items() == {"growth_stop_iter": 9000}
    # a config without a [splat] section (tests, old stubs) means the SplatSettings fallback
    d = SplatSettings()
    p, knobs = splat.resolve_job_params({}, types.SimpleNamespace())
    assert (p.steps, p.views, p.resolution, p.planner, p.samples) == (
        d.steps, d.views, d.resolution, d.planner, d.samples)
    assert knobs == splat.TrainKnobs(growth_grad_threshold=d.growth_grad_threshold,
                                     growth_select_fraction=d.growth_select_fraction,
                                     growth_stop_iter=d.growth_stop_iter)


def test_unset_params_and_the_same_values_set_explicitly_sign_identically(env):
    """A finished splat must not re-render or re-train because its job named the config's values
    instead of leaving them unset (or the reverse)."""
    cfg = env.config.splat
    explicit = {"steps": cfg.steps, "views": cfg.views, "resolution": cfg.resolution, "planner": cfg.planner,
                "hero_budget": cfg.hero_budget, "samples": cfg.samples,
                "growth_grad_threshold": cfg.growth_grad_threshold,
                "growth_select_fraction": cfg.growth_select_fraction, "growth_stop_iter": cfg.growth_stop_iter}
    assert splat.resolve_job_params({}, env.config) == splat.resolve_job_params(explicit, env.config)
    # ...and the committed defaults, whatever they are, resolve to a coherent growth-knob signature
    p, knobs = splat.resolve_job_params({}, types.SimpleNamespace())
    again, knobs2 = splat.resolve_job_params({}, types.SimpleNamespace())
    assert (p, knobs.sig_items()) == (again, knobs2.sig_items())
