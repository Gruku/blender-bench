import json
from pathlib import Path

import pytest

from blenderbench import cli


def _write_env(tmp_path: Path) -> Path:
    (tmp_path / "tasks").mkdir()
    (tmp_path / "runs").mkdir()
    (tmp_path / "tasks" / "smoke.md").write_text(
        "id: smoke\ntitle: S\ncategory: modeling\ndifficulty: 1\n"
        "capture: stills\n---\nmake a cube\n", encoding="utf-8")
    (tmp_path / "contestants.yaml").write_text(
        "contestants:\n  - {slug: m, model: prov/m}\n",
        encoding="utf-8")
    cfg = tmp_path / "config.toml"
    cfg.write_text(
        f'blender_exe = "{(tmp_path / "blender.exe").as_posix()}"\n'
        'runs_root = "runs"\ntasks_root = "tasks"\n'
        'mcp_command = ["uvx", "blender-mcp"]\n'
        'tool_call_timeout_s = 5\nlaunch_timeout_s = 1\n', encoding="utf-8")
    return cfg


def test_doctor_reports_missing_blender(tmp_path, capsys, monkeypatch):
    cfg = _write_env(tmp_path)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    code = cli.main(["doctor", "--config", str(cfg)])
    out = capsys.readouterr().out
    assert code == 1
    assert "blender_exe" in out
    assert "OPENROUTER_API_KEY" in out


def test_doctor_passes_when_all_present(tmp_path, capsys, monkeypatch):
    cfg = _write_env(tmp_path)
    (tmp_path / "blender.exe").write_text("")   # exists
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    monkeypatch.setattr(cli.shutil, "which", lambda name: "C:/uvx.exe")
    code = cli.main(["doctor", "--config", str(cfg)])
    assert code == 0


def test_run_requires_api_key(tmp_path, monkeypatch, capsys):
    cfg = _write_env(tmp_path)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    code = cli.main(["run", "--task", "smoke", "--contestant", "m/raw",
                     "--config", str(cfg)])
    assert code == 2
    assert "OPENROUTER_API_KEY" in capsys.readouterr().err


def test_run_unknown_contestant_errors(tmp_path, monkeypatch, capsys):
    cfg = _write_env(tmp_path)
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    code = cli.main(["run", "--task", "smoke", "--contestant", "nope/raw",
                     "--config", str(cfg)])
    assert code == 2
    assert "contestant" in capsys.readouterr().err


def test_run_unknown_task_errors(tmp_path, monkeypatch, capsys):
    cfg = _write_env(tmp_path)
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    code = cli.main(["run", "--task", "does-not-exist", "--contestant", "m/raw",
                     "--config", str(cfg)])
    assert code == 2
    err = capsys.readouterr().err
    assert "error" in err
    assert "Traceback" not in err


def test_run_malformed_config_exits_2(tmp_path, monkeypatch, capsys):
    cfg = tmp_path / "config.toml"
    cfg.write_text("blender_exe = [not toml", encoding="utf-8")
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    code = cli.main(["run", "--task", "smoke", "--contestant", "m/raw",
                     "--config", str(cfg)])
    assert code == 2
    assert "error" in capsys.readouterr().err


def test_run_missing_contestants_file_exits_2(tmp_path, monkeypatch, capsys):
    cfg = _write_env(tmp_path)
    (tmp_path / "contestants.yaml").unlink()
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    code = cli.main(["run", "--task", "smoke", "--contestant", "m/raw",
                     "--config", str(cfg)])
    assert code == 2
    assert "error" in capsys.readouterr().err


def test_run_routes_oneshot_mode(tmp_path, monkeypatch):
    cfg = _write_env(tmp_path)
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    called = {}

    async def fake_oneshot(task, contestant, config, provider, rep=1):
        called["slug"] = contestant.slug
        rd = config.runs_root / "run"
        rd.mkdir(parents=True, exist_ok=True)
        (rd / "metrics.json").write_text(
            '{"status":"ok","done_declared":true,"tool_calls":null,'
            '"cost_usd":0.01}', encoding="utf-8")
        return rd

    def boom_raw(*a, **k):
        raise AssertionError("raw path must not run for a oneshot contestant")

    monkeypatch.setattr(cli, "run_once_oneshot", fake_oneshot)
    monkeypatch.setattr(cli, "run_once", boom_raw)
    code = cli.main(["run", "--task", "smoke", "--contestant", "m",
                     "--mode", "oneshot",
                     "--config", str(cfg)])
    assert code == 0
    assert called["slug"] == "m"


