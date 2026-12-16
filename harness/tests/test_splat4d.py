# User intent: the full 4D-splat job must run unattended on a runner for hours: stages in order, the training resumable
# and capped in wall time, a no-motion run refused, the web export and the background splat recorded (never fatal), and
# a report an operator can read. Fake blender / ftgs-venv python / ftgs / splat-transform; no GPU, no Blender.
"""Tests for blenderbench.splat4d (the job) and its pure helpers."""
import json
import os
import sys
import textwrap
import types
from pathlib import Path

import pytest

from blenderbench import ftgs_tool, glb_optimize, jobs, splat, splat4d as s4, splat4d_probe as sp

SPIKE = splat.SPIKE_DIR

FAKE_BLENDER = textwrap.dedent('''
    import json, os, sys
    argv = sys.argv[1:]
    script = os.path.basename(argv[argv.index("--python") + 1])
    args = argv[argv.index("--") + 1:]
    def opt(name, default=None):
        return args[args.index(name) + 1] if name in args else default
    with open(os.environ["FAKE_CALLS"], "a") as f:
        f.write(json.dumps({"tool": "blender", "script": script, "args": args}) + "\\n")
    if os.environ.get("FAKE_NO_MOTION") and script == "render_video.py":
        print("SystemExit: nothing moves in frames 1-72: use the static splat job")
        sys.exit(1)
    if script == "render_video.py" and opt("--write-bg-blend"):
        open(opt("--write-bg-blend"), "wb").write(b"BLENDER-bg")
    elif script == "render_video.py":
        out = opt("--out")
        frames = [1, 2, 3]
        cams = int(opt("--cams")); held = int(opt("--heldout")); orbit = int(opt("--orbit", "0"))
        names = ["c%02d" % k for k in range(cams)] + ["h%02d" % k for k in range(held)] + (["orbit"] if orbit else []) + ["hero"]
        images = []
        for i, f in enumerate(frames):
            os.makedirs(os.path.join(out, "images", "%06d" % f), exist_ok=True)
            for name in names:
                rel = "images/%06d/%s.png" % (f, name)
                path = os.path.join(out, rel)
                if not (os.path.exists(path) and "--resume" in args):
                    open(path, "wb").write(b"png")
                images.append({"camera": "f%06d_%s" % (f, name), "path": rel, "frame_index": f,
                               "timestamp": i / 24.0, "split": "train" if name.startswith("c") else "test"})
            print("[video] frame %d (%d/%d) %d shots" % (f, i + 1, len(frames), len(names)))
        json.dump({"format": "ftgs-scene", "cameras": {}, "images": images, "metadata": {"fps": 24}},
                  open(os.path.join(out, "scene.json"), "w"))
        json.dump({"movers": ["Otter"], "frames": frames, "fps": 24, "backend": "FAKE"}, open(os.path.join(out, "video_views.json"), "w"))
        json.dump({"n": 5, "max_px": 0.1}, open(os.path.join(out, "validate.json"), "w"))
    elif script == "export_init.py":
        open(opt("--out"), "wb").write(b"safetensors")
''')

