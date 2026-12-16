# User intent: the 4D-splat probe job must behave on a runner nobody can SSH into: stages in order, resumable after a kill,
# a refusal-free on-demand install, and a clear FAIL (never a hang or a bare exit code) when the trainer cannot run.
"""Tests for blenderbench.splat4d_probe with fake blender / ftgs-venv python / ftgs binaries (no GPU, no Blender)."""
import json
import sys
import textwrap
import types
from pathlib import Path

import pytest

from blenderbench import ftgs_tool, jobs, splat, splat4d_probe as sp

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
    if script == "render_video.py":
        sys.path.insert(0, %(spike)r)
        from framespec import parse_frames
        out = opt("--out")
        frames = parse_frames(opt("--frames"), 1, 72)
        cams = int(opt("--cams")); held = int(opt("--heldout"))
        images = []
        for f in frames:
            os.makedirs(os.path.join(out, "images", "%%06d" %% f), exist_ok=True)
            for k in range(cams + held + 1):
                rel = "images/%%06d/c%%02d.png" %% (f, k)
                split = "train" if k < cams else "test"
                path = os.path.join(out, rel)
                if not (os.path.exists(path) and "--resume" in args):
                    open(path, "wb").write(b"png")
                images.append({"camera": "f%%d_%%d" %% (f, k), "path": rel, "split": split, "frame_index": f, "timestamp": 0.0})
        json.dump({"format": "ftgs-scene", "cameras": {}, "images": images, "metadata": {}}, open(os.path.join(out, "scene.json"), "w"))
        json.dump({"movers": ["Otter"], "frames": frames, "fps": 24, "backend": "FAKE"}, open(os.path.join(out, "video_views.json"), "w"))
        json.dump({"n": 5, "max_px": 0.1}, open(os.path.join(out, "validate.json"), "w"))
    elif script == "export_init.py":
        assert os.path.exists(opt("--manifest"))
        open(opt("--out"), "wb").write(b"safetensors")
''' % {"spike": str(SPIKE)})

FAKE_PY = textwrap.dedent('''
    import json, os, sys
    script = os.path.basename(sys.argv[1]); args = sys.argv[2:]
    def opt(name, default=None):
        return args[args.index(name) + 1] if name in args else default
    with open(os.environ["FAKE_CALLS"], "a") as f:
        f.write(json.dumps({"tool": "python", "script": script, "args": args}) + "\\n")
    if script == "ftgs_env_check.py":
        if os.environ.get("FAKE_ENV_FAIL"):
            err = "ninja: build stopped: subcommand failed.\\nC:/x/gsplat/csrc/ext.cpp(12): error C1083: Cannot open include file: 'cuda_runtime.h'"
            json.dump({"ok": False, "kind": "gsplat-build", "error": err}, open(opt("--out"), "w"))
            print(err); sys.exit(1)
        json.dump({"ok": True, "torch": "2.9.0+cu128", "cuda": "12.8", "gpu": "FAKE 4060", "vram_total_mb": 8188,
                   "gsplat": "1.5.3", "openftgs": "0.1.0", "compile_s": 3.0}, open(opt("--out"), "w"))
    elif script == "flatten_rgba.py":
        m = json.load(open(args[0])); root = os.path.dirname(args[0])
        for im in m["images"]:
            rel = im["path"].replace("images/", "images_rgb/", 1)
            os.makedirs(os.path.dirname(os.path.join(root, rel)), exist_ok=True)
            open(os.path.join(root, rel), "wb").write(b"rgb")
            im["path"] = rel
        json.dump(m, open(os.path.join(root, "scene_rgb.json"), "w"))
    elif script == "blank_psnr.py":
        json.dump({"split": "test", "n": 3, "psnr_mean": float(os.environ.get("FAKE_BLANK", "12.0"))}, open(opt("--out"), "w"))
