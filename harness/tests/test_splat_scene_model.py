# User intent: gate scene_model.py (V sampler, free space, importance box) on synthetic scenes through real headless
# Blender in seconds; no real scene, no GPU. Run: BLENDERBENCH_IT=1 uv run pytest tests/test_splat_scene_model.py -v
import json
import os
import subprocess
from pathlib import Path

import pytest

from blenderbench.config import load_config

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (runs real headless Blender, a few seconds per scene)")

CHECKS = Path(__file__).resolve().parents[2] / "tools" / "splat-spike" / "tests" / "scene_model_checks.py"
CONFIG = Path(__file__).resolve().parents[1] / "config.toml"


@pytest.fixture(scope="module")
def res():
    config = load_config(CONFIG)
    p = subprocess.run([str(config.blender_exe), "-b", "--factory-startup", "--python", str(CHECKS)],
                       capture_output=True, text=True, timeout=280)
    line = [ln for ln in p.stdout.splitlines() if ln.startswith("RESULT ")]
    assert line, "checks printed no RESULT line:\n" + p.stdout[-3000:] + p.stderr[-2000:]
    return json.loads(line[0][len("RESULT "):])


def test_floor_plus_cube_subject_is_local(res):
    a = res["a"]
    assert a["method"] == "importance-v1"
    assert a["ratio"] < 3  # importance radius / hero distance (a 480 m floor must not set the box)
    assert a["far_floor_importance"] < 0.10  # importance on floor beyond 3 hero distances
    assert a["hit_frac"] > 0.05


def test_v_has_look_up_views_and_a_low_component(res):
    e = res["e"]
    assert e["frac_gt5"] >= 0.10  # ruling 5: a good share of V looks up, on a small subject on a floor too
    assert e["n_low"] > 0 and e["low_gt5"] == e["n_low"]


def test_ground_is_found_under_a_subject_on_a_stand(res):
    h = res["h"]
    assert h["ground_method"] == "ring-q25"
    assert abs(h["ground_z"] - 0.0) <= h["f_cell"]  # floor at z = 0, 2.35 m below the hero target
    assert h["viewer_dist_ground"] == h["ground_z"]
    assert h["subject_height"] > 4.0


def test_low_cameras_hug_the_floor_and_look_up(res):
    h = res["h"]
    assert h["n_low"] >= 54  # of 60 asked
    assert h["low_h_frac_max"] <= 0.2  # within 0.2 x subject height of the floor
    assert h["low_in_band"] == h["n_low"] and h["low_pitch_min"] > 5


def test_orbit_context_idle_cover_evenly(res):
    h = res["h"]
    assert h["orbit_n"] >= 48 and h["orbit_max_gap"] < 30
    assert all(12 <= k <= 20 for k in h["orbit_u_hist"])  # equal-area elevation quartiles of 64
    assert h["ctx_max_gap"] < 30 and h["idle_max_gap"] < 30


def test_sampler_is_deterministic(res):
    assert res["g"]["same_seed_identical"] and res["g"]["other_seed_differs"]


def test_sealed_room_does_not_leak_and_context_stays_outside(res):
    r = res["room"]["sealed"]
    assert r["enclosed"]
    assert r["non_context_outside"] == 0  # ruling 4
    assert r["n_context"] > 0 and r["context_inside"] == 0  # ruling 7
    assert r["outside_frac"] <= 0.05


def test_open_window_outside_cameras_need_line_of_sight(res):
    r = res["room"]["open"]
    assert not r["enclosed"]
    assert r["reachable_voxels"] > res["room"]["sealed"]["reachable_voxels"]
    assert r["non_context_outside_blind"] == 0
    assert r["context_inside"] == 0


def test_hero_looking_at_sky_falls_back_to_bounds(res):
    assert res["c"]["method"] == "bounds-fallback"


def test_no_hero_method(res):
    assert res["d"]["method"] == "no-hero"
    assert "hero" not in res["d"]["components"]


def test_free_space_file_has_contract_keys(res):
    need = {"origin", "cell", "dims", "occupied", "reachable", "volume_mask", "particle_mask", "clearance"}
    assert need <= set(res["free_space"]["keys"])
    assert res["free_space"]["occ_voxels"] > 0