FAKE_PY = textwrap.dedent('''
    import json, os, sys
    script = os.path.basename(sys.argv[1]); args = sys.argv[2:]
    def opt(name, default=None):
        return args[args.index(name) + 1] if name in args else default
    with open(os.environ["FAKE_CALLS"], "a") as f:
        f.write(json.dumps({"tool": "python", "script": script, "args": args[:2]}) + "\\n")
    if script == "ftgs_env_check.py":
        json.dump({"ok": True, "torch": "2.11.0+cu128", "cuda": "12.8", "gpu": "FAKE 4060", "vram_total_mb": 8188,
                   "gsplat": "1.5.3", "openftgs": "0.1.0", "compile_s": 1.0}, open(opt("--out"), "w"))
    elif script == "flatten_rgba.py":
        m = json.load(open(args[0])); root = os.path.dirname(args[0])
        for im in m["images"]:
            im["path"] = im["path"].replace("images/", "images_rgb/", 1)
        json.dump(m, open(os.path.join(root, "scene_rgb.json"), "w"))
    elif script == "blank_psnr.py":
        m = json.load(open(args[0]))
        blank = float(os.environ.get("FAKE_BLANK", "20.0"))
        ims = [{"camera": im["camera"], "psnr": blank} for im in m["images"] if im["split"] == "test"]
        json.dump({"split": "test", "n": len(ims), "psnr_mean": blank, "images": ims}, open(opt("--out"), "w"))
    elif script == "ftgs_video.py" and args[0] == "request":
        kind = opt("--kind"); out = opt("--out-dir"); os.makedirs(out, exist_ok=True)
        json.dump({"items": []}, open(os.path.join(out, kind + "_000.request.json"), "w"))
        json.dump({"kind": kind, "chunks": [{"request": kind + "_000.request.json", "renders": kind + "_000.renders.safetensors", "n": 3}]},
                  open(os.path.join(out, kind + ".requests.json"), "w"))
    elif script == "ftgs_video.py" and args[0] == "compose":
        out = opt("--out"); os.makedirs(os.path.dirname(out), exist_ok=True)
        open(out, "wb").write(b"mp4")
        json.dump({"frames": 3, "psnr_mean": 31.5, "psnr_min": 30.0}, open(out[:-4] + ".json", "w"))
    elif script == "ftgs_train.py":   # the training wrapper hands its arguments to "ftgs train"
        import subprocess
        sys.exit(subprocess.call([sys.executable, os.path.join(os.path.dirname(os.path.abspath(sys.argv[0])), "ftgs.py"), "train", *args]))
    elif script == "ftgs_export_ply.py":
        if os.environ.get("FAKE_SOG") == "fail":
            print("export boom"); sys.exit(1)
        open(opt("--out"), "wb").write(b"ply")
        json.dump({"count": 4242}, open(opt("--meta"), "w"))
''')

FAKE_FTGS = textwrap.dedent('''
    import json, os, sys, time
    args = sys.argv[1:]
    def opt(name, default=None):
        return args[args.index(name) + 1] if name in args else default
    with open(os.environ["FAKE_CALLS"], "a") as f:
        f.write(json.dumps({"tool": "ftgs", "args": args}) + "\\n")
    cmd = args[0]
    if cmd == "train":
        out = opt("--out"); ck = os.path.join(out, "checkpoint"); os.makedirs(ck, exist_ok=True)
        it = 1000 if os.environ.get("FAKE_TRAIN") == "hang" else 3000
        json.dump({"format": "ftgs-checkpoint", "iteration": it}, open(os.path.join(ck, "manifest.json"), "w"))
        with open(os.path.join(out, "train_log.jsonl"), "w") as f:
            f.write(json.dumps({"iteration": it, "num_gaussians": 54321}) + "\\n")
        if os.environ.get("FAKE_TRAIN") == "hang":
            time.sleep(30)
        if os.environ.get("FAKE_TRAIN") == "oom":
            print("torch.OutOfMemoryError: CUDA out of memory."); sys.exit(2)
    elif cmd == "export":
        open(opt("--out"), "wb").write(b"ftgs-if")
    elif cmd == "eval":
        images = []
        for f in (1, 2, 3):
            for name, v in (("orbit", 30.0), ("hero", 28.0), ("h00", 32.0), ("h01", 34.0)):
                images.append({"camera": "f%06d_%s" % (f, name), "frame_index": f, "timestamp": 0.0, "psnr": v + f})
        json.dump({"format": "ftgs-metrics", "entire": {"scene": {"psnr": 31.0}, "images": images}}, open(opt("--out"), "w"))
    elif cmd == "render":
        open(opt("--out"), "wb").write(b"renders")
''')

FAKE_ST = textwrap.dedent('''
    import json, os, sys
    with open(os.environ["FAKE_CALLS"], "a") as f:
        f.write(json.dumps({"tool": "splat-transform", "args": sys.argv[1:]}) + "\\n")
    open(sys.argv[-1], "wb").write(b"sog")
''')