def test_run_defaults_to_full_mode(tmp_path, monkeypatch):
    cfg = _write_env(tmp_path)
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    called = {}

    async def fake_raw(task, contestant, config, provider, rep=1, mode="full"):
        called["slug"] = contestant.slug
        called["mode"] = mode
        rd = config.runs_root / "run"
        rd.mkdir(parents=True, exist_ok=True)
        (rd / "metrics.json").write_text(
            '{"status":"ok","done_declared":true,"tool_calls":1,'
            '"cost_usd":0.01}', encoding="utf-8")
        return rd

    monkeypatch.setattr(cli, "run_once", fake_raw)
    code = cli.main(["run", "--task", "smoke", "--contestant", "m",
                     "--config", str(cfg)])
    assert code == 0
    assert called["slug"] == "m"
    assert called["mode"] == "full"


def test_run_rejects_mode_not_supported_by_task(tmp_path, monkeypatch, capsys):
    cfg = _write_env(tmp_path)
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    called = {"run": False}

    async def fake_raw(*args, **kwargs):
        called["run"] = True

    monkeypatch.setattr(cli, "run_once", fake_raw)
    code = cli.main(["run", "--task", "smoke", "--contestant", "m",
                     "--mode", "3d", "--config", str(cfg)])

    assert code == 2
    assert "does not support mode" in capsys.readouterr().err
    assert called["run"] is False


def test_run_routes_supported_3d_mode(tmp_path, monkeypatch):
    cfg = _write_env(tmp_path)
    (tmp_path / "tasks" / "smoke.md").write_text(
        "id: smoke\ntitle: S\ncategory: modeling\ndifficulty: 1\n"
        "capture: stills\nmodes: [3d]\n---\nmake a cube\n", encoding="utf-8")
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    called = {}

    async def fake_raw(task, contestant, config, provider, rep=1, mode="full"):
        called["mode"] = mode
        rd = config.runs_root / "run-3d"
        rd.mkdir(parents=True, exist_ok=True)
        (rd / "metrics.json").write_text(
            '{"status":"ok","done_declared":true,"tool_calls":1,'
            '"cost_usd":0.01}', encoding="utf-8")
        return rd

    monkeypatch.setattr(cli, "run_once", fake_raw)
    code = cli.main(["run", "--task", "smoke", "--contestant", "m",
                     "--mode", "3d", "--config", str(cfg)])

    assert code == 0
    assert called["mode"] == "3d"


def test_migrate_modes_cli_dry_run_reports_without_writing(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    run_dir = tmp_path / "runs" / "smoke__m__r2__now"
    run_dir.mkdir()
    metrics_path = run_dir / "metrics.json"
    metrics_path.write_text(
        '{"slug":"m/raw","harness":"raw"}', encoding="utf-8")

    code = cli.main([
        "migrate-modes", "--dry-run", "--config", str(cfg),
    ])

    assert code == 0
    assert "1 scanned, would update 1" in capsys.readouterr().out
    assert "mode" not in json.loads(metrics_path.read_text(encoding="utf-8"))


def test_rerender_task_dry_run_lists_saved_scenes(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    run = tmp_path / "runs" / "smoke__m__r1__now"
    run.mkdir()
    (run / "scene.blend").write_bytes(b"blend")
    (run / "metrics.json").write_text(
        '{"task":"smoke","status":"ok"}', encoding="utf-8")

    code = cli.main([
        "rerender", "--task", "smoke", "--dry-run",
        "--config", str(cfg),
    ])

    assert code == 0
    assert "would rerender: smoke__m__r1__now" in capsys.readouterr().out


def test_rerender_notes_orbit_regeneration(tmp_path, capsys, monkeypatch):
    # rerender wholesale-replaces renders/ and capture metrics, dropping any
    # orbit.webm; the CLI must tell the operator to regenerate it so a run is
    # never left silently missing its orbit.
    cfg = _write_env(tmp_path)
    run = tmp_path / "runs" / "smoke__m__r1__now"
    (run / "renders").mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"blend")
    (run / "metrics.json").write_text(
        '{"task":"smoke","status":"ok"}', encoding="utf-8")
    (run / "renders" / "orbit.webm").write_bytes(b"webm")

    import blenderbench.rerender as rerender_mod
    from blenderbench.rerender import RerenderResult

    def fake_rerender(run_path, config, timeout_s=3600):
        return RerenderResult(True, run_path.name)

    monkeypatch.setattr(rerender_mod, "rerender_run", fake_rerender)
    code = cli.main([
        "rerender", "--run", "smoke__m__r1__now", "--config", str(cfg),
    ])
    out = capsys.readouterr().out
    assert code == 0
    assert "rerendered: smoke__m__r1__now" in out
    assert "orbit-video --run smoke__m__r1__now" in out


def test_rerender_without_orbit_has_no_notice(tmp_path, capsys, monkeypatch):
    cfg = _write_env(tmp_path)
    run = tmp_path / "runs" / "smoke__m__r1__now"
    (run / "renders").mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"blend")
    (run / "metrics.json").write_text(
        '{"task":"smoke","status":"ok"}', encoding="utf-8")

    import blenderbench.rerender as rerender_mod
    from blenderbench.rerender import RerenderResult

    def fake_rerender(run_path, config, timeout_s=3600):
        return RerenderResult(True, run_path.name)

    monkeypatch.setattr(rerender_mod, "rerender_run", fake_rerender)
    code = cli.main([
        "rerender", "--run", "smoke__m__r1__now", "--config", str(cfg),
    ])
    out = capsys.readouterr().out
    assert code == 0
    assert "orbit-video --run" not in out


