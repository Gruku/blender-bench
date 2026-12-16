"""Full one-shot pipeline against REAL headless Blender. No API cost (scripted).
Run manually:  BLENDERBENCH_IT=1 uv run pytest tests/test_integration_oneshot.py -v -s
Headless — no GUI window. Cycles CPU render.
"""
import dataclasses
import json
import os
import subprocess
from pathlib import Path

import pytest

from blenderbench.config import load_config
from blenderbench.contestants import Contestant
from blenderbench.protocol import run_once_oneshot
from blenderbench.providers.fake import FakeProvider
from blenderbench.providers.scripted import build_cube_completion
from blenderbench.tasks import load_task
from blenderbench.runners.oneshot import apply_compat_rewrites

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (runs real headless Blender)")

CONFIG = Path(__file__).resolve().parents[1] / "config.toml"


def test_compat_setup_and_save_in_real_blender(tmp_path):
    config = load_config(CONFIG)
    marker = tmp_path / 'verified.json'
    source = (
        "import bpy, json\n"
        "scene = bpy.context.scene\n"
        "scene.view_settings.view_transform = 'AgX'\n"
        "scene.view_settings.look = 'Punchy'\n"
        "bpy.ops.wm.save_as_mainfile(filepath='/mnt/data/compat_fixture.blend')\n"
        "bpy.ops.mesh.primitive_cube_add()\n"
        f"bpy.ops.wm.save_as_mainfile(filepath={str(tmp_path / 'scene.blend')!r})\n"
        f"with open({str(marker)!r}, 'w') as out:\n"
        "    json.dump({'look': scene.view_settings.look, 'objects': len(scene.objects)}, out)\n"
    )
    path = tmp_path / 'fixture.py'
    path.write_text(source, encoding='utf-8')
    args = [str(config.blender_exe), '--background', '--factory-startup', '--python', str(path)]
    raw = subprocess.run(args, capture_output=True, text=True, timeout=60)
    assert not marker.exists()
    assert 'Punchy' in raw.stdout + raw.stderr
    rewritten, changes = apply_compat_rewrites(source)
    path.write_text(rewritten, encoding='utf-8')
    fixed = subprocess.run(args, capture_output=True, text=True, timeout=60)
    assert fixed.returncode == 0, fixed.stdout + fixed.stderr
    assert marker.exists(), fixed.stdout + fixed.stderr
    assert json.loads(marker.read_text()) == {'look': 'AgX - Punchy', 'objects': 4}
    assert (tmp_path / 'scene.blend').stat().st_size > 0
    assert len(changes) == 2


async def test_oneshot_cube_end_to_end(tmp_path):
    config = load_config(CONFIG)
    config = dataclasses.replace(config, runs_root=tmp_path)
    task = load_task(config.tasks_root / "smoke-cube.md")
    contestant = Contestant(slug="scripted/oneshot", model="scripted/fake",
                            vision=False)
    provider = FakeProvider(build_cube_completion())

    run_dir = await run_once_oneshot(task, contestant, config, provider)

    m = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    assert m["status"] == "ok", m["errors"]
    assert m["done_declared"] is True
    assert m["tool_calls"] is None
    assert (run_dir / "script.py").exists()
    assert (run_dir / "blender_log.txt").exists()
    assert (run_dir / "scene.blend").exists()
    assert (run_dir / "scene.glb").exists()
    assert (run_dir / "renders" / "hero.png").exists()
    for i in range(4):
        assert (run_dir / "renders" / f"turn_{i:02d}.png").exists()
    assert m["capture"]["engine"] == "CYCLES"
    assert m["capture"]["model_set_camera"] is True