@pytest.fixture
def env(tmp_path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, src in (("blender.py", FAKE_BLENDER), ("py.py", FAKE_PY), ("ftgs.py", FAKE_FTGS), ("st.py", FAKE_ST)):
        (bin_dir / name).write_text(src, encoding="utf-8")
    calls = tmp_path / "calls.jsonl"
    monkeypatch.setenv("FAKE_CALLS", str(calls))
    for var in ("FAKE_NO_MOTION", "FAKE_TRAIN", "FAKE_SOG", "FAKE_BLANK", splat.WORK_DIR_ENV, splat.JOB_ID_ENV):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setattr(splat, "MIN_FREE_GB_RUNS_DRIVE", 0.0)
    monkeypatch.setattr(splat, "MIN_FREE_GB", 0.0)
    root = tmp_path / "runnerroot"
    monkeypatch.setattr(ftgs_tool, "REPO_ROOT", root)
    run = tmp_path / "runs" / "otter__model__r1__20261130-000000"
    (run / "renders").mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"BLENDER-fake")
    (run / "metrics.json").write_text(json.dumps({"task": "no-such-task", "status": "ok"}), encoding="utf-8")
    tools = sp.ProbeTools([sys.executable, str(bin_dir / "blender.py")], [sys.executable, str(bin_dir / "py.py")],
                          [sys.executable, str(bin_dir / "ftgs.py")])
    config = types.SimpleNamespace(blender_exe=Path("blender.exe"), runs_root=tmp_path / "runs",
                                   tasks_root=tmp_path / "tasks", capture=None, splat=None)
    monkeypatch.setattr(jobs, "_config", lambda: config)
    monkeypatch.setattr(sp, "resolve_tools", lambda cfg: tools)
    monkeypatch.setattr(s4, "_ffmpeg", lambda: "ffmpeg.exe")
    monkeypatch.setattr(glb_optimize, "find_node", lambda: sys.executable)
    monkeypatch.setattr(splat, "SPLAT_TRANSFORM_CLI", bin_dir / "st.py")
    monkeypatch.setattr(jobs, "_sweeping_kept_renders", lambda run_dir, config, progress, fn: fn())
    bg_calls = []

    def fake_run_splat(run_dir, params, cfg, progress):
        bg_calls.append((run_dir, params))
        logs = splat.work_dir(run_dir) / "logs"
        logs.mkdir(parents=True, exist_ok=True)
        (logs / "views.log").write_text("Traceback (most recent call last):\nMemoryError\n")
        if (run_dir / "scene.blend").read_bytes() != b"BLENDER-bg":
            raise AssertionError("the background splat must train on the movers-hidden blend")
        if bg_calls and len(bg_calls) == 1 and getattr(fake_run_splat, "fail_once", False):
            raise RuntimeError("brush crashed")
        out = run_dir / "splat"
        (out / "lod").mkdir(parents=True, exist_ok=True)
        (out / "lod" / "lod-meta.json").write_text("{}")
        (out / "train.json").write_text(json.dumps({"heldout": {"psnr_mean": 27.5}, "splats": 2000000}))
        (out / "status.json").write_text(json.dumps({"stage": "done"}))
        (out / "model.ply").write_bytes(b"big")
        return {"status": "done", "stage": "done", "quality": "ok"}

    monkeypatch.setattr(splat, "run_splat", fake_run_splat)

    def install_tool(progress, log_path, root=None, **kw):
        ftgs_tool.venv_python(root).parent.mkdir(parents=True, exist_ok=True)
        ftgs_tool.venv_python(root).write_bytes(b"")
        ftgs_tool.write_marker(root, {"openftgs": "0.1.0", "torch": "2.11.0+cu128", "gsplat": "1.5.3", "installed_at": "t0"})
        return ftgs_tool.installed_info(root)

    monkeypatch.setattr(ftgs_tool, "ensure_installed", install_tool)
    install_tool(None, "pre")
    e = types.SimpleNamespace(run=run, out=run / "splat4d", bg_calls=bg_calls, fake_run_splat=fake_run_splat)

    def go(**params):
        return jobs.run_job("splat-4d", run, {"cams": 4, "iterations": 3000, **params})

    def log():
        return [json.loads(ln) for ln in calls.read_text().splitlines() if ln.strip()] if calls.exists() else []

    e.go, e.log = go, log
    e.names = lambda: [c.get("script") or c["args"][0] if c["tool"] != "splat-transform" else "splat-transform" for c in log()]
    e.reset = lambda: calls.unlink(missing_ok=True)
    return e


