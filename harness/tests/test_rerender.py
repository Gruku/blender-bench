import json
from pathlib import Path
from types import SimpleNamespace

from blenderbench.blender.launcher import OneshotExec
from blenderbench.capture import CaptureSettings
from blenderbench.rerender import rerender_run


def _fixture(tmp_path: Path):
    tasks = tmp_path / "tasks"
    runs = tmp_path / "runs"
    tasks.mkdir()
    runs.mkdir()
    (tasks / "smoke.md").write_text(
        "id: smoke\ntitle: Smoke\ncategory: modeling\ndifficulty: 1\n"
        "capture: stills\ndeliverable: glb\n---\nMake a cube\n", encoding="utf-8")
    run = runs / "smoke__m__r1__now"
    (run / "renders").mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"original-scene")
    (run / "scene.glb").write_bytes(b"old-glb")
    (run / "renders" / "hero.png").write_bytes(b"old-hero")
    (run / "metrics.json").write_text(json.dumps({
        "run_id": run.name,
        "task": "smoke",
        "status": "ok",
        "capture": {"engine": "BLENDER_EEVEE", "resolution": 1024},
    }), encoding="utf-8")
    config = SimpleNamespace(
        blender_exe=Path("blender"),
        tasks_root=tasks,
        capture=CaptureSettings(),
    )
    return run, config


def _write_successful_capture(stage: Path):
    renders = stage / "renders"
    renders.mkdir(parents=True, exist_ok=True)
    (renders / "capture_result.json").write_text(json.dumps({
        "camera": "model",
        "error": None,
        "blender_version": "5.1.0",
        "render_device": "GPU",
        "compute_backend": "OPTIX",
        "render_device_names": ["RTX Test"],
        "device_fallback_reason": None,
    }), encoding="utf-8")
    (renders / "hero.png").write_bytes(b"new-hero")
    for i in range(4):
        (renders / ("turn_%02d.png" % i)).write_bytes(b"turn")
    (stage / "scene.glb").write_bytes(b"new-glb")
    (stage / "lighting.json").write_text("{}", encoding="utf-8")


def test_rerender_replaces_only_validated_capture_and_updates_metrics(
        tmp_path, monkeypatch):
    run, config = _fixture(tmp_path)

    def fake_launch(*args, **kwargs):
        _write_successful_capture(args[3])
        return OneshotExec(returncode=0, timed_out=False)

    monkeypatch.setattr(
        "blenderbench.rerender.run_rerender_subprocess", fake_launch)
    result = rerender_run(run, config, timeout_s=10)

    assert result.ok is True
    assert (run / "scene.blend").read_bytes() == b"original-scene"
    assert (run / "renders" / "hero.png").read_bytes() == b"new-hero"
    assert (run / "scene.glb").read_bytes() == b"new-glb"
    metrics = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["capture"]["engine"] == "CYCLES"
    assert metrics["capture"]["resolution"] == 1536
    assert metrics["capture"]["render_device"] == "GPU"
    assert metrics["capture"]["compute_backend"] == "OPTIX"
    assert metrics["capture"]["source_scene"] == "scene.blend"
    assert metrics["capture"]["rerendered_at"]
    assert metrics["blender_version"] == "5.1.0"


def test_rerender_of_a_scene_task_writes_no_glb_and_never_deletes_the_old_one(tmp_path, monkeypatch):
    run, config = _fixture(tmp_path)
    (config.tasks_root / "smoke.md").write_text(
        "id: smoke\ntitle: Smoke\ncategory: modeling\ndifficulty: 1\n"
        "capture: stills\n---\nMake a cube\n", encoding="utf-8")  # no deliverable = scene
    seen = {}

    def fake_launch(*args, **kwargs):
        seen.update(kwargs)
        _write_successful_capture(args[3])
        (args[3] / "scene.glb").unlink()  # a scene capture exports none
        return OneshotExec(returncode=0, timed_out=False)

    monkeypatch.setattr("blenderbench.rerender.run_rerender_subprocess", fake_launch)
    assert rerender_run(run, config, timeout_s=10).ok is True
    assert seen["export_glb"] is False
    assert (run / "renders" / "hero.png").read_bytes() == b"new-hero"
    assert (run / "scene.glb").read_bytes() == b"old-glb"  # removing old scene GLBs is a separate, confirmed step
    assert json.loads((run / "metrics.json").read_text())["capture"]["glb"] is None


def test_failed_rerender_leaves_existing_artifacts_and_metrics_untouched(
        tmp_path, monkeypatch):
    run, config = _fixture(tmp_path)
    before = (run / "metrics.json").read_bytes()

    monkeypatch.setattr(
        "blenderbench.rerender.run_rerender_subprocess",
        lambda *args, **kwargs: OneshotExec(returncode=1, timed_out=False))
    result = rerender_run(run, config, timeout_s=10)

    assert result.ok is False
    assert (run / "renders" / "hero.png").read_bytes() == b"old-hero"
    assert (run / "scene.glb").read_bytes() == b"old-glb"
    assert (run / "metrics.json").read_bytes() == before


def _rerender_with_metrics(tmp_path, monkeypatch, status, errors):
    run, config = _fixture(tmp_path)
    metrics = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
    metrics.update(status=status, errors=errors)
    (run / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")

    def fake_launch(*args, **kwargs):
        _write_successful_capture(args[3])
        return OneshotExec(returncode=0, timed_out=False)

    monkeypatch.setattr(
        "blenderbench.rerender.run_rerender_subprocess", fake_launch)
    assert rerender_run(run, config, timeout_s=10).ok is True
    return json.loads((run / "metrics.json").read_text(encoding="utf-8"))


def test_rerender_promotes_run_whose_only_failure_was_capture_timeout(
        tmp_path, monkeypatch):
    metrics = _rerender_with_metrics(
        tmp_path, monkeypatch, "hang", ["capture timed out"])
    assert metrics["status"] == "ok"
    assert metrics["errors"] == []
    assert metrics["capture"]["recovered_from"] == "capture timed out"


def test_rerender_keeps_hang_status_when_other_errors_remain(
        tmp_path, monkeypatch):
    metrics = _rerender_with_metrics(
        tmp_path, monkeypatch, "hang",
        ["provider died", "capture timed out"])
    assert metrics["status"] == "hang"
    assert "recovered_from" not in metrics["capture"]
