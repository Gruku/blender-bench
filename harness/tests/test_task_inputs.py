"""Supplied-input gates, reference delivery and provenance (pipeline-suite-002 lane A).

User intent: tasks with reference images / a start scene must refuse unsupported
pairings up front and record exactly which input files a run used.
"""
import hashlib
import json
from pathlib import Path

import pytest

from blenderbench.contestants import Contestant
from blenderbench.task_inputs import (
    prepare_inputs, run_refusal, user_content, vision_error)
from blenderbench.tasks import load_task

PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000d49444154789c6360f8cfc0f01f0005000201a5f645400000000049454e44ae426082")

TASK = """id: ref-task
title: Ref task
category: modeling
difficulty: 3
{extra}---
Model what the drawings show.
"""


def _task(tmp_path: Path, extra: str):
    tasks = tmp_path / "tasks"
    tasks.mkdir(exist_ok=True)
    (tasks / "ref-task.md").write_text(TASK.format(extra=extra), encoding="utf-8")
    (tasks / "_assets" / "ref-task").mkdir(parents=True, exist_ok=True)
    (tasks / "_assets" / "ref-task" / "front.png").write_bytes(PNG)
    (tasks / "_assets" / "ref-task" / "scene.blend").write_bytes(b"BLENDER-fake")
    return tasks, load_task(tasks / "ref-task.md")


REFS = "references: [_assets/ref-task/front.png]\n"


def test_inputs_default_to_full_only(tmp_path):
    _, task = _task(tmp_path, REFS)
    assert task.modes == ("full",)


def test_declared_unsupported_mode_fails_load(tmp_path):
    with pytest.raises(ValueError, match="only support mode 'full'"):
        _task(tmp_path, REFS + "modes: [full, oneshot]\n")
    with pytest.raises(ValueError, match="start_blend"):
        _task(tmp_path, "start_blend: _assets/ref-task/scene.blend\nmodes: [full, 3d]\n")


def test_vision_gate(tmp_path):
    tasks, task = _task(tmp_path, REFS)
    blind = Contestant(slug="blind/raw", model="x/y", vision=False)
    seeing = Contestant(slug="eyes/raw", model="x/y", vision=True)
    assert "not a vision model" in vision_error(task, blind)
    assert run_refusal(task, blind, "full", tasks)
    assert run_refusal(task, seeing, "full", tasks) is None
    assert run_refusal(task, seeing, "oneshot", tasks)
    # start_blend alone needs no vision
    tasks, task = _task(tmp_path, "start_blend: _assets/ref-task/scene.blend\n")
    assert run_refusal(task, blind, "full", tasks) is None


def test_missing_input_refused(tmp_path):
    tasks, task = _task(tmp_path, REFS)
    (tasks / "_assets" / "ref-task" / "front.png").unlink()
    seeing = Contestant(slug="eyes/raw", model="x/y", vision=True)
    assert "not found" in run_refusal(task, seeing, "full", tasks)


def test_prepare_copies_hashes_and_builds_content(tmp_path):
    tasks, task = _task(
        tmp_path, REFS + "start_blend: _assets/ref-task/scene.blend\n")
    run_path = tmp_path / "run"
    run_path.mkdir()
    prepared = prepare_inputs(task, tasks, run_path)
    copy = run_path / "references" / "front.png"
    assert copy.read_bytes() == PNG
    prov = prepared.provenance()
    assert prov["references"] == [{
        "path": "_assets/ref-task/front.png",
        "sha256": hashlib.sha256(PNG).hexdigest()}]
    assert prov["start_blend"]["sha256"] == hashlib.sha256(b"BLENDER-fake").hexdigest()

    parts = user_content(task.prompt, prepared)
    assert parts[0]["type"] == "text" and str(copy.resolve()) in parts[0]["text"]
    assert parts[1] == {"type": "text", "text": "Reference image: front.png"}
    assert parts[2]["image_url"]["url"].startswith("data:image/png;base64,")
    json.dumps(parts)


def test_no_inputs_is_plain_prompt():
    assert user_content("hello", None) == "hello"


def test_blend_in_references_is_not_an_image(tmp_path):
    # Task Studio links the start_blend (and any .blend) into references too.
    tasks, task = _task(
        tmp_path,
        "references: [_assets/ref-task/front.png, _assets/ref-task/scene.blend]\n"
        "start_blend: _assets/ref-task/scene.blend\n")
    blind = Contestant(slug="blind/raw", model="x/y", vision=False)
    assert "vision" in vision_error(task, blind)  # front.png is an image
    run_path = tmp_path / "run"
    run_path.mkdir()
    prepared = prepare_inputs(task, tasks, run_path)
    assert [r.name for r in prepared.references] == ["front.png"]
    assert prepared.start_blend_sha256 == hashlib.sha256(b"BLENDER-fake").hexdigest()


def test_extra_blend_reference_copied_and_mentioned_as_file(tmp_path):
    tasks, task = _task(tmp_path, "references: [_assets/ref-task/scene.blend]\n")
    blind = Contestant(slug="blind/raw", model="x/y", vision=False)
    assert run_refusal(task, blind, "full", tasks) is None  # no images, no vision need
    run_path = tmp_path / "run"
    run_path.mkdir()
    prepared = prepare_inputs(task, tasks, run_path)
    assert (run_path / "references" / "scene.blend").read_bytes() == b"BLENDER-fake"
    content = user_content(task.prompt, prepared)
    assert isinstance(content, str)
    assert "Additional supplied files" in content and "Reference images are" not in content


def test_oversized_and_overlarge_dimension_images_refused(tmp_path):
    tasks, task = _task(tmp_path, REFS)
    seeing = Contestant(slug="eyes/raw", model="x/y", vision=True)
    front = tasks / "_assets" / "ref-task" / "front.png"
    wide = bytearray(PNG)
    wide[16:20] = (9000).to_bytes(4, "big")
    front.write_bytes(bytes(wide))
    assert "9000x1" in run_refusal(task, seeing, "full", tasks)
    front.write_bytes(PNG + b"\0" * (4 * 1024 * 1024))
    assert "MB" in run_refusal(task, seeing, "full", tasks)
    front.write_bytes(b"not an image")
    assert "not a valid image" in run_refusal(task, seeing, "full", tasks)


def test_inputs_outside_tasks_dir_refused(tmp_path):
    tasks, task = _task(tmp_path, "references: [../outside.png]\n")
    (tmp_path / "outside.png").write_bytes(PNG)
    seeing = Contestant(slug="eyes/raw", model="x/y", vision=True)
    assert "outside the tasks directory" in run_refusal(task, seeing, "full", tasks)


def test_start_blend_is_copied_into_run_dir(tmp_path):
    from blenderbench.task_inputs import prepare_inputs
    tasks, task = _task(tmp_path, "start_blend: _assets/ref-task/scene.blend\n")
    run = tmp_path / "run"
    prepared = prepare_inputs(task, tasks, run)
    copy = prepared.start_blend_copy
    assert copy != (tasks / "_assets/ref-task/scene.blend").resolve()
    assert copy.is_relative_to(run.resolve()) and copy.read_bytes() == b"BLENDER-fake"
    copy.write_bytes(b"changed")
    assert (tasks / "_assets/ref-task/scene.blend").read_bytes() == b"BLENDER-fake"
