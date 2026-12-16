# User intent: gate the no-volumes knob on a synthetic scene (fog box + absorbing glass sphere): only the fog goes.
# Run: BLENDERBENCH_IT=1 uv run pytest tests/test_splat_volumes.py -v
import json
import os
import subprocess
from pathlib import Path

import pytest

from blenderbench.config import load_config

pytestmark = pytest.mark.skipif(os.environ.get("BLENDERBENCH_IT") != "1", reason="integration test: set BLENDERBENCH_IT=1")
CHECKS = Path(__file__).resolve().parents[2] / "tools" / "splat-spike" / "tests" / "volume_checks.py"


def test_no_volumes_removes_fog_not_surfaces():
    config = load_config(Path(__file__).resolve().parents[1] / "config.toml")
    p = subprocess.run([str(config.blender_exe), "-b", "--factory-startup", "--python", str(CHECKS)],
                       capture_output=True, text=True, timeout=120)
    line = [ln for ln in p.stdout.splitlines() if ln.startswith("RESULT ")]
    assert line, p.stdout[-2000:] + p.stderr[-1000:]
    r = json.loads(line[0][7:])
    assert r["fog_hidden"] and not r["glass_hidden"] and not r["plain_hidden"]
    assert not r["glass_volume_linked"] and r["glass_surface_linked"]   # the glass keeps its surface, loses only the volume
    assert not r["world_volume_linked"]
    assert r["r"] == {"fog_objects": 1, "volume_links": 1, "world": True}