def test_rerender_rejects_path_escape(tmp_path, capsys):
    cfg = _write_env(tmp_path)

    code = cli.main([
        "rerender", "--run", "../outside", "--dry-run",
        "--config", str(cfg),
    ])

    assert code == 2
    assert "run id" in capsys.readouterr().err


def test_material_preview_rejects_path_escape(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    code = cli.main([
        "material-preview", "--run", "../outside", "--config", str(cfg),
    ])
    assert code == 2
    assert "run id" in capsys.readouterr().err


def test_orbit_video_rejects_path_escape(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    code = cli.main([
        "orbit-video", "--run", "../outside", "--config", str(cfg),
    ])
    assert code == 2
    assert "run id" in capsys.readouterr().err


def test_orbit_video_rejects_nested_run(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    code = cli.main([
        "orbit-video", "--run", "sub/child", "--config", str(cfg),
    ])
    assert code == 2
    assert "run id" in capsys.readouterr().err


def test_orbit_video_missing_run_errors(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    code = cli.main([
        "orbit-video", "--run", "nope", "--config", str(cfg),
    ])
    assert code == 2
    assert "run not found" in capsys.readouterr().err


def test_orbit_video_defaults_neutral_from_3d_mode(tmp_path, monkeypatch):
    cfg = _write_env(tmp_path)
    run = tmp_path / "runs" / "smoke__m__r1__now"
    (run / "renders").mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"blend")
    (run / "metrics.json").write_text('{"mode":"3d"}', encoding="utf-8")
    seen = {}

    def fake_render(run_path, blender_exe, settings, **kwargs):
        seen["neutral"] = kwargs.get("neutral_lighting")
        from blenderbench.orbit_video import OrbitVideoResult
        return OrbitVideoResult(status="ok", run_id=run_path.name,
                                video="renders/orbit.webm",
                                report=run_path / "orbit-video.json")

    monkeypatch.setattr("blenderbench.orbit_video.render_orbit_video", fake_render)
    code = cli.main(["orbit-video", "--run", "smoke__m__r1__now",
                     "--config", str(cfg)])
    assert code == 0
    assert seen["neutral"] is True


def test_orbit_video_neutral_off_override(tmp_path, monkeypatch):
    cfg = _write_env(tmp_path)
    run = tmp_path / "runs" / "smoke__m__r1__now"
    (run / "renders").mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"blend")
    (run / "metrics.json").write_text('{"mode":"3d"}', encoding="utf-8")
    seen = {}

    def fake_render(run_path, blender_exe, settings, **kwargs):
        seen["neutral"] = kwargs.get("neutral_lighting")
        seen["frames"] = settings.orbit_frames
        from blenderbench.orbit_video import OrbitVideoResult
        return OrbitVideoResult(status="ok", run_id=run_path.name,
                                video="renders/orbit.webm",
                                report=run_path / "orbit-video.json")

    monkeypatch.setattr("blenderbench.orbit_video.render_orbit_video", fake_render)
    code = cli.main(["orbit-video", "--run", "smoke__m__r1__now",
                     "--neutral-lighting", "off", "--frames", "12",
                     "--config", str(cfg)])
    assert code == 0
    assert seen["neutral"] is False
    assert seen["frames"] == 12


def _orbit_run(tmp_path: Path, metrics: str, run_id="smoke__m__r1__now") -> Path:
    run = tmp_path / "runs" / run_id
    (run / "renders").mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"blend")
    (run / "metrics.json").write_text(metrics, encoding="utf-8")
    return run


def _ok_result(run):
    from blenderbench.orbit_video import OrbitVideoResult
    return OrbitVideoResult(
        status="ok", run_id=run.name, video="renders/orbit.webm",
        report=run / "orbit-video.json", frames_rendered=60, frames_expected=60,
        fps=15, resolution=768, samples=16, camera="model-seeded")


def test_orbit_video_patches_metrics_on_ok(tmp_path, monkeypatch):
    cfg = _write_env(tmp_path)
    run = _orbit_run(
        tmp_path,
        '{"task":"smoke","mode":"full","capture":{"hero":"renders/hero.png"}}')
    result = _ok_result(run)
    monkeypatch.setattr("blenderbench.orbit_video.render_orbit_video", lambda *a, **k: result)

    code = cli.main(["orbit-video", "--run", run.name, "--config", str(cfg)])
    assert code == 0
    data = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
    assert data["capture"]["orbit"] == result.to_metrics()
    # existing metrics content is preserved, not clobbered
    assert data["capture"]["hero"] == "renders/hero.png"
    assert data["mode"] == "full"


def test_orbit_video_leaves_metrics_untouched_on_failure(tmp_path, monkeypatch):
    cfg = _write_env(tmp_path)
    original = '{"task":"smoke","capture":{"hero":"renders/hero.png"}}'
    run = _orbit_run(tmp_path, original)
    from blenderbench.orbit_video import OrbitVideoResult
    monkeypatch.setattr(
        "blenderbench.orbit_video.render_orbit_video",
        lambda *a, **k: OrbitVideoResult(status="failed", run_id=run.name,
                                         error="boom"))

    code = cli.main(["orbit-video", "--run", run.name, "--config", str(cfg)])
    assert code == 1
    assert (run / "metrics.json").read_text(encoding="utf-8") == original


def test_orbit_video_patches_not_needed_status_only(tmp_path, monkeypatch):
    cfg = _write_env(tmp_path)
    run = _orbit_run(tmp_path, '{"task":"smoke","capture":{}}')
    from blenderbench.orbit_video import OrbitVideoResult
    monkeypatch.setattr(
        "blenderbench.orbit_video.render_orbit_video",
        lambda *a, **k: OrbitVideoResult(status="not_needed", run_id=run.name,
                                         report=run / "orbit-video.json"))

    code = cli.main(["orbit-video", "--run", run.name, "--config", str(cfg)])
    assert code == 0
    data = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
    assert data["capture"]["orbit"] == {
        "status": "not_needed", "report": "orbit-video.json"}


def test_orbit_video_final_frame_from_animation_task(tmp_path, monkeypatch):
    cfg = _write_env(tmp_path)
    (tmp_path / "tasks" / "anim.md").write_text(
        "id: anim\ntitle: A\ncategory: modeling\ndifficulty: 1\n"
        "capture: video\nanimation:\n  frames: 48\n  fps: 24\n---\nmove it\n",
        encoding="utf-8")
    run = _orbit_run(tmp_path, '{"task":"anim","capture":{}}',
                     run_id="anim__m__r1__now")
    seen = {}

    def fake(run_path, blender_exe, settings, **kw):
        seen["final"] = kw.get("final_frame")
        return _ok_result(run_path)

    monkeypatch.setattr("blenderbench.orbit_video.render_orbit_video", fake)
    code = cli.main(["orbit-video", "--run", run.name, "--config", str(cfg)])
    assert code == 0
    assert seen["final"] == 48


def test_orbit_video_final_frame_none_for_static_task(tmp_path, monkeypatch):
    cfg = _write_env(tmp_path)
    run = _orbit_run(tmp_path, '{"task":"smoke","capture":{}}')
    seen = {}

    def fake(run_path, blender_exe, settings, **kw):
        seen["final"] = kw.get("final_frame")
        return _ok_result(run_path)

    monkeypatch.setattr("blenderbench.orbit_video.render_orbit_video", fake)
    code = cli.main(["orbit-video", "--run", run.name, "--config", str(cfg)])
    assert code == 0
    assert seen["final"] is None


def test_orbit_video_corrupt_metrics_errors_but_publishes(tmp_path, monkeypatch, capsys):
    cfg = _write_env(tmp_path)
    run = _orbit_run(tmp_path, "}{ not json")
    published = {}

    def fake(run_path, blender_exe, settings, **kw):
        # the wrapper publishes the artifact before we reach the metrics patch
        (run_path / "renders" / "orbit.webm").write_bytes(b"WEBM")
        published["done"] = True
        return _ok_result(run_path)

    monkeypatch.setattr("blenderbench.orbit_video.render_orbit_video", fake)
    code = cli.main(["orbit-video", "--run", run.name, "--config", str(cfg)])
    assert code == 1
    assert published["done"] is True
    assert (run / "renders" / "orbit.webm").exists()
    assert "metrics.json" in capsys.readouterr().err
