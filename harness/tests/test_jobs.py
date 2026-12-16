"""User intent: pin the harness job registry (dispatch, params validation, CLI == registry) so a
`bench <cmd>` and a queued runner job can never diverge. No real Blender.
"""
import json
import types
from pathlib import Path

import pytest

from blenderbench import cli, jobs


def test_registry_lists_expected_types():
    assert set(jobs.JOBS) == {"rerender", "material-preview", "orbit-video",
                              "camera-sidecar", "strip-transcript", "optimize-glb", "splat", "splat-upgrade", "splat-bench",
                              "splat-4d-probe", "splat-4d"}
    for spec in jobs.JOBS.values():
        assert spec.job_class in ("post", "maintenance") and spec.lane in ("blender", "cpu")


def test_normalize_defaults_types_and_choices():
    spec = jobs.JOBS["orbit-video"]
    out = jobs.normalize_params(spec, {"frames": 8})
    assert out["frames"] == 8 and out["fps"] is None and out["neutral_lighting"] == "auto"
    assert jobs.normalize_params(jobs.JOBS["rerender"], {"timeout": 50})["timeout"] == 50.0
    with pytest.raises(ValueError, match="unknown params"):
        jobs.normalize_params(spec, {"bogus": 1})
    with pytest.raises(ValueError, match="must be int"):
        jobs.normalize_params(spec, {"frames": True})
    with pytest.raises(ValueError, match="one of"):
        jobs.normalize_params(spec, {"neutral_lighting": "maybe"})
    with pytest.raises(ValueError, match="must be bool"):
        jobs.normalize_params(jobs.JOBS["camera-sidecar"], {"force": 1})


def test_run_job_unknown_type(tmp_path):
    with pytest.raises(KeyError):
        jobs.run_job("nope", tmp_path)


def test_run_job_dispatches_with_validated_params(tmp_path, monkeypatch):
    seen = {}
    spec = jobs.JOBS["camera-sidecar"]
    monkeypatch.setitem(jobs.JOBS, "camera-sidecar", jobs.JobSpec(
        **{**spec.__dict__, "run": lambda d, p, prog: seen.update(d=d, p=p) or {"ok": 1}}))
    assert jobs.run_job("camera-sidecar", tmp_path, {}) == {"ok": 1}
    assert seen == {"d": tmp_path, "p": {"force": False}}


def _fake_config(tmp_path):
    return types.SimpleNamespace(blender_exe=Path("blender.exe"), runs_root=tmp_path,
                                 tasks_root=tmp_path, capture=None)


def test_material_preview_cli_equals_registry(tmp_path, monkeypatch, capsys):
    run = tmp_path / "r1"
    run.mkdir()
    calls = []

    import blenderbench.material_preview as mp

    def fake(run_path, exe, *, resolution, timeout_s):
        calls.append((run_path.name, resolution, timeout_s))
        return mp.MaterialPreviewResult(True, "r1", run_path / "scene.preview.glb",
                                        run_path / "material-preview.json", None, "ok")

    monkeypatch.setattr(mp, "generate_material_preview", fake)
    monkeypatch.setattr(jobs, "_config", lambda: _fake_config(tmp_path))
    monkeypatch.setattr(cli, "load_config", lambda p: _fake_config(tmp_path))
    direct = jobs.run_job("material-preview", run, {"resolution": 256, "timeout": 90})
    rc = cli.main(["material-preview", "--run", "r1", "--resolution", "256", "--timeout", "90"])
    assert rc == 0 and calls[0] == calls[1] == ("r1", 256, 90.0)
    assert direct["output"] in capsys.readouterr().out


def test_failure_raises_and_cli_exits_nonzero(tmp_path, monkeypatch):
    import blenderbench.material_preview as mp
    (tmp_path / "r1").mkdir()
    monkeypatch.setattr(mp, "generate_material_preview",
                        lambda *a, **k: mp.MaterialPreviewResult(False, "r1", error="boom"))
    monkeypatch.setattr(jobs, "_config", lambda: _fake_config(tmp_path))
    monkeypatch.setattr(cli, "load_config", lambda p: _fake_config(tmp_path))
    with pytest.raises(RuntimeError, match="boom"):
        jobs.run_job("material-preview", tmp_path / "r1")
    assert cli.main(["material-preview", "--run", "r1"]) == 1


def test_strip_transcript_registry(tmp_path, monkeypatch):
    import blenderbench.artifacts as art
    monkeypatch.setattr(art, "strip_transcript", lambda d: (100, 10))
    assert jobs.run_job("strip-transcript", tmp_path) == {"bytes_before": 100, "bytes_after": 10}


