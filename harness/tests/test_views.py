# User intent: pin the views contract without Blender — task parsing/validation, and that a
# failing or missing view is recorded as an error and never raises out of the wrapper.
import json
import subprocess
from dataclasses import replace
from pathlib import Path

import pytest

from blenderbench import views
from blenderbench.capture import CaptureSettings
from blenderbench.tasks import load_task

BASE = "id: t\ntitle: T\ncategory: modeling\ndifficulty: 1\ncapture: stills\n{extra}---\nbody\n"


def _task(tmp_path, extra):
    p = tmp_path / "t.md"
    p.write_text(BASE.format(extra=extra), encoding="utf-8")
    return load_task(p)


def test_views_parse_list_and_csv(tmp_path):
    assert _task(tmp_path, "views: [ortho, audit]\n").views == ("ortho", "audit")
    assert _task(tmp_path, "views: wireframe, ortho, ortho\n").views == ("wireframe", "ortho")
    assert _task(tmp_path, "").views == ()


def test_unknown_view_is_a_clear_load_error(tmp_path):
    with pytest.raises(ValueError, match=r"unknown view.*'sculpt'.*expected: ortho"):
        _task(tmp_path, "views: [ortho, sculpt]\n")


def _run(tmp_path):
    run = tmp_path / "run"
    (run / "renders").mkdir(parents=True)
    (run / "scene.blend").write_bytes(b"blend")
    exe = tmp_path / "blender.exe"
    exe.write_bytes(b"exe")
    return run, exe


def test_blender_crash_marks_every_view_failed(tmp_path, monkeypatch):
    run, exe = _run(tmp_path)
    monkeypatch.setattr(views.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(
        a, 1, "", "boom"))
    out = views.render_views(run, exe, CaptureSettings(), ["ortho", "audit"])
    assert out["requested"] == ["ortho", "audit"]
    assert out["ortho"]["status"] == "failed" and "boom" in out["ortho"]["error"]
    assert out["audit"]["status"] == "failed"


def test_timeout_is_recorded_not_raised(tmp_path, monkeypatch):
    run, exe = _run(tmp_path)

    def boom(*a, **k):
        raise subprocess.TimeoutExpired("b", 1)
    monkeypatch.setattr(views.subprocess, "run", boom)
    out = views.render_views(run, exe, CaptureSettings(), ["ortho"])
    assert "timed out" in out["ortho"]["error"]


def test_claimed_image_missing_downgrades_to_failed(tmp_path, monkeypatch):
    run, exe = _run(tmp_path)

    def fake(cmd, **k):
        report = Path(cmd[cmd.index("--report") + 1])
        report.write_text(json.dumps({"views": {
            "ortho": {"status": "ok", "images": {"front": "renders/views/ortho_front.png"}},
            "audit": {"status": "ok", "scene": {"objects": 3}},
        }}), encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, "", "")
    monkeypatch.setattr(views.subprocess, "run", fake)
    out = views.render_views(run, exe, CaptureSettings(), ["ortho", "audit"],
                             start_blend=tmp_path / "nope.blend")
    assert out["ortho"]["status"] == "failed" and "missing or empty" in out["ortho"]["error"]
    assert out["audit"]["after"] == {"objects": 3}
    assert out["audit"]["before"] is None and "not found" in out["audit"]["before_error"]


def test_views_metrics_none_without_views():
    class T:
        views = ()
    assert views.views_metrics(Path("."), None, T()) is None


def test_field_camp_kit_declares_lineup():
    p = Path(__file__).resolve().parents[2] / "tasks" / "field-camp-kit.md"
    assert load_task(p).views == ("lineup",)