def test_full_job_runs_every_stage_and_reports(env):
    result = env.go()
    assert result["status"] == "done" and result["verdict"] == "done", result
    assert env.names() == ["ftgs_env_check.py", "render_video.py", "export_init.py", "flatten_rgba.py", "ftgs_train.py", "train", "export",
                           "eval", "blank_psnr.py",
                           "ftgs_video.py", "render", "ftgs_video.py", "ftgs_video.py", "render", "ftgs_video.py",
                           "ftgs_export_ply.py", "splat-transform", "render_video.py"]
    render = next(c for c in env.log() if c.get("script") == "render_video.py")
    assert render["args"][render["args"].index("--orbit") + 1] == "1" and "--resume" in render["args"]
    train = next(c for c in env.log() if c["tool"] == "ftgs" and c["args"][0] == "train")
    assert train["args"][train["args"].index("--checkpoint-every") + 1] == "1000"
    summary = json.loads((env.out / "summary.json").read_text())
    assert summary["verdict"] == "done" and summary["warnings"] == []
    assert summary["psnr"] == {"orbit": 32.0, "hero": 30.0, "heldout": 35.0}
    assert summary["psnr_blank"]["orbit"] == 20.0
    assert summary["videos"] == {"orbit": "video/orbit_compare.mp4", "hero": "video/hero_compare.mp4"}
    assert summary["train"]["iteration_reached"] == 3000 and summary["train"]["capped"] is False
    assert summary["train"]["n_gaussians"] == 54321
    assert summary["web"] == {"ok": True, "file": "fg.sog", "bytes": 3, "count": 4242}
    assert summary["background"]["ok"] is True and summary["background"]["psnr"] == 27.5
    assert (env.out / "bg" / "lod" / "lod-meta.json").is_file() and not (env.out / "bg" / "model.ply").exists()
    assert (env.out / "model" / "fg.ftgs.safetensors").read_bytes() == b"ftgs-if"
    frames = json.loads((env.out / "frames.json").read_text())
    assert [r["frame"] for r in frames["frames"]] == [1, 2, 3] and frames["frames"][0]["heldout"] == 34.0
    st = [c for c in env.log() if c["tool"] == "splat-transform"][0]["args"]
    assert st[st.index("-r") + 1] == "90,0,0" and st.count("--sog-blind") == 3
    assert not (splat.work_dir(env.run) / "splat4d").exists()  # scratch dropped after a finished job
    status = json.loads((env.out / "status.json").read_text())
    assert status["stage"] == "done" and status["verdict"] == "done"


def test_up_to_date_and_resume_after_a_kill(env, monkeypatch):
    env.go(keep_work=True)
    env.reset()
    assert env.go(keep_work=True)["status"] == "up-to-date" and env.names() == []
    # a later stage's script changes: only the stages after it run, the model is not retrained
    status = json.loads((env.out / "status.json").read_text())
    status["stages"]["video"]["sig"] = "stale"
    (env.out / "status.json").write_text(json.dumps(status))
    env.reset()
    env.go(keep_work=True)
    assert "train" not in env.names() and "render" in env.names() and "render_video.py" not in env.names()


def test_training_resumes_from_its_checkpoint_after_a_kill(env, monkeypatch):
    job = s4.Splat4dJob(env.run, s4.Splat4dParams(cams=4, iterations=3000), jobs._config(), lambda m: None)
    job.compute_signatures()
    for stage in ("env", "render", "init", "flatten"):
        job._records()[stage] = {"sig": job.sigs[stage], "info": getattr(job, f"stage_{stage}")()}
    # a killed attempt left a checkpoint, its signature and 1 h on the clock
    (job.train_run / "checkpoint").mkdir(parents=True)
    (job.work / "train_attempt.sig").write_text(job.sigs["train"])
    (job.work / "train_clock.json").write_text(json.dumps({"spent_s": 3600}))
    env.reset()
    info = job.stage_train()
    train = [c for c in env.log() if c["tool"] == "ftgs"][0]["args"]
    assert "--resume" in train and info["resumed"] is True
    assert info["train_s"] >= 3600  # the clock carried over


def test_training_cap_stops_and_goes_on_with_the_last_checkpoint(env, monkeypatch):
    monkeypatch.setenv("FAKE_TRAIN", "hang")
    monkeypatch.setattr(s4, "MIN_TRAIN_TIMEOUT_S", 1.0)
    result = s4.run_splat_4d(env.run, {"cams": 4, "iterations": 3000, "max_train_hours": 3 / 3600}, jobs._config(),
                             lambda m: None)   # 3 s cap; the fake trainer sleeps 30 s after its first checkpoint
    assert result["verdict"] == "done"
    summary = json.loads((env.out / "summary.json").read_text())
    assert summary["train"]["capped"] is True and summary["train"]["iteration_reached"] == 1000
    assert any("cap" in w for w in summary["warnings"])


