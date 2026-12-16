# User intent: gate the planner side of the marked weak views (view_planner focus regions, render_views.py --anchors) through
# real headless Blender on synthetic scenes, poses only (--dry-run: nothing renders), a few seconds.
# Run: BLENDERBENCH_IT=1 uv run pytest tests/test_splat_anchors_blender.py -v
import json
import os
import subprocess
from pathlib import Path

import pytest

from blenderbench.config import load_config

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (runs headless Blender; --dry-run, nothing renders)")

CHECKS = Path(__file__).resolve().parents[2] / "tools" / "splat-spike" / "tests" / "anchor_checks.py"
CONFIG = Path(__file__).resolve().parents[1] / "config.toml"


@pytest.fixture(scope="module")
def res():
    config = load_config(CONFIG)
    p = subprocess.run([str(config.blender_exe), "-b", "--factory-startup", "--python", str(CHECKS)],
                       capture_output=True, text=True, timeout=900)
    line = [ln for ln in p.stdout.splitlines() if ln.startswith("RESULT ")]
    assert line, "checks printed no RESULT line:\n" + p.stdout[-3000:] + p.stderr[-2000:]
    return json.loads(line[0][len("RESULT "):])


@pytest.fixture(params=["subject", "sign"])
def scene(request, res):
    return res[request.param]


def test_marked_views_head_the_added_views_and_the_finished_ones_stay(scene):
    assert scene["prefix_verbatim"] and scene["n2"] == scene["n_plain"] == 34
    assert scene["marked_first"] and scene["n_marked"] == scene["plan_anchors"]
    assert scene["selected"]["anchor"] == len(scene["reports"]) and scene["selected"]["anchor_nb"] == scene["n_marked"] - len(scene["reports"])


def test_the_marked_pose_is_verbatim_and_held_out_while_its_neighbours_train(scene):
    assert scene["own_pose_verbatim"] and scene["own_held_out"] and scene["neighbours_trained"]


def test_the_budget_is_65_percent_of_the_added_views_shared_across_the_anchors(res):
    s = res["subject"]
    assert sum(s["asked"]) == round(0.65 * s["added"]) == s["n_marked"] and max(s["asked"]) - min(s["asked"]) <= 1
    assert res["sign"]["asked"] == [round(0.65 * res["sign"]["added"])]
    for scene in (res["subject"], res["sign"]):  # every anchor got what it asked for: its region has room for them
        assert all(r["n"] + 1 == r["asked"] for r in scene["reports"])


def test_a_subjects_anchor_gets_cameras_over_the_arc_on_its_side_within_bounds_and_reach(res):
    for r in res["subject"]["reports"]:
        assert not r["flat"] and r["half_deg"] == 100.0
        assert r["max_angle_from_axis"] <= 102 and r["max_angle_from_axis"] > 70   # the arc, out to its sides, never the far side
        assert r["share_over_45"] >= 0.4 and r["sectors"] >= 2 and r["distinct_poses"] == r["n"]
        assert r["in_bounds"] and r["min_dist_to_surface"] > 0.05 and r["min_dist_to_centre"] > 0.3
        assert r["max_aim_deg"] < 35  # all of them look at the region


def test_a_flat_anchor_gets_its_front_hemisphere_grazing_to_frontal(res):
    (r,) = res["sign"]["reports"]
    assert r["flat"] and r["half_deg"] == 80.0 and r["coherence"] > 0.85
    assert r["max_angle_from_axis"] <= 82 and r["max_angle_from_axis"] >= 60       # grazing angles, never behind it
    assert r["min_angle_from_axis"] <= 30 and r["share_under_30"] > 0               # and frontal ones
    assert r["sectors"] >= 4 and r["distinct_poses"] == r["n"]                       # spread around the normal
    assert r["in_bounds"] and r["min_dist_to_surface"] > 0.05 and r["max_aim_deg"] < 35


def test_the_quality_gate_always_has_an_ordinary_held_out_view(scene):
    assert scene["heldout_kinds_without_every"].count("anchor") == len(scene["reports"])
    others = [k for k in scene["heldout_kinds_without_every"] if k != "anchor"]
    assert len(others) == 1 and others[0] not in ("hero", "anchor_nb")
    assert "anchor" in scene["heldout_kinds"] and len(scene["heldout_kinds"]) > 1  # with the usual rule: anchors plus ordinary ones


def test_no_anchors_plans_without_them(scene):
    assert scene["plain_marked"] == 0 and not scene["plain_has_anchor_key"] and not scene["plain_has_focus"]