''')

FAKE_FTGS = textwrap.dedent('''
    import json, os, sys
    args = sys.argv[1:]
    def opt(name, default=None):
        return args[args.index(name) + 1] if name in args else default
    with open(os.environ["FAKE_CALLS"], "a") as f:
        f.write(json.dumps({"tool": "ftgs", "args": args}) + "\\n")
    cmd = args[0]
    if cmd == "train":
        if os.environ.get("FAKE_TRAIN") == "oom":
            print("torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB"); sys.exit(2)
        out = opt("--out"); os.makedirs(os.path.join(out, "checkpoint"), exist_ok=True)
        open(os.path.join(out, "checkpoint", "manifest.json"), "w").write("{}")
        with open(os.path.join(out, "train_log.jsonl"), "w") as f:
            for it in (500, 1000, 2000):
                f.write(json.dumps({"iteration": it, "total": 0.1, "N": 123456}) + "\\n")
        if os.environ.get("FAKE_TRAIN") == "crash":
            print("killed"); sys.exit(1)
    elif cmd == "bench":
        if os.environ.get("FAKE_BENCH") == "fail":
            print("Error: bench boom"); sys.exit(2)
        json.dump({"format": "ftgs-bench", "benchmark": "B-1",
                   "cases": [{"case": {"n": 1}, "figures": {"iteration_s": 0.2125, "forward_s": 0.05}}]}, open(opt("--out"), "w"))
    elif cmd == "eval":
        json.dump({"format": "ftgs-metrics", "scene": {"psnr": float(os.environ.get("FAKE_PSNR", "24.0"))}}, open(opt("--out"), "w"))
