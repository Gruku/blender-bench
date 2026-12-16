"""User intent: the runner console runs an eval's post-steps (bake, orbit, GLB optimize) as child
jobs after the eval (runner-workhorse-007); these tests pin the harness side of that seam:
run_once can defer them, deferred_post_jobs says which ones a run needs, the child jobs record
themselves in metrics.json like the inline steps, and job_worker runs one job in a process.
"""
import json
import subprocess
import sys
import types
from pathlib import Path
from types import SimpleNamespace

from blenderbench import jobs, job_worker
from blenderbench.material_preview import MaterialPreviewResult
from blenderbench.protocol import DEFERRED_POST_STEPS, deferred_post_jobs, run_once, splat_chain_wanted
from blenderbench.protocol import run_once_oneshot
from blenderbench.outputs import TaskOutputs, outputs_for

from tests.test_oneshot_protocol import _CONTESTANT, _config, _cube_completion, _ok_runner, _task
from tests.test_protocol import FakeBlender, _fixtures, _two_turn_provider, fake_session_factory


def _must_not_run(*_a, **_k):
    raise AssertionError("a deferred post-step ran inline")


async def test_run_once_defers_orbit_and_optimize(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    run_dir = await run_once(
        task, contestant, config, _two_turn_provider(),
        blender_cls=FakeBlender, session_factory=fake_session_factory, orbit_generator=_must_not_run,
        glb_optimizer=_must_not_run, defer_post_steps=True)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "ok"
    assert "material_preview" not in metrics["capture"]
    assert "orbit" not in metrics["capture"] and "glb_optimize" not in metrics["capture"]
    (run_dir / "scene.glb").write_bytes(b"glTF")
    assert deferred_post_jobs(run_dir, orbit_enabled=True) == list(DEFERRED_POST_STEPS)
    assert deferred_post_jobs(run_dir, orbit_enabled=False) == ["optimize-glb"]


async def test_oneshot_defers_too(tmp_path):
    rd = await run_once_oneshot(
        _task(), _CONTESTANT, _config(tmp_path), _cube_completion(),
        subprocess_runner=_ok_runner(),
        orbit_generator=_must_not_run, glb_optimizer=_must_not_run, defer_post_steps=True)
    metrics = json.loads((rd / "metrics.json").read_text())
    assert metrics["status"] == "ok" and "material_preview" not in metrics["capture"]
    assert deferred_post_jobs(rd, orbit_enabled=True)[:1] == ["orbit-video"]


def test_deferred_post_jobs_follow_the_inline_conditions(tmp_path):
    def run(status, mode="full", glb=True):
        d = tmp_path / f"{status}-{mode}"
        d.mkdir()
        (d / "metrics.json").write_text(json.dumps({"status": status, "mode": mode}))
        if glb:
            (d / "scene.glb").write_bytes(b"x")
        return d

    assert deferred_post_jobs(run("model_error"), True) == list(DEFERRED_POST_STEPS)  # salvaged
    assert deferred_post_jobs(run("crash"), True) == []
    # One-shot: orbit only when ok, but the inline optimizer ran for any salvageable run.
    assert deferred_post_jobs(run("model_error", "oneshot"), True) == ["optimize-glb"]
    assert deferred_post_jobs(run("ok", "3d", glb=False), True) == ["orbit-video"]
    assert deferred_post_jobs(tmp_path / "missing", True) == []


def _config_ns(tmp_path):
    return types.SimpleNamespace(blender_exe=Path("blender.exe"), runs_root=tmp_path,
                                 tasks_root=tmp_path, capture=None)


def test_material_preview_child_job_records_capture_metrics(tmp_path, monkeypatch):
    import blenderbench.material_preview as mp
    run = tmp_path / "r1"
    run.mkdir()
    (run / "metrics.json").write_text(json.dumps({"status": "ok", "capture": {"hero": "x"}}))
    monkeypatch.setattr(jobs, "_config", lambda: _config_ns(tmp_path))
    monkeypatch.setattr(mp, "generate_material_preview", lambda p, exe, **kw: MaterialPreviewResult(
        True, "r1", p / "scene.preview.glb", p / "material-preview.json", None, "ok"))
    jobs.run_job("material-preview", run, {"record_metrics": True})
    capture = json.loads((run / "metrics.json").read_text())["capture"]
    assert capture == {"hero": "x", "material_preview": {
        "status": "ok", "glb": "scene.preview.glb", "report": "material-preview.json"}}

    monkeypatch.setattr(mp, "generate_material_preview", lambda p, exe, **kw: MaterialPreviewResult(
        False, "r1", None, None, "blender crashed", "failed"))
    try:
        jobs.run_job("material-preview", run, {"record_metrics": True})
    except RuntimeError as exc:
        assert "blender crashed" in str(exc)
    else:
        raise AssertionError("a failed bake must fail the job")
    capture = json.loads((run / "metrics.json").read_text())["capture"]
    assert capture["material_preview"] == {"status": "failed", "error": "blender crashed"}


def test_job_worker_writes_result_file(tmp_path, monkeypatch):
    run = tmp_path / "r1"
    run.mkdir()
    spec = jobs.JOBS["strip-transcript"]
    monkeypatch.setitem(jobs.JOBS, "strip-transcript", jobs.JobSpec(
        **{**spec.__dict__, "run": lambda d, p, prog: {"stripped": d.name}}))
    result = tmp_path / "out.json"
    assert job_worker.main(["strip-transcript", str(run), "--result", str(result)]) == 0
    assert json.loads(result.read_text()) == {"ok": True, "result": {"stripped": "r1"}}

    def boom(d, p, prog):
        raise RuntimeError("nope")

    monkeypatch.setitem(jobs.JOBS, "strip-transcript", jobs.JobSpec(**{**spec.__dict__, "run": boom}))
    assert job_worker.main(["strip-transcript", str(run), "--result", str(result)]) == 1
    assert json.loads(result.read_text()) == {"ok": False, "error": "RuntimeError: nope"}


def test_job_worker_runs_as_a_module(tmp_path):
    # Real process, real registry: strip-transcript on a run without a transcript.
    run = tmp_path / "r1"
    run.mkdir()
    result = tmp_path / "out.json"
    proc = subprocess.run(
        [sys.executable, "-m", "blenderbench.job_worker", "strip-transcript", str(run),
         "--result", str(result), "--params", "{}"], capture_output=True, text=True, timeout=120)
    outcome = json.loads(result.read_text())
    assert proc.returncode == (0 if outcome["ok"] else 1), proc.stderr


def _orbit_env(tmp_path, monkeypatch, result):
    import blenderbench.orbit_video as ov
    from blenderbench.config import CaptureSettings
    cfg = _config_ns(tmp_path)
    cfg.capture = CaptureSettings()
    monkeypatch.setattr(jobs, "_config", lambda: cfg)
    monkeypatch.setattr(ov, "render_orbit_video", lambda *a, **k: result)


def _failed_orbit():
    from blenderbench.orbit_video import OrbitVideoResult
    return OrbitVideoResult(status="failed", run_id="r1", error="EEVEE exploded")


def test_orbit_child_job_records_a_failure_like_the_inline_step(tmp_path, monkeypatch):
    run = tmp_path / "r1"
    run.mkdir()
    (run / "metrics.json").write_text(json.dumps({"status": "ok", "mode": "full"}))
    _orbit_env(tmp_path, monkeypatch, _failed_orbit())
    try:
        jobs.run_job("orbit-video", run, {"record_metrics": True})
    except RuntimeError:
        pass
    orbit = json.loads((run / "metrics.json").read_text())["capture"]["orbit"]
    assert orbit["status"] == "failed" and "EEVEE" in orbit["error"]

    # A failed re-render never hides a good orbit that is still on disk.
    (run / "renders").mkdir()
    (run / "renders" / "orbit.webm").write_bytes(b"webm")
    (run / "metrics.json").write_text(json.dumps(
        {"status": "ok", "capture": {"orbit": {"status": "ok", "video": "renders/orbit.webm"}}}))
    try:
        jobs.run_job("orbit-video", run, {"record_metrics": True})
    except RuntimeError:
        pass
    assert json.loads((run / "metrics.json").read_text())["capture"]["orbit"]["status"] == "ok"
    # The CLI path (no record_metrics) keeps leaving metrics alone on failure.
    (run / "metrics.json").write_text(json.dumps({"status": "ok"}))
    try:
        jobs.run_job("orbit-video", run, {})
    except RuntimeError:
        pass
    assert "capture" not in json.loads((run / "metrics.json").read_text())


def test_jobs_leave_metrics_of_a_runner_synced_run_alone(tmp_path, monkeypatch):
    import blenderbench.glb_optimize as go
    import blenderbench.material_preview as mp
    run = tmp_path / "r1"
    run.mkdir()
    original = json.dumps({"status": "ok", "capture": {}})
    (run / "metrics.json").write_text(original)
    (tmp_path / ".sync").mkdir()
    (tmp_path / ".sync" / "r1.json").write_text("{}")  # pulled from a runner by run sync
    assert not jobs.owns_metrics(run)
    monkeypatch.setattr(jobs, "_config", lambda: _config_ns(tmp_path))
    monkeypatch.setattr(mp, "generate_material_preview", lambda p, exe, **kw: MaterialPreviewResult(
        True, "r1", p / "scene.preview.glb", p / "material-preview.json", None, "ok"))
    monkeypatch.setattr(go, "optimize_run_safe", lambda r, **kw: types.SimpleNamespace(
        status="optimized", outputs={"scene.web.glb": 1}, error=None))
    out = jobs.run_job("material-preview", run, {"record_metrics": True})
    assert "not recorded" in out["metrics"]
    assert jobs.run_job("optimize-glb", run, {"record_metrics": True})["status"] == "optimized"
    assert (run / "metrics.json").read_text() == original
    (tmp_path / ".sync" / "r1.json").unlink()  # a run this machine produced: recorded
    jobs.run_job("optimize-glb", run, {"record_metrics": True})
    assert json.loads((run / "metrics.json").read_text())["capture"]["glb_optimize"]["status"] == "optimized"


def test_splat_chain_wanted_only_for_ok_scene_runs_with_a_real_hero_and_no_finished_splat(tmp_path):
    def run(name, status="ok", hero_stats=None, splat_stage=None):
        d = tmp_path / name
        (d / "renders").mkdir(parents=True)
        (d / "metrics.json").write_text(json.dumps({"status": status}))
        if hero_stats is not None:
            (d / "renders" / "capture_result.json").write_text(json.dumps({"hero_stats": hero_stats}))
        if splat_stage:
            (d / "splat").mkdir()
            (d / "splat" / "status.json").write_text(json.dumps({"stage": splat_stage}))
        return d

    good = {"mean": 0.4, "stddev": 0.2, "min": 0.0, "max": 1.0}
    blank = {"mean": 0.0, "stddev": 0.0, "min": 0.0, "max": 0.0}
    scene, glb = outputs_for(SimpleNamespace(deliverable="scene")), outputs_for(SimpleNamespace(deliverable="glb"))
    assert splat_chain_wanted(run("ok"), scene)
    assert splat_chain_wanted(run("ok-hero", hero_stats=good), scene)
    assert splat_chain_wanted(run("ok2"), glb)  # 2026-11-30: glb tasks get a splat too (an extra view)
    assert not splat_chain_wanted(run("ok3"), TaskOutputs(video=False, glb=False, export_collection=None, splat=False))
    assert not splat_chain_wanted(run("failed", status="model_error"), scene)
    assert not splat_chain_wanted(run("blank", hero_stats=blank), scene)
    assert not splat_chain_wanted(run("blankglb", hero_stats=blank), glb)  # the hero-not-blank rule holds for glb tasks
    assert not splat_chain_wanted(run("done", splat_stage="done"), scene)
    assert not splat_chain_wanted(run("blankstage", splat_stage="blank"), scene)
    assert splat_chain_wanted(run("failedsplat", splat_stage="failed"), scene)  # a retry is allowed
    assert not splat_chain_wanted(tmp_path / "missing", scene)
