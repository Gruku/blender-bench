"""Full pipeline against REAL local GUI Blender. No API cost (scripted provider).

Run manually:  BLENDERBENCH_IT=1 uv run pytest tests/test_integration_blender.py -v -s
A Blender window WILL open. Local-only — GUI Blender cannot run in CI.
"""
import dataclasses
import json
import os
from pathlib import Path

import pytest

from blenderbench.config import load_config
from blenderbench.contestants import Contestant
from blenderbench.protocol import run_once
from blenderbench.providers.fake import FakeProvider
from blenderbench.providers.scripted import build_cube_script
from blenderbench.tasks import load_task

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (opens real Blender GUI)")

CONFIG = Path(__file__).resolve().parents[1] / "config.toml"


async def test_smoke_cube_end_to_end(tmp_path):
    config = load_config(CONFIG)
    task = load_task(config.tasks_root / "smoke-cube.md")
    contestant = Contestant(slug="scripted/raw", model="scripted/fake")
    provider = FakeProvider(build_cube_script(lit=True))

    # redirect runs_root so the test doesn't pollute real runs/
    config = dataclasses.replace(config, runs_root=tmp_path)

    run_dir = await run_once(task, contestant, config, provider)

    metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["status"] == "ok", metrics["errors"]
    assert metrics["done_declared"] is True
    assert metrics["tool_calls"] == 1
    assert (run_dir / "transcript.jsonl").exists()
    assert (run_dir / "scene.blend").exists()   # saved via MCP at run end
    assert metrics["harness_prompt_version"] == "raw-v4"

    capture = metrics["capture"]
    assert capture["ok"] is True
    # smoke-cube is a scene task. Only explicit GLB deliverables export a mesh file.
    assert (run_dir / "renders" / "hero.png").stat().st_size > 0
    assert not (run_dir / "scene.glb").exists()
    assert capture["glb"] is None
    assert "not exported" in capture["glb_note"]
    assert capture["hero_stats"]["stddev"] >= 0
    assert capture["hero_blank"] is False
    assert capture["missing_files"] == []
    assert capture["scene_stats"]["objects"] >= 1
    assert capture["scene_stats"]["meshes"] >= 1
    assert capture["scene_stats"]["polys"] >= 6
    assert capture["scene_stats"]["blend_bytes"] > 0
    assert capture["scene_stats"]["glb_bytes"] is None
    assert capture["denoiser"] in {"OPENIMAGEDENOISE", "OPTIX"}