''')


class Env:
    pass


@pytest.fixture
def env(tmp_path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, src in (("blender.py", FAKE_BLENDER), ("py.py", FAKE_PY), ("ftgs.py", FAKE_FTGS)):
        (bin_dir / name).write_text(src, encoding="utf-8")
    calls = tmp_path / "calls.jsonl"
    monkeypatch.setenv("FAKE_CALLS", str(calls))
    for var in ("FAKE_NO_MOTION", "FAKE_ENV_FAIL", "FAKE_TRAIN", "FAKE_BENCH", "FAKE_PSNR", "FAKE_BLANK",
                splat.WORK_DIR_ENV, splat.JOB_ID_ENV):
        monkeypatch.delenv(var, raising=False)
    # Even a sub-50 ms fake training run needs a nonzero rounded time for the fallback.
    from itertools import count
    monkeypatch.setattr(sp, "time", types.SimpleNamespace(time=count(step=0.2).__next__))
    # The fake trainer reports a fake GPU. Sample it without requiring a host GPU.
    monkeypatch.setattr(splat._VramPeak, "_sample", lambda self: setattr(self, "peak_mb", 5000))
    monkeypatch.setattr(splat, "MIN_FREE_GB_RUNS_DRIVE", 0.0)
    monkeypatch.setattr(splat, "MIN_FREE_GB", 0.0)  # this PC's free space must not matter
    root = tmp_path / "runnerroot"
    monkeypatch.setattr(ftgs_tool, "REPO_ROOT", root)
    run = tmp_path / "runs" / "otter__model__r1__20261130-000000"
    run.mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"BLENDER-fake")
    (run / "metrics.json").write_text(json.dumps({"task": "no-such-task", "status": "ok"}), encoding="utf-8")
    tools = sp.ProbeTools([sys.executable, str(bin_dir / "blender.py")], [sys.executable, str(bin_dir / "py.py")],
                          [sys.executable, str(bin_dir / "ftgs.py")])
    config = types.SimpleNamespace(blender_exe=Path("blender.exe"), runs_root=tmp_path / "runs",
                                   tasks_root=tmp_path / "tasks", capture=None, splat=None)
    monkeypatch.setattr(jobs, "_config", lambda: config)
    monkeypatch.setattr(sp, "resolve_tools", lambda cfg: tools)
    installs = []
    install_kwargs = []

    def install_tool(progress, log_path, root=None, **kw):
        installs.append(str(log_path))
        install_kwargs.append(kw)
        ftgs_tool.venv_python(root).parent.mkdir(parents=True, exist_ok=True)
        ftgs_tool.venv_python(root).write_bytes(b"")
        ftgs_tool.write_marker(root, {"openftgs": "0.1.0", "torch": "2.9.0+cu128", "gsplat": "1.5.3", "installed_at": "t0"})
        return ftgs_tool.installed_info(root)

    monkeypatch.setattr(ftgs_tool, "ensure_installed", install_tool)
    e = Env()
    e.run, e.installs, e.root, e.install_kwargs = run, installs, root, install_kwargs
    e.out = run / "splat4d" / "probe"

    def installed():
        install_tool(None, "pre")
        installs.clear()
        install_kwargs.clear()

    def go(**params):
        merged = {"cams": 4, "iterations": 2000, **params}
        return jobs.run_job("splat-4d-probe", run, merged)

    def log():
        if not calls.exists():
            return []
        return [json.loads(ln) for ln in calls.read_text().splitlines() if ln.strip()]

    def names():
        return [c.get("script") or c["args"][0] for c in log()]

    e.installed, e.go, e.log, e.names = installed, go, log, names
    e.reset = lambda: calls.unlink(missing_ok=True)
    return e


# --- the pass path, stage order and resume ---------------------------------------------------------------------------

def test_full_probe_passes_and_runs_the_stages_in_order(env):
    env.installed()
    result = env.go()
    assert result["status"] == "done" and result["verdict"] == "pass", result
    assert env.names() == ["ftgs_env_check.py", "render_video.py", "export_init.py", "flatten_rgba.py",
                           "train", "bench", "eval", "blank_psnr.py"]
    summary = json.loads((env.out / "summary.json").read_text())
    assert summary["verdict"] == "pass" and summary["reasons"] == []
    assert summary["psnr_test"] == 24.0 and summary["psnr_blank"] == 12.0
    assert summary["ms_per_step"] == 212.5 and summary["ms_per_step_source"] == "ftgs-bench"
    assert summary["n_gaussians"] == 123456 and summary["gpu"] == "FAKE 4060"
    assert summary["projected_30k_steps_h"] == pytest.approx(212.5 * 30000 / 3.6e6, abs=0.01)
    bench = json.loads((env.out / "bench.json").read_text())
    assert bench["ms_per_step"] == 212.5 and bench["train_ms_per_step"] is not None
    assert (env.out / "metrics.json").is_file() and (env.out / "train_log.jsonl").is_file()
    assert (env.out / "logs" / "train.log").is_file()
    assert not (env.run / "splat" / "work" / "splat4d-probe").exists()  # scratch dropped after a pass


def test_the_render_and_train_arguments_follow_the_spec(env):
    env.installed()
    env.go(cams=16, res=512, iterations=2000)
    calls = {c.get("script") or c["args"][0]: c["args"] for c in env.log()}
    r = calls["render_video.py"]
    assert r[r.index("--frames") + 1] == "mid:12" and r[r.index("--cams") + 1] == "16"
    assert r[r.index("--res") + 1] == "512" and r[r.index("--layer") + 1] == "fg" and "--resume" in r
    assert "--cpu" not in r
    init = calls["export_init.py"]
    assert init[init.index("--per-frame") + 1] == "2000" and init[init.index("--frame-step") + 1] == "1"
    train = calls["train"]
    assert "--init" in train and train[train.index("--checkpoint-every") + 1] == "500"
    cfg = json.loads(Path(train[train.index("--config") + 1]).read_text()) if Path(train[train.index("--config") + 1]).exists() else None
    assert cfg is None  # the work dir is gone after a pass; the config content is checked in the next test


def test_train_config_overrides_iterations_and_background(env):
    job = sp.ProbeJob(env.run, sp.ProbeParams(iterations=1234, bg="0,0,1", per_frame=777), None, lambda m: None)
    cfg = job.train_config()
    assert cfg["optim"]["iterations"] == 1234 and cfg["background"] == [0.0, 0.0, 1.0] and cfg["init"]["points_per_frame"] == 777
    assert cfg["growth"]["n_max"] == 800000  # the rest of the otter config is untouched


def test_a_finished_probe_is_up_to_date_and_a_changed_input_reruns_from_what_it_changes(env):
    env.installed()
    env.go()
    env.reset()
    again = env.go()
    assert again["status"] == "up-to-date" and again["verdict"] == "pass" and env.log() == []
    env.go(iterations=3000)
    # the scratch was dropped after the pass, so the train stage pulls its inputs back in; the env check is not repeated
    assert env.names() == ["render_video.py", "export_init.py", "flatten_rgba.py", "train", "bench", "eval", "blank_psnr.py"]
    cfg_args = [c["args"] for c in env.log() if c.get("args") and c["args"][0] == "train"][0]
    assert "--resume" not in cfg_args


def test_a_killed_training_resumes_from_its_checkpoint_without_rendering_again(env):
    env.installed()
    import os
    os.environ["FAKE_TRAIN"] = "crash"
    try:
        with pytest.raises(splat.StageError) as exc:
            env.go()
    finally:
        del os.environ["FAKE_TRAIN"]
    assert exc.value.stage == "train"
    status = json.loads((env.out / "status.json").read_text())
    assert status["stage"] == "failed" and status["failed_stage"] == "train"
    env.reset()
    result = env.go()
    assert result["verdict"] == "pass"
    assert env.names() == ["train", "bench", "eval", "blank_psnr.py"]  # render, init and flatten were kept
    train = [c["args"] for c in env.log() if c.get("args") and c["args"][0] == "train"][0]
    assert "--resume" in train


def test_force_is_one_shot_per_job_id(env, monkeypatch):
    env.installed()
    monkeypatch.setenv(splat.JOB_ID_ENV, "j-1")
    env.go(force=True)
    env.reset()
    assert env.go(force=True)["status"] == "up-to-date"  # the same job id (a requeue) does not start over
    monkeypatch.setenv(splat.JOB_ID_ENV, "j-2")
    assert env.go(force=True)["status"] == "done"


# --- the on-demand install -------------------------------------------------------------------------------------------

def test_the_first_run_installs_the_tool_and_later_runs_do_not(env):
    assert ftgs_tool.installed_info() is None
    env.go()
    assert len(env.installs) == 1 and env.installs[0].endswith("install.log")
    assert ftgs_tool.installed_info()["openftgs"] == "0.1.0"
    env.go(iterations=2500)
    assert len(env.installs) == 1


def test_a_failed_install_fails_the_job_at_the_install_stage(env, monkeypatch):
    def boom(progress, log_path, root=None, **kw):
        raise splat.StageError("install", "install: winget exit 1; log: x")
    monkeypatch.setattr(ftgs_tool, "ensure_installed", boom)
    with pytest.raises(splat.StageError):
        env.go()
    status = json.loads((env.out / "status.json").read_text())
    assert status["failed_stage"] == "install" and "winget" in status["error"]
    assert env.log() == []


def test_missing_prerequisites_end_the_job_at_once_with_a_blocked_verdict_and_the_command(env, monkeypatch):
    message = ftgs_tool.prereq_message({"missing": ["CUDA toolkit 12.8 or newer (nvcc)"], "command": 'powershell -File "install-ftgs-prereqs.ps1"'})

    def blocked(progress, log_path, root=None, **kw):
        raise ftgs_tool.PrereqsMissing(message, {"ok": False})
    monkeypatch.setattr(ftgs_tool, "ensure_installed", blocked)
    result = env.go()
    assert result["status"] == "done" and result["verdict"] == "blocked"
    assert result["failure"]["stage"] == "install" and result["failure"]["kind"] == "prereqs-missing"
    summary = json.loads((env.out / "summary.json").read_text())
    assert summary["verdict"] == "blocked" and 'install-ftgs-prereqs.ps1' in summary["failure"]["error"]
    assert "Run as administrator" in summary["failure"]["error"]
    status = json.loads((env.out / "status.json").read_text())
    assert status["stage"] == "done" and status["verdict"] == "blocked"
    assert env.log() == []  # no Blender, no trainer: it stopped before any of the hours of work
    # after a person ran the prerequisites script, the same probe goes on and passes
    monkeypatch.setattr(ftgs_tool, "ensure_installed", lambda progress, log_path, root=None, **kw: env.installed() or ftgs_tool.installed_info(root))
    assert env.go()["verdict"] == "pass"


def test_a_gsplat_compile_failure_during_the_install_is_the_probes_fail_verdict(env, monkeypatch):
    def failing(progress, log_path, root=None, **kw):
        raise ftgs_tool.BuildFailed("cl.exe: fatal error C1083: cannot open include file 'cuda_runtime.h'")
    monkeypatch.setattr(ftgs_tool, "ensure_installed", failing)
    result = env.go()
    assert result["verdict"] == "fail" and result["failure"]["stage"] == "env" and result["failure"]["kind"] == "gsplat-build"
    assert "C1083" in json.loads((env.out / "summary.json").read_text())["failure"]["error"]
    assert env.log() == []


def test_reinstall_rebuilds_an_installed_tool_once_per_job_id(env, monkeypatch):
    env.installed()
    monkeypatch.setenv(splat.JOB_ID_ENV, "j-7")
    env.go(reinstall=True)
    assert len(env.installs) == 1 and env.install_kwargs[0] == {"reinstall": True}
    env.go(reinstall=True)  # the same queued job resumed (preempted, restarted): it does not rebuild again
    assert len(env.installs) == 1
    monkeypatch.setenv(splat.JOB_ID_ENV, "j-8")
    env.go(reinstall=True)
    assert len(env.installs) == 2


def test_the_env_stage_records_which_toolchain_it_built_with(env):
    env.installed()
    result = env.go()
    assert result["verdict"] == "pass"
    status = json.loads((env.out / "status.json").read_text())
    assert set(status["stages"]["env"]["info"]["toolchain"]) == {"cuda_home", "msvc", "ext_dir", "notes"}


# --- outcomes of the probe itself ------------------------------------------------------------------------------------

def test_a_gsplat_build_failure_is_a_fail_verdict_with_the_compiler_error(env, monkeypatch):
    env.installed()
    monkeypatch.setenv("FAKE_ENV_FAIL", "1")
    result = env.go()
    assert result["verdict"] == "fail" and result["failure"]["stage"] == "env" and result["failure"]["kind"] == "gsplat-build"
    summary = json.loads((env.out / "summary.json").read_text())
    assert "error C1083" in summary["failure"]["error"] and "cuda_runtime.h" in summary["failure"]["error"]
    assert env.names() == ["ftgs_env_check.py"]  # no hours of rendering before the toolchain is known to work
    monkeypatch.delenv("FAKE_ENV_FAIL")  # fixed toolchain: the next run goes on from the env stage
    assert env.go()["verdict"] == "pass"


def test_out_of_memory_is_a_fail_verdict_and_keeps_the_scratch(env, monkeypatch):
    env.installed()
    monkeypatch.setenv("FAKE_TRAIN", "oom")
    result = env.go()
    assert result["verdict"] == "fail" and result["failure"]["kind"] == "oom"
    assert (env.run / "splat" / "work" / "splat4d-probe" / "video" / "scene_rgb.json").is_file()
    assert json.loads((env.out / "status.json").read_text())["stage"] == "done"


def test_a_scene_where_nothing_moves_is_not_a_failure(env, monkeypatch):
    env.installed()
    monkeypatch.setenv("FAKE_NO_MOTION", "1")
    result = env.go()
    assert result["verdict"] == "no-motion"
    assert env.names() == ["ftgs_env_check.py", "render_video.py"]


def test_a_psnr_that_is_not_clearly_above_a_blank_image_fails(env, monkeypatch):
    env.installed()
    monkeypatch.setenv("FAKE_PSNR", "13.5")  # blank is 12.0 and the margin 3 dB
    result = env.go()
    assert result["verdict"] == "fail" and "not 3 dB above" in result["reasons"][0]
    env.reset()
    assert env.go(psnr_margin_db=1.0)["verdict"] == "pass"  # a report-only change retrains nothing
    assert env.log() == []


def test_a_failing_bench_falls_back_to_the_training_time(env, monkeypatch):
    env.installed()
    monkeypatch.setenv("FAKE_BENCH", "fail")
    result = env.go()
    assert result["verdict"] == "pass"
    bench = json.loads((env.out / "bench.json").read_text())
    assert bench["ms_per_step_source"] == "train-wall" and bench["ftgs_bench"]["ok"] is False
    assert "bench boom" in bench["ftgs_bench"]["error"]


def test_preconditions(env):
    (env.run / "scene.blend").unlink()
    with pytest.raises(RuntimeError, match="no scene.blend"):
        env.go()


# --- the pure parts ----------------------------------------------------------------------------------------------------

def test_ms_per_step_reads_the_bench_by_key_name():
    doc = {"cases": [{"figures": {"forward_s": 0.01, "iteration_s": 0.25}}]}
    assert sp.ms_per_step_from_bench(doc) == (250.0, "0.figures.iteration_s")
    assert sp.ms_per_step_from_bench({"cases": [{"figures": {"mean_iteration_s": 0.5}}]})[0] == 500.0
    assert sp.ms_per_step_from_bench({"cases": [{"figures": {"forward_s": 0.01}}]}) == (None, None)
    assert sp.ms_per_step_from_bench(None) == (None, None)
    assert sp.ms_per_step_from_bench({"cases": [{"figures": {"iteration_s": True}}]}) == (None, None)


def test_psnr_is_found_in_the_metrics_layouts_ftgs_may_write():
    assert sp.psnr_from_metrics({"scene": {"psnr": 24.5, "ssim1": 0.9}}) == 24.5
    assert sp.psnr_from_metrics({"per_image": [{"psnr": 10.0}], "mean": {"psnr": 22.0}}) == 22.0
    assert sp.psnr_from_metrics({"scene": {"psnr": {"mean": 21.0}}}) == 21.0
    assert sp.psnr_from_metrics({"psnr": 19.0}) == 19.0
    assert sp.psnr_from_metrics({"psnr": None}) is None and sp.psnr_from_metrics({}) is None


def test_the_pass_rule():
    ok = dict(train_ok=True, ms_per_step=200.0, vram_peak_mb=5000, psnr_test=24.0, psnr_blank=12.0, margin_db=3.0)
    assert sp.evaluate_probe(**ok) == ("pass", [])
    assert sp.evaluate_probe(**{**ok, "train_ok": False})[0] == "fail"
    assert "ms-per-step" in sp.evaluate_probe(**{**ok, "ms_per_step": None})[1][0]
    assert "VRAM" in sp.evaluate_probe(**{**ok, "vram_peak_mb": None})[1][0]
    assert "baseline" in sp.evaluate_probe(**{**ok, "psnr_blank": None})[1][0]
    assert "no test PSNR" in sp.evaluate_probe(**{**ok, "psnr_test": None})[1][0]
    verdict, reasons = sp.evaluate_probe(**{**ok, "psnr_test": 14.9})
    assert verdict == "fail" and "14.90" in reasons[0]
    assert sp.evaluate_probe(**{**ok, "psnr_test": 15.0})[0] == "pass"  # exactly the margin passes


def test_train_failures_are_classified():
    assert sp.classify_train_failure("train: exit 2: x", "torch.OutOfMemoryError: CUDA out of memory") == "oom"
    assert sp.classify_train_failure("train: exit 2: out of memory", "") == "oom"
    assert sp.classify_train_failure("train: exit 3: FloatingPointError", "") == "diverged"
    assert sp.classify_train_failure("train: exit 1: KeyError", "Traceback") is None


def test_expected_images_counts_the_render():
    assert sp.expected_images(sp.ProbeParams()) == 12 * (16 + 1 + 1)
    assert sp.expected_images(sp.ProbeParams(frames="41-52", cams=8, heldout=2)) == 12 * 11
    assert sp.expected_images(sp.ProbeParams(frames="")) is None


def test_last_jsonl_row(tmp_path):
    p = tmp_path / "l.jsonl"
    p.write_text('{"iteration": 1}\n{"iteration": 2, "N": 5}\n\n', encoding="utf-8")
    assert sp.last_jsonl_row(p)["N"] == 5
    assert sp.last_jsonl_row(tmp_path / "none") is None


def test_params_are_validated_by_the_job_registry():
    spec = jobs.JOBS["splat-4d-probe"]
    assert spec.requires == ("blender", "ftgs") and spec.job_class == "maintenance" and spec.lane == "blender"
    assert jobs.normalize_params(spec, {})["iterations"] == 2000
    with pytest.raises(ValueError):
        jobs.normalize_params(spec, {"iterations": 5})
    with pytest.raises(ValueError):
        jobs.normalize_params(spec, {"nope": 1})
