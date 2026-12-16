# User intent: gate the in-place view-set growth (render_views.py --extend / --reuse-from, the coverage planner's
# existing views) through real headless Blender on a synthetic scene with tiny renders, no real scene, about 20 s.
# Run: BLENDERBENCH_IT=1 uv run pytest tests/test_splat_extend.py -v
import json
import os
import subprocess
from pathlib import Path

import pytest

from blenderbench.config import load_config

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (runs real headless Blender, tiny Cycles renders)")

CHECKS = Path(__file__).resolve().parents[2] / "tools" / "splat-spike" / "tests" / "extend_checks.py"
CONFIG = Path(__file__).resolve().parents[1] / "config.toml"


@pytest.fixture(scope="module")
def res():
    config = load_config(CONFIG)
    p = subprocess.run([str(config.blender_exe), "-b", "--factory-startup", "--python", str(CHECKS)],
                       capture_output=True, text=True, timeout=600)
    line = [ln for ln in p.stdout.splitlines() if ln.startswith("RESULT ")]
    assert line, "checks printed no RESULT line:\n" + p.stdout[-3000:] + p.stderr[-2000:]
    return json.loads(line[0][len("RESULT "):])


def test_finished_views_stay_verbatim_and_in_order(res):
    assert res["n2"] == 22 and res["prefix_verbatim"] and res["heldout_kept"]
    assert res["extended_from"]["views"] == res["n1"] == 14


def test_planner_adds_only_new_views_given_the_finished_ones(res):
    assert res["new_poses_distinct"]
    assert res["extended"] == {"base_views": 13, "matched_candidates": 13, "added": 8}
    assert res["kinds_grown"] == res["kinds_fresh"]  # same hero / detail / free shares as a fresh plan of that size


def test_only_the_new_views_render(res):
    assert res["rendered_base"] == 14
    assert res["reused"] == 14 and res["rendered"] == 8
    assert res["linked"] and res["all_images"] and res["sig_json"]


def test_a_higher_resolution_keeps_the_poses_and_renders_every_view(res):
    assert res["hires_poses_same"] and res["hires_fx_scaled"]
    assert res["hires_res"] == 48 and res["hires_rendered"] == 14