def test_orbit_patches_metrics_atomically(tmp_path, monkeypatch):
    import blenderbench.orbit_video as ov
    (tmp_path / "metrics.json").write_text(json.dumps({"task": "t", "mode": "3d"}))

    class R:
        status = "ok"; video = tmp_path / "o.webm"; frames_rendered = 3; camera = "c"; report = "r"
        error = None
        def to_metrics(self): return {"video": "renders/orbit.webm"}

    seen = {}
    def fake(run, exe, settings, *, neutral_lighting, final_frame, timeout_s):
        seen.update(neutral=neutral_lighting, settings=settings)
        return R()
    monkeypatch.setattr(ov, "render_orbit_video", fake)
    cfg = _fake_config(tmp_path)
    from blenderbench.config import CaptureSettings
    cfg.capture = CaptureSettings()
    monkeypatch.setattr(jobs, "_config", lambda: cfg)
    out = jobs.run_job("orbit-video", tmp_path, {"frames": 4})
    assert out["frames"] == 3 and seen["neutral"] is True and seen["settings"].orbit_frames == 4
    assert json.loads((tmp_path / "metrics.json").read_text())["capture"]["orbit"]["video"]
    assert not (tmp_path / "metrics.json.orbit-tmp").exists()


def test_material_preview_error_names_real_cause_not_trailing_warning(tmp_path, monkeypatch):
    import subprocess
    import blenderbench.material_preview as mp
    run = tmp_path / "r1"
    run.mkdir()
    (run / "scene.blend").write_bytes(b"b")
    exe = tmp_path / "blender.exe"
    exe.write_bytes(b"")

    def fake_run(cmd, **kw):
        report = Path(cmd[cmd.index("--report") + 1])
        report.write_text(json.dumps({"status": "failed", "errors": [
            {"error": "preview GLB contains no textures"}],
            "skipped": [{"material": "Timber", "reason": "not assigned to any mesh faces"}]}))
        return subprocess.CompletedProcess(cmd, 1, "", "x.py:89: DeprecationWarning: use_nodes\n  if not m.use_nodes:")

    monkeypatch.setattr(mp.subprocess, "run", fake_run)
    res = mp.generate_material_preview(run, exe)
    assert not res.ok and "no textures" in res.error and "Timber" in res.error
    assert "DeprecationWarning" not in res.error


def test_error_summary_prefers_error_line_over_deprecation_tail():
    from blenderbench.material_preview import error_summary
    text = ("a.py:1: DeprecationWarning: old\n  if x:\nTraceback (most recent call last):\n"
            "RuntimeError: boom\na.py:89: DeprecationWarning: tail\n  if y:")
    assert error_summary(text) == "RuntimeError: boom"
    assert error_summary("a.py:9: DeprecationWarning: x\n  if y:\n[material-preview] done: failed") \
        == "[material-preview] done: failed"


def test_error_summary_never_returns_banner_or_bare_traceback_header():
    from blenderbench.material_preview import error_summary
    banner = "Blender 5.3.0 (hash 02f0899d78e3 built 2026-11-10 01:33:43)"
    assert error_summary(banner + "\n" + "Blender quit") == "Blender failed with no usable output"
    text = ("Traceback (most recent call last):\n  File x.py, line 3, in f\n    g()\n"
            "KeyError: 'm'\n" + banner)
    assert error_summary(text) == "KeyError: 'm'"


def test_timeout_params_are_bounded():
    spec = jobs.JOBS["rerender"]
    assert jobs.normalize_params(spec, {"timeout": 10})["timeout"] == 10.0
    for bad in (1, 14401, -5):
        with pytest.raises(ValueError, match="between"):
            jobs.normalize_params(spec, {"timeout": bad})
    with pytest.raises(ValueError, match="between"):
        jobs.normalize_params(jobs.JOBS["orbit-video"], {"timeout": 0})