def test_a_checkpoint_set_aside_by_a_killed_save_is_resumed_not_retrained(env):
    job = s4.Splat4dJob(env.run, s4.Splat4dParams(cams=4, iterations=3000), jobs._config(), lambda m: None)
    job.compute_signatures()
    for stage in ("env", "render", "init", "flatten"):
        job._records()[stage] = {"sig": job.sigs[stage], "info": getattr(job, f"stage_{stage}")()}
    aside = job.train_run / ".checkpoint.old-4242"   # killed between openftgs's two renames: no checkpoint/ left
    aside.mkdir(parents=True)
    (aside / "manifest.json").write_text(json.dumps({"format": "ftgs-checkpoint", "iteration": 2000}))
    (job.work / "train_attempt.sig").write_text(job.sigs["train"])
    (job.work / "train_clock.json").write_text(json.dumps({"spent_s": 1800}))
    env.reset()
    info = job.stage_train()
    train = [c for c in env.log() if c["tool"] == "ftgs"][0]["args"]
    assert "--resume" in train and info["resumed"] is True and info["train_s"] >= 1800
    assert not aside.exists()


def test_summary_counts_training_time_across_attempts(env):
    job = s4.Splat4dJob(env.run, s4.Splat4dParams(cams=4), jobs._config(), lambda m: None)
    job._records()["train"] = {"seconds": 600.0, "info": {"train_s": 7200.0}}
    job._records()["render"] = {"seconds": 1800.0, "info": {}}
    s = job.summary(ok_train=True)
    assert s["stage_minutes"]["train"] == 120.0 and s["gpu_hours"] == 2.5


def test_a_model_no_better_than_an_empty_frame_fails_the_job_after_its_video(env, monkeypatch):
    monkeypatch.setenv("FAKE_BLANK", "31.5")   # j717: the model scored what an empty green frame scores
    result = env.go()
    assert result["verdict"] == "fail" and result["failure"]["kind"] == "no-better-than-blank"
    names = env.names()
    assert "ftgs_video.py" in names and "ftgs_export_ply.py" not in names and env.bg_calls == []
    summary = json.loads((env.out / "summary.json").read_text())
    assert summary["verdict"] == "fail" and "no better than an empty frame" in " ".join(summary["reasons"])
    assert summary["videos"]["orbit"] == "video/orbit_compare.mp4"   # the operator can still watch what it learned
    gate = json.loads((env.out / "frames.json").read_text())["gate"]
    assert gate["ok"] is False and gate["gains_db"]["orbit"] == 0.5


def test_a_failed_job_requeued_with_new_training_settings_keeps_its_render(env, monkeypatch):
    monkeypatch.setenv("FAKE_BLANK", "31.5")
    assert env.go()["verdict"] == "fail"
    monkeypatch.delenv("FAKE_BLANK")
    env.reset()
    result = env.go(lambda_reg=0.001)
    assert result["verdict"] == "done"
    names = env.names()
    assert "train" in names and "render_video.py" not in names[:3] and "export_init.py" not in names and "flatten_rgba.py" not in names


def test_quality_gate():
    kinds = {"orbit": {"psnr_mean": 30.0, "blank_mean": 25.0}, "heldout": {"psnr_mean": 26.0, "blank_mean": 25.0},
             "hero": {"psnr_mean": None, "blank_mean": 20.0}}
    g = s4.quality_gate(kinds, 3.0)
    assert g["ok"] is False and g["gains_db"] == {"orbit": 5.0, "heldout": 1.0} and "heldout +1.0 dB" in g["reason"]
    assert s4.quality_gate({"orbit": {"psnr_mean": 30.0, "blank_mean": 25.0}}, 3.0)["ok"] is True
    assert s4.quality_gate({}, 3.0)["ok"] is False


