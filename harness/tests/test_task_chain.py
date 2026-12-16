"""Chained tasks (depends_on): a run starts from the contestant's own upstream result.

User intent: robotic-arm-animate must open the same model's finished robotic-arm
scene, be refused when there is none, and record which upstream run it used.
"""
import json
from pathlib import Path

import pytest

from blenderbench.contestants import Contestant
from blenderbench.task_chain import find_upstream_run
from blenderbench.task_inputs import prepare_inputs, run_refusal, user_content
from blenderbench.tasks import load_task

CHAINED = """---
id: animate
title: Animate
category: animation
difficulty: 4
depends_on: build
{extra}---
Animate the arm you built.
"""


def _contestant(slug="m1"):
    return Contestant(slug=slug, model="x/y", vision=True)


def _task(tmp_path: Path, extra: str = ""):
    tasks = tmp_path / "tasks"
    tasks.mkdir(exist_ok=True)
    (tasks / "animate.md").write_text(CHAINED.format(extra=extra), encoding="utf-8")
    return tasks, load_task(tasks / "animate.md")


def _run(runs: Path, run_id: str, *, task="build", slug="m1", status="ok",
         finished="2026-11-01T00:00:00", blend=b"BLENDER-arm", mode="full"):
    d = runs / run_id
    d.mkdir(parents=True)
    (d / "metrics.json").write_text(json.dumps({
        "task": task, "slug": slug, "status": status, "mode": mode,
        "prompt_version": "v3", "finished_at": finished}), encoding="utf-8")
    if blend is not None:
        (d / "scene.blend").write_bytes(blend)
    return d


def test_task_loads_depends_on_and_defaults_to_full(tmp_path):
    _, task = _task(tmp_path)
    assert task.depends_on == "build"
    assert task.modes == ("full",)


def test_depends_on_with_oneshot_mode_fails_load(tmp_path):
    with pytest.raises(ValueError, match="depends_on"):
        _task(tmp_path, "modes: [full, oneshot]\n")


def test_depends_on_and_start_blend_are_exclusive(tmp_path):
    with pytest.raises(ValueError, match="both start_blend and depends_on"):
        _task(tmp_path, "start_blend: x.blend\n")


def test_find_upstream_picks_newest_ok_run_with_a_scene(tmp_path):
    runs = tmp_path / "runs"
    _run(runs, "build__m1__r1__a", finished="2026-11-01T00:00:00")
    _run(runs, "build__m1__r2__b", finished="2026-11-03T00:00:00")
    _run(runs, "build__m1__r3__c", finished="2026-11-05T00:00:00", status="model_error")
    _run(runs, "build__m1__r4__d", finished="2026-11-06T00:00:00", blend=b"")
    _run(runs, "build__m1__r5__e", finished="2026-11-07T00:00:00", blend=None)
    _run(runs, "build__m2__r1__f", finished="2026-11-08T00:00:00", slug="m2")
    _run(runs, "other__m1__r1__g", finished="2026-11-09T00:00:00", task="other")
    _run(runs / "_archive", "build__m1__r9__z", finished="2026-12-01T00:00:00")
    up = find_upstream_run(runs, "build", "m1")
    assert up is not None and up.run_id == "build__m1__r2__b"
    assert find_upstream_run(runs, "build", "nobody") is None
    assert find_upstream_run(tmp_path / "missing", "build", "m1") is None


def test_refused_without_upstream_only_when_runs_root_given(tmp_path):
    tasks, task = _task(tmp_path)
    runs = tmp_path / "runs"
    runs.mkdir()
    err = run_refusal(task, _contestant(), "full", tasks, runs)
    assert err and "'build'" in err and "first" in err
    # Batches that enqueue the upstream first skip the check.
    assert run_refusal(task, _contestant(), "full", tasks, None) is None
    assert "only supports mode" in run_refusal(task, _contestant(), "oneshot", tasks)
    _run(runs, "build__m1__r1__a")
    assert run_refusal(task, _contestant(), "full", tasks, runs) is None


def test_prepare_copies_upstream_scene_and_records_provenance(tmp_path):
    tasks, task = _task(tmp_path)
    runs = tmp_path / "runs"
    src = _run(runs, "build__m1__r1__a", mode="3d")
    run = tmp_path / "run"
    prepared = prepare_inputs(task, tasks, run, runs_root=runs, slug="m1")
    copy = prepared.start_blend_copy
    assert copy == (run / "start" / "build.blend").resolve()
    assert copy.read_bytes() == b"BLENDER-arm"
    copy.write_bytes(b"changed")
    assert (src / "scene.blend").read_bytes() == b"BLENDER-arm"
    prov = prepared.provenance()
    assert prov["start_blend"]["path"] == "runs/build__m1__r1__a/scene.blend"
    assert prov["depends_on"] == {"task": "build", "run_id": "build__m1__r1__a",
                                  "prompt_version": "v3", "mode": "3d"}
    text = user_content("Animate the arm you built.", prepared)
    assert "your own saved result from the earlier task 'build'" in text


def test_prepare_raises_without_upstream(tmp_path):
    tasks, task = _task(tmp_path)
    with pytest.raises(ValueError, match="run 'build' for this contestant first"):
        prepare_inputs(task, tasks, tmp_path / "run", runs_root=tmp_path / "runs",
                       slug="m1")


def test_repo_robotic_arm_animate_chains_on_robotic_arm():
    root = Path(__file__).resolve().parents[2] / "tasks"
    task = load_task(root / "robotic-arm-animate.md")
    assert task.depends_on == "robotic-arm"
    assert (root / "robotic-arm.md").is_file()
    assert task.modes == ("full",) and task.capture == "video"


def test_find_upstream_prefers_full_mode_and_skips_blank_renders(tmp_path):
    runs = tmp_path / "runs"
    _run(runs, "build__m1__r1__a", finished="2026-11-01T00:00:00", mode="full")
    _run(runs, "build__m1__r2__b", finished="2026-11-05T00:00:00", mode="oneshot")
    blank = _run(runs, "build__m1__r3__c", finished="2026-11-06T00:00:00")
    (blank / "renders").mkdir()
    (blank / "renders" / "capture_result.json").write_text(json.dumps(
        {"hero_stats": {"mean": 0.0, "stddev": 0.0, "min": 0.0, "max": 0.0}}),
        encoding="utf-8")
    assert find_upstream_run(runs, "build", "m1").run_id == "build__m1__r1__a"
    # Pinned to one run: that run or nothing, never a fallback.
    assert find_upstream_run(runs, "build", "m1", "build__m1__r2__b").run_id == \
        "build__m1__r2__b"
    assert find_upstream_run(runs, "build", "m1", "build__m1__r3__c") is None


def test_prepare_with_pinned_upstream_that_failed_raises(tmp_path):
    tasks, task = _task(tmp_path)
    runs = tmp_path / "runs"
    _run(runs, "build__m1__r1__a")
    _run(runs, "build__m1__r2__b", status="model_error")
    with pytest.raises(ValueError, match="queued to build on run build__m1__r2__b"):
        prepare_inputs(task, tasks, tmp_path / "run", runs_root=runs, slug="m1",
                       upstream_run_id="build__m1__r2__b")
