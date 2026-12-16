# User intent: prove every capture view renders against a REAL Blender 5.1 in a full scripted run
# (no API cost), using a throwaway tasks root so the repo's tasks/ stay untouched.
# Run: BLENDERBENCH_IT=1 uv run pytest tests/test_integration_views.py -v -s  (agentic full mode: a task with a
# start_blend is agentic-only, and the views step is shared with the one-shot driver)
import dataclasses
import json
import os
import shutil
import subprocess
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
    reason="integration test: set BLENDERBENCH_IT=1 (runs real headless Blender)")

CONFIG = Path(__file__).resolve().parents[1] / "config.toml"
TASK = """id: views-demo
title: Views demo
category: modeling
difficulty: 1
capture: stills
start_blend: start.blend
views: [ortho, wireframe, uv_layout, audit, material_closeup]
---
Create a single cube.
"""


async def test_all_views_end_to_end(tmp_path):
    config = load_config(CONFIG)
    tasks_root = tmp_path / "tasks"
    shutil.copytree(config.tasks_root / "_system", tasks_root / "_system")
    (tasks_root / "views-demo.md").write_text(TASK, encoding="utf-8")
    mk = tmp_path / "mk.py"
    mk.write_text(
        "import bpy\nbpy.ops.wm.read_factory_settings(use_empty=True)\n"
        "bpy.ops.mesh.primitive_cube_add()\n"
        f"bpy.ops.wm.save_as_mainfile(filepath={str(tasks_root / 'start.blend')!r})\n",
        encoding="utf-8")
    subprocess.run([str(config.blender_exe), "--factory-startup", "-b", "-P", str(mk)],
                   check=True, capture_output=True, timeout=120)
    config = dataclasses.replace(
        config, runs_root=tmp_path / "runs", tasks_root=tasks_root,
        capture=dataclasses.replace(config.capture, device="CPU", samples=16))
    task = load_task(tasks_root / "views-demo.md")
    contestant = Contestant(slug="scripted/raw", model="scripted/fake")

    run_dir = await run_once(task, contestant, config, FakeProvider(build_cube_script()))

    m = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    assert m["status"] == "ok", m["errors"]
    views = m["capture"]["views"]
    assert views["requested"] == list(task.views)
    for name in task.views:
        assert views[name]["status"] == "ok", (name, views[name])
    for rel in ("ortho_front", "ortho_side", "ortho_top", "wireframe_hero",
                "wireframe_three_quarter", "material_closeup"):
        assert (run_dir / "renders" / "views" / f"{rel}.png").stat().st_size > 0
    assert views["wireframe"]["mesh_stats"]["tris"] >= 12
    assert views["uv_layout"]["uv_stats"]["island_count"] >= 1
    assert views["audit"]["before"]["objects"] == 1
    assert views["audit"]["after"]["objects"] >= 1