def test_spent_budget_skips_training_on_resume(env):
    job = s4.Splat4dJob(env.run, s4.Splat4dParams(cams=4, iterations=3000, max_train_hours=1.0), jobs._config(),
                        lambda m: None)
    job.compute_signatures()
    (job.train_run / "checkpoint").mkdir(parents=True)
    (job.train_run / "checkpoint" / "manifest.json").write_text(json.dumps({"iteration": 2000}))
    (job.work / "train_attempt.sig").write_text(job.sigs["train"])
    (job.work / "train_clock.json").write_text(json.dumps({"spent_s": 4000}))
    env.reset()
    info = job.stage_train()
    assert info["capped"] is True and info["iteration_reached"] == 2000 and env.log() == []


def test_no_motion_from_the_capture_is_refused_before_rendering(env):
    (env.run / "renders" / "capture_result.json").write_text(json.dumps({"no_motion": True, "camera_only": False}))
    with pytest.raises(RuntimeError, match="nothing in the scene"):
        env.go()
    assert env.log() == []


def test_no_motion_found_by_the_render_ends_the_job_cleanly(env, monkeypatch):
    monkeypatch.setenv("FAKE_NO_MOTION", "1")
    result = env.go()
    assert result["verdict"] == "no-motion"
    assert json.loads((env.out / "summary.json").read_text())["verdict"] == "no-motion"


def test_out_of_memory_is_a_fail_verdict(env, monkeypatch):
    monkeypatch.setenv("FAKE_TRAIN", "oom")
    result = env.go()
    assert result["verdict"] == "fail" and result["failure"]["kind"] == "oom"


def test_web_export_and_background_failures_are_recorded_not_fatal(env, monkeypatch):
    monkeypatch.setenv("FAKE_SOG", "fail")
    env.fake_run_splat.fail_once = True
    result = env.go(keep_work=True)
    assert result["verdict"] == "done"
    summary = json.loads((env.out / "summary.json").read_text())
    assert summary["web"]["ok"] is False and summary["background"]["ok"] is False
    assert len(summary["warnings"]) == 2
    # a requeue retries the background only (sog failed for good with the same inputs and stays recorded)
    env.fake_run_splat.fail_once = False
    env.reset()
    env.go(keep_work=True)
    assert env.names() == []   # the kept background blend is reused; only the splat job runs again
    assert len(env.bg_calls) == 2
    assert json.loads((env.out / "background.json").read_text())["ok"] is True
    assert json.loads((env.out / "summary.json").read_text())["background"]["ok"] is True


def test_a_failed_background_reruns_alone_after_the_work_dir_was_dropped(env):
    # j719: verdict done, so the work dir (render, init, checkpoints) was dropped although the background had failed
    env.fake_run_splat.fail_once = True
    assert env.go()["verdict"] == "done"
    bg = json.loads((env.out / "background.json").read_text())
    assert bg["ok"] is False and bg["logs"] == "logs/bg"   # the failed background's logs outlive the dropped work dir
    assert "MemoryError" in (env.out / "logs" / "bg" / "views.log").read_text()
    env.fake_run_splat.fail_once = False
    env.reset()
    env.go()
    # only the movers-hidden blend and the background splat run again: no render, no training, no eval
    assert env.names() == ["render_video.py"] and "--write-bg-blend" in env.log()[0]["args"]
    assert len(env.bg_calls) == 2
    assert json.loads((env.out / "background.json").read_text())["ok"] is True


def test_background_off_skips_the_splat(env):
    env.go(background=False)
    assert env.bg_calls == []
    assert json.loads((env.out / "summary.json").read_text())["background"]["skipped"] is True


def test_job_spec_and_defaults():
    spec = jobs.JOBS["splat-4d"]
    assert spec.job_class == "maintenance" and spec.lane == "blender" and "ftgs" in spec.requires
    p = s4.Splat4dParams.from_params(jobs.normalize_params(spec, {}))
    assert (p.frames, p.cams, p.res, p.iterations, p.max_train_hours) == ("", 32, 1024, 25000, 2.5)


# --- pure helpers --------------------------------------------------------------------------------------------------------

def test_camera_kind():
    assert [s4.camera_kind(c) for c in ("f000012_orbit", "f000012_hero", "f000012_h01", "f000012_c05")] == \
        ["orbit", "hero", "heldout", "c05"]