def test_config_honours_bench_repo_root_then_explicit_path(tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(jobs, "load_config", lambda p: seen.append(Path(p)) or "cfg")
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    assert jobs._config() == "cfg" and seen[-1] == tmp_path / "harness" / "config.toml"
    monkeypatch.delenv("BENCH_REPO_ROOT")
    jobs._config()
    assert seen[-1] == jobs.DEFAULT_CONFIG
    spec = jobs.JOBS["strip-transcript"]
    monkeypatch.setitem(jobs.JOBS, "strip-transcript", jobs.JobSpec(
        **{**spec.__dict__, "run": lambda d, p, prog: {"cfg": str(jobs._config())}}))
    jobs.run_job("strip-transcript", tmp_path, config_path="x.toml")
    assert seen[-1] == Path("x.toml")
    jobs._config()  # context var reset after the job: no process-global leak
    assert seen[-1] == jobs.DEFAULT_CONFIG


def _glb_stub(monkeypatch, status="optimized"):
    from blenderbench import glb_optimize
    monkeypatch.setattr(glb_optimize, "optimize_run_safe", lambda run, force=False:
                        glb_optimize.OptimizeResult(run.name, status, {"scene.web.glb": 1}))


def test_optimize_glb_cli_path_never_touches_metrics(tmp_path, monkeypatch):
    run = tmp_path / "r1"
    run.mkdir()
    raw = b'{"task": "t",\n  "z": 1}'
    (run / "metrics.json").write_bytes(raw)
    _glb_stub(monkeypatch)
    out = jobs.run_job("optimize-glb", run, {})
    assert out["status"] == "optimized" and (run / "metrics.json").read_bytes() == raw


def test_optimize_glb_cli_command_leaves_metrics_byte_identical(tmp_path, monkeypatch):
    root = tmp_path / "runs"
    run = root / "r1"
    run.mkdir(parents=True)
    raw = b'{"task": "t"}'
    (run / "metrics.json").write_bytes(raw)
    _glb_stub(monkeypatch)
    monkeypatch.setattr(cli, "load_config", lambda p: _fake_config(root))
    assert cli.main(["optimize-glb", "--run", "r1"]) == 0
    assert (run / "metrics.json").read_bytes() == raw


def test_optimize_glb_queued_path_records_metrics(tmp_path, monkeypatch):
    run = tmp_path / "r1"
    run.mkdir()
    (run / "metrics.json").write_text('{"task": "t"}')
    _glb_stub(monkeypatch)
    jobs.run_job("optimize-glb", run, {"record_metrics": True})
    assert json.loads((run / "metrics.json").read_text())["capture"]["glb_optimize"]["status"] == "optimized"


def test_camera_sidecar_cli_runs_jobs_in_parallel(tmp_path, monkeypatch, capsys):
    import threading
    import blenderbench.camera_sidecar_backfill as cs
    for n in ("a", "b"):
        (tmp_path / n).mkdir()
    barrier = threading.Barrier(2, timeout=5)  # only passes if two run at once

    def fake(run_path, exe, force=False, **k):
        barrier.wait()
        return cs.SidecarResult(run_path.name, "written", "model")

    monkeypatch.setattr(cs, "backfill_run", fake)
    monkeypatch.setattr(jobs, "_config", lambda: _fake_config(tmp_path))
    monkeypatch.setattr(cli, "load_config", lambda p: _fake_config(tmp_path))
    assert cli.main(["camera-sidecar", "--jobs", "2"]) == 0
    assert "'written:model': 2" in capsys.readouterr().out


def test_rerender_cli_goes_through_run_job(tmp_path, monkeypatch, capsys):
    run = tmp_path / "r1"
    run.mkdir()
    (run / "scene.blend").write_bytes(b"b")
    (run / "metrics.json").write_text('{"task": "t"}')
    calls = []
    monkeypatch.setattr(cli.jobs if hasattr(cli, "jobs") else jobs, "run_job",
                        lambda name, path, params, **kw: calls.append((name, path.name, params))
                        or {"run_id": path.name, "orbit_dropped": True})
    monkeypatch.setattr(cli, "load_config", lambda p: _fake_config(tmp_path))
    assert cli.main(["rerender", "--run", "r1", "--timeout", "99"]) == 0
    assert calls == [("rerender", "r1", {"timeout": 99.0})]
    assert "orbit video dropped" in capsys.readouterr().out


def test_orbit_cli_prints_task_warning_before_render(tmp_path, monkeypatch, capsys):
    import blenderbench.orbit_video as ov
    (tmp_path / "r1").mkdir()
    (tmp_path / "r1" / "metrics.json").write_text('{"task": "missing-task"}')
    order = []

    class R:
        status = "ok"; video = "v"; frames_rendered = 1; camera = "c"; report = "r"; error = None
        def to_metrics(self): return {"video": "v"}

    def fake_render(*a, **k):
        order.append("render")
        return R()

    cfg = _fake_config(tmp_path)
    from blenderbench.config import CaptureSettings
    cfg.capture = CaptureSettings()
    monkeypatch.setattr(ov, "render_orbit_video", fake_render)
    monkeypatch.setattr(jobs, "_config", lambda: cfg)
    monkeypatch.setattr(cli, "load_config", lambda p: cfg)
    monkeypatch.setattr(jobs, "resolve_final_frame", lambda c, m: (None, "task not resolvable"))
    real_print = print
    monkeypatch.setattr("builtins.print", lambda *a, **k: (order.append(a[0]) if a and "warning:" in str(a[0]) else None, real_print(*a, **k)))
    assert cli.main(["orbit-video", "--run", "r1"]) == 0
    assert order.index("warning: task not resolvable") < order.index("render")
