# User intent: gate the error-driven extra-views pass (view_planner.choose_error_views) through real headless Blender on
# a synthetic scene whose splat misses one face: the views it adds must look at that face, by the cheap score and by the
# probed error (a fake prober rasterises the complete splat; nothing renders), within the probe budget, and a broken
# prober must fall back to the cheap score; a bad model.ply or a crash gives the share to coverage; a resumed pass
# reuses its saved picks. CPU only, ~40 s.
# Run: BLENDERBENCH_IT=1 uv run pytest tests/test_splat_error_blender.py -v
import json
import os
import subprocess
from pathlib import Path

import pytest

from blenderbench.config import load_config

pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (runs real headless Blender; planning only, no render)")

CHECKS = Path(__file__).resolve().parents[2] / "tools" / "splat-spike" / "tests" / "error_checks.py"
CONFIG = Path(__file__).resolve().parents[1] / "config.toml"


@pytest.fixture(scope="module")
def res():
    config = load_config(CONFIG)
    p = subprocess.run([str(config.blender_exe), "-b", "--factory-startup", "--python", str(CHECKS)],
                       capture_output=True, text=True, timeout=600)
    line = [ln for ln in p.stdout.splitlines() if ln.startswith("RESULT ")]
    assert line, "checks printed no RESULT line:\n" + p.stdout[-3000:] + p.stderr[-2000:]
    return json.loads(line[0][len("RESULT "):])


@pytest.mark.parametrize("variant", ["cheap", "probed"])
def test_error_views_look_at_what_the_splat_is_missing(res, variant):
    r = res[variant]
    assert r["n_err"] == 8 and r["n_cov"] == 8  # half of the 16 added views
    assert r["err_see_damage"] >= 7 > r["cov_see_damage"]
    assert r["err_see_damage"] > res["plain_cov_see_damage"]  # coverage alone, all 16 views


def test_probes_measure_and_decide(res):
    r = res["probed"]
    assert r["by"] == "probed error" and r["probes"]["candidates"] == 24 and r["probes"]["floor_views"] == 6
    assert r["prober_calls"] == 30 and r["prober_closed"]
    assert r["probes"]["cand_err"]["max"] > 10 * r["probes"]["floor_err"]
    assert r["selected"]["orbit"] >= 1  # viewer orbit poses join the candidates


def test_the_budget_and_a_broken_prober_fall_back_to_the_cheap_score(res):
    assert res["budget"]["probes"]["stopped"] == "budget" and res["budget"]["by"] == "cheap score"
    assert res["broken"]["probes"]["stopped"].startswith("error:") and res["broken"]["prober_closed"]
    assert res["broken"]["err_see_damage"] >= 7


def test_a_bad_model_or_a_crash_gives_the_share_to_coverage(res):
    for label in ("badply", "crash"):
        r = res[label]
        assert r["n_views"] == 16 and r["n_err"] == 0  # every added view still planned, by coverage
        assert r["failed"]
    assert res["badply"]["failed"].startswith("ValueError") and "binary_little_endian" in res["badply"]["failed"]
    assert res["crash"]["failed"].startswith("KeyError") and res["crash"]["prober_closed"]


def test_a_resumed_pass_reuses_its_picks_without_probing(res):
    r = res["resume"]
    assert r["same_views"] and r["calls"][0] == 30 and r["calls"][1] == 0 and r["resumed"] == [False, True]
    assert r["other_key_calls"] == 30