def test_aggregate_eval_per_frame_and_kind():
    metrics = {"entire": {"scene": {"psnr": 30.0}, "images": [
        {"camera": "f000001_orbit", "frame_index": 1, "psnr": 30.0}, {"camera": "f000001_h00", "frame_index": 1, "psnr": 33.0},
        {"camera": "f000001_h01", "frame_index": 1, "psnr": 35.0}, {"camera": "f000002_orbit", "frame_index": 2, "psnr": 28.0}]}}
    blank = {"images": [{"camera": "f000001_orbit", "psnr": 20.0}, {"camera": "f000002_orbit", "psnr": 22.0}]}
    agg = s4.aggregate_eval(metrics, blank)
    assert agg["frames"][0]["heldout"] == 34.0 and agg["frames"][1]["orbit"] == 28.0
    assert agg["kinds"]["orbit"] == {"n": 2, "psnr_mean": 29.0, "psnr_min": 28.0, "blank_mean": 21.0}
    assert agg["psnr_test"] == 30.0
    assert s4.aggregate_eval(None, None)["frames"] == []


def test_frames_from_log():
    text = "[video] movers (2): A, B\n[video] frame 3 (1/72) 36 shots, 4.0 s, 36 rendered\n[video] frame 4 (2/72) 36 shots"
    assert s4.frames_from_log(text) == (2, 72) and s4.frames_from_log("nothing") is None


def test_scaled_windows():
    assert s4.scaled_windows(30000) == {}
    w = s4.scaled_windows(600)
    assert w["growth"] == {"start": 10, "stop": 300} and w["reloc"]["stop"] == 500 and w["reloc"]["every"] == 10


def test_default_budget_is_about_four_to_five_gpu_hours():
    b = s4.default_budget()
    assert b["images"] == 72 * 36
    assert 3.5 <= b["total_h"] <= 5.5, b
    assert s4.default_budget(s4.Splat4dParams(background=False))["background_h"] == 0.0


def test_train_config_overrides(env):
    job = s4.Splat4dJob(env.run, s4.Splat4dParams(iterations=600, n_max=50000, per_frame=500), jobs._config(), lambda m: None)
    cfg = job.train_config()
    assert cfg["optim"]["iterations"] == 600 and cfg["growth"]["n_max"] == 50000 and cfg["init"]["points_per_frame"] == 500
    assert cfg["growth"]["start"] == 10 and cfg["background"] == [0.0, 0.6, 0.0]
    assert cfg["loss"]["lambda_reg"] == 0.0   # off by default: it collapsed opacity on 72 frames (j717)
    assert s4.Splat4dJob(env.run, s4.Splat4dParams(lambda_reg=0.01), jobs._config(), lambda m: None).train_config()["loss"]["lambda_reg"] == 0.01


def test_model_dir_never_syncs():
    from blenderbench.splat_contract import is_syncable
    assert not is_syncable("splat4d/model/fg.ftgs.safetensors")
    assert is_syncable("splat4d/fg.sog") and is_syncable("splat4d/video/orbit_compare.mp4")


