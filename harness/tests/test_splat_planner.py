# User intent: gate the importance planner (view_planner.py / render_views.py --planner importance) on synthetic scenes through
# real headless Blender in a minute, no real scene, no GPU. Run: BLENDERBENCH_IT=1 uv run pytest tests/test_splat_planner.py -v
import json
import os
import subprocess
from pathlib import Path

import pytest

from blenderbench.config import load_config

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (runs real headless Blender, about a minute)")

CHECKS = Path(__file__).resolve().parents[2] / "tools" / "splat-spike" / "tests" / "planner_checks.py"
CONFIG = Path(__file__).resolve().parents[1] / "config.toml"
# sha1 of the coverage planner's poses on the checks' floor + cube scene, taken from the code before the importance planner
# (checked with ring=0: the turnaround ring is the one intended change to that scene's plan)
COVERAGE_POSE_HASH = "e6ccd7659a0d84cb"


@pytest.fixture(scope="module")
def res():
    config = load_config(CONFIG)
    p = subprocess.run([str(config.blender_exe), "-b", "--factory-startup", "--python", str(CHECKS)],
                       capture_output=True, text=True, timeout=500)
    line = [ln for ln in p.stdout.splitlines() if ln.startswith("RESULT ")]
    assert line, "checks printed no RESULT line:\n" + p.stdout[-3000:] + p.stderr[-2000:]
    return json.loads(line[0][len("RESULT "):])


def test_floor_plus_cube_views_see_the_subject(res):
    a = res["a"]
    assert a["method"] == "importance-v1"
    assert a["see_frac"] >= 0.75  # plan says 0.8; fly/detail views (random yaw, floor targets) legitimately look away
    assert a["ratio"] < 3  # importance radius / hero distance: a 480 m floor must not set the box
    assert a["has_scene_keys"]


def test_lookup_and_context_floors(res):  # rulings 5 and 7
    for k in (res["a"], res["room"]):
        assert k["lookup_frac"] >= 0.15
        assert k["context_frac"] >= 0.10
    assert res["a"]["pitch_gt5"] >= 0.15 * res["a"]["n"]


def test_hero_is_view_zero_and_never_held_out(res):
    assert res["a"]["hero_first"] and res["room"]["hero_first"]
    assert not res["a"]["hero_heldout"] and res["a"]["n_heldout"] > 0


def test_room_keeps_non_context_cameras_inside(res):  # ruling 4
    r = res["room"]
    assert r["enclosed"]
    assert r["non_context_outside"] == 0
    assert r["n_context"] > 0 and r["context_inside"] == 0
    assert r["outside_frac"] <= 0.05


def test_open_window_detail_cameras_stay_where_the_viewer_can_be(res):  # ruling 4, review I4
    w = res["window"]
    assert not w["enclosed"]  # the opening leaks R outdoors: only the line-of-sight rule keeps cameras in
    assert w["detail_beyond_wall"] == 0  # the garden is only visible to context views: no detail cameras there
    assert w["detail_blind"] == 0  # every detail camera sees the hero position or target (same LOS rule as V)
    assert w["unmet_context_only"] > 0  # garden patches are recognised as context-only and skipped


def test_context_zero_plans_no_context_views(res):
    assert res["noctx"]["n_context"] == 0


def test_every_view_records_component_pitch_and_render_cost(res):
    assert res["a"]["all_have_pitch"]


def test_turnaround_ring_gives_the_subject_close_views_from_every_side(res):
    r = res["ring"]
    assert r["applied"] and r["hero_first"] and r["kinds"].get("ring", 0) > 0
    assert r["same_twice"]  # deterministic with the ring on
    # without the ring the subject on a 480 m floor is seen up close from the hero side only
    assert r["sides_off"]["back"] == 0 and r["sides_off"]["side"] <= 2
    assert r["sides"]["back"] >= 6 and r["sides"]["side"] >= 6
    assert min(r["meta"]["near_final"]) >= 2  # every 45 deg sector has close views (60 views in all here)
    assert r["subject_cov"] >= 0.9
    assert abs(r["meta"]["radius"] - 0.83) < 0.25  # the body + head, not the floor


def test_ring_comes_out_of_the_coverage_share_not_the_hero_share(res):
    for name in ("ring", "ring_plinth", "ring_two"):
        assert res[name]["hero_nb"][0] == res[name]["hero_nb"][1], name


def test_ring_on_a_plinth_and_around_two_subjects(res):
    p = res["ring_plinth"]
    assert p["applied"] and p["sides_off"]["back"] == 0 and p["sides"]["back"] >= 5 and p["sides"]["side"] >= 5
    t = res["ring_two"]
    assert t["applied"]
    for side in ("sides_left", "sides_right"):  # one ring around both: each gets its back seen up close
        assert t[side + "_off"]["back"] == 0 and t[side]["back"] >= 4 and t[side]["side"] >= 4, side


def test_ring_does_not_touch_scenes_it_does_not_apply_to(res):
    for name in ("ring_wall", "ring_ground", "ring_room", "ring_street", "ring_landscape", "ring_hall", "ring_street_far"):
        r = res[name]
        assert not r["applied"], (name, r)
        assert r["same_as_off"], name  # bit-identical poses to ring=0
    assert "enclosed" in res["ring_hall"]["reason"]
    assert "inside" not in res["ring_street_far"]["reason"]  # caught by the frame border or the tall surroundings


def test_extending_a_set_planned_before_the_ring(res):
    x = res["ring_extend"]
    assert x["applied"] and x["base_kept"] and x["added"] == 30
    assert 0 < x["ring"] <= round(0.3 * x["added"])  # at most its share of the added views
    assert x["hero_nb_added"] == x["hero_nb_added_off"]  # the hero share of the added views is not touched


def test_low_clutter_around_the_subject_does_not_stop_the_ring(res):
    assert res["ring_rocks"]["applied"], res["ring_rocks"]


def test_coverage_planner_poses_unchanged(res):
    c = res["coverage"]
    assert c["same_twice"] and c["hash"] == COVERAGE_POSE_HASH
    assert c["new_view_keys"] == ["pitch_deg", "render_s"]  # the only change to coverage output
    assert not c["has_subject"] and not c["has_scene_model"]
