from pathlib import Path

import pytest

from blenderbench.prompts import (
    compose_system_prompt,
    list_category_system_prompts,
    load_category_system_prompt,
    load_system_prompt,
)


SYSTEM = """id: blender-bench
title: Competition prompt
version: v3
---
You are participating in Blender-Bench.
"""


def _write(tmp_path: Path, text: str = SYSTEM) -> None:
    target = tmp_path / "_system" / "system.md"
    target.parent.mkdir()
    target.write_text(text, encoding="utf-8")


def test_load_and_compose_system_prompt(tmp_path):
    _write(tmp_path)
    prompt = load_system_prompt(tmp_path)
    assert (prompt.id, prompt.version) == ("blender-bench", "v3")
    composed = compose_system_prompt(prompt, "Use Blender tools and reply DONE.")
    assert composed.startswith("You are participating in Blender-Bench.")
    assert "## Harness Instructions" in composed
    assert composed.endswith("Use Blender tools and reply DONE.")


def test_category_addendum_is_optional_versioned_and_composed(tmp_path):
    _write(tmp_path)
    category_path = tmp_path / "_system" / "categories" / "animation.md"
    category_path.parent.mkdir()
    category_path.write_text(
        "id: animation\ntitle: Animation\nversion: v2\n---\n"
        "Voters see the animation playback.\n",
        encoding="utf-8",
    )
    shared = load_system_prompt(tmp_path)
    category = load_category_system_prompt(tmp_path, "animation")
    assert category is not None
    assert (category.id, category.version) == ("animation", "v2")
    assert load_category_system_prompt(tmp_path, "modeling") is None
    assert list_category_system_prompts(tmp_path) == [("animation", category)]
    composed = compose_system_prompt(shared, "Use Blender.", category)
    assert composed.index(shared.body) < composed.index("## Category Addendum")
    assert composed.index("animation playback") < composed.index(
        "## Harness Instructions")


def test_system_prompt_is_mandatory(tmp_path):
    with pytest.raises(FileNotFoundError):
        load_system_prompt(tmp_path)


def test_system_prompt_requires_version_and_body(tmp_path):
    _write(tmp_path, "id: blender-bench\n---\n")
    with pytest.raises(ValueError, match="version"):
        load_system_prompt(tmp_path)


def test_real_system_prompt_matches_public_judging_surface():
    tasks_root = Path(__file__).resolve().parents[2] / "tasks"
    prompt = load_system_prompt(tasks_root)
    lowered = prompt.body.lower()
    assert prompt.version == "v9"
    assert "anyone on the internet" in lowered
    assert "how your blender scene looks" in lowered
    assert "two equally important published views" not in lowered
    assert "interactive 3d scene" not in lowered
    assert "animation playback" not in lowered
    assert "does not prescribe a workflow" in lowered
    assert "cycles" in lowered
    assert "1536 x 1536" in lowered
    assert "gpu acceleration" in lowered
    assert "glb" not in lowered
    assert "gltf" not in lowered
    assert "full feature set" in lowered