def _ftgs_train():
    import importlib.util
    spec = importlib.util.spec_from_file_location("ftgs_train", splat.SPIKE_DIR / "ftgs_train.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _State:
    def __init__(self, iteration):
        self.iteration = iteration


def test_a_checkpoint_save_that_fails_for_a_moment_is_retried(tmp_path):
    t = _ftgs_train()
    tries, slept, logged = [], [], []
    leftover = tmp_path / f".checkpoint.tmp-{os.getpid()}"

    def save(state, run_dir, *, keep=1):
        tries.append(keep)
        if len(tries) == 1:
            leftover.mkdir()   # a save killed mid-write leaves its tmp dir; openftgs's mkdir has no exist_ok
            raise OSError(22, "Invalid argument")   # j718's error
        if len(tries) == 2:
            assert not leftover.exists()
            raise MemoryError()
        return run_dir / "checkpoint"

    wrapped = t.resilient(save, lambda s: True, delays=(1, 2, 3), sleep=slept.append, log=logged.append)
    assert wrapped(_State(15000), tmp_path, keep=1) == tmp_path / "checkpoint"
    assert tries == [1, 1, 1] and slept == [1, 2] and len(logged) == 2
    assert "Errno 22" in logged[0] and "MemoryError" in logged[1]


def test_only_a_periodic_save_inside_the_training_loop_is_skipped(tmp_path):
    t = _ftgs_train()
    logged = []

    def save(state, run_dir, **kw):
        raise OSError(22, "Invalid argument")

    loop = t.TrainingLoop()
    wrapped = t.resilient(save, t.periodic_only(loop, 25000), delays=(1, 1), sleep=lambda s: None, log=logged.append)

    def train(trainer):   # a periodic save happens inside Trainer.train
        return wrapped(_State(15000), tmp_path, keep=1)

    assert loop.wrap(train)(object()) == tmp_path / "checkpoint"   # skipped; training goes on
    assert "skipped the checkpoint at iteration 15000" in logged[-1] and loop.running is False
    with pytest.raises(OSError):   # after the loop: the save after a signal or a train_log failure fails loudly
        wrapped(_State(15000), tmp_path, keep=1)
    with pytest.raises(OSError):   # the final save, even inside the loop
        loop.running = True
        wrapped(_State(25000), tmp_path, keep=1)
    assert t.periodic_only(t.TrainingLoop(), None)(_State(1)) is False   # no known final iteration: never skip

    def refused(state, run_dir, **kw):
        raise ValueError("exists and is not a checkpoint")

    with pytest.raises(ValueError):   # a refusal is not transient: no retry
        t.resilient(refused, lambda s: True, delays=(1,), sleep=lambda s: pytest.fail("no retry"), log=logged.append)(_State(1), tmp_path)


def test_train_wrapper_reads_the_final_iteration_and_hashes_in_chunks(tmp_path, monkeypatch):
    import hashlib
    t = _ftgs_train()
    cfg = tmp_path / "train_config.json"
    cfg.write_text(json.dumps({"optim": {"iterations": 25000}}))
    assert t.final_iteration(["scene.json", "--config", str(cfg)]) == 25000
    assert t.final_iteration(["scene.json"]) is None and t.final_iteration(["--config", str(tmp_path / "no.json")]) is None
    monkeypatch.setattr(t, "CHUNK", 7)
    blob = tmp_path / "params.safetensors"
    blob.write_bytes(bytes(range(256)) * 3)
    assert t.chunked_sha256(blob) == hashlib.sha256(blob.read_bytes()).hexdigest()


def _fake_openftgs(monkeypatch, version):
    import importlib.metadata
    pkg, io_mod, cli_mod, train_mod = (types.ModuleType(n) for n in ("openftgs", "openftgs.io", "openftgs.cli", "openftgs.train"))
    io_mod.save_run_checkpoint, io_mod._sha256 = (lambda state, run_dir, *, keep=1: run_dir), None
    train_mod.Trainer = type("Trainer", (), {"train": lambda self: "trained"})
    seen = {}

    def main(argv):
        # ftgs train imports save_run_checkpoint and Trainer per call, so it gets the patched ones
        seen.update(argv=argv, save=io_mod.save_run_checkpoint, sha=io_mod._sha256, train=train_mod.Trainer.train)
        return 0

    cli_mod.main = main
    for name, mod in (("openftgs", pkg), ("openftgs.io", io_mod), ("openftgs.cli", cli_mod), ("openftgs.train", train_mod)):
        monkeypatch.setitem(sys.modules, name, mod)
    real = importlib.metadata.version
    monkeypatch.setattr(importlib.metadata, "version", lambda n: version if n == "openftgs" else real(n))
    return seen


def test_train_wrapper_patches_openftgs_0_1_0_and_runs_ftgs_train(monkeypatch):
    t = _ftgs_train()
    seen = _fake_openftgs(monkeypatch, "0.1.0")
    assert t.main(["scene.json", "--out", "run"]) == 0
    assert seen["argv"] == ["train", "scene.json", "--out", "run"]
    assert seen["sha"] is t.chunked_sha256 and seen["save"].__name__ == "wrapped" and seen["train"].__name__ == "wrapped"
    assert sys.modules["openftgs.train"].Trainer().train() == "trained"


def test_train_wrapper_leaves_another_openftgs_version_unpatched(monkeypatch, capsys):
    t = _ftgs_train()
    seen = _fake_openftgs(monkeypatch, "0.2.0")
    assert t.main(["scene.json"]) == 0
    assert seen["sha"] is None and seen["save"].__name__ == "<lambda>"
    assert "training without the checkpoint retry patch" in capsys.readouterr().err
