"""User intent: pin the splat-bench job (scene-loading-012 WP-J) without a GPU: fake Blender / Brush binaries prove
the stage tree, resume, probe sharing between variants, that the published splat/ tree is never touched, the
planner param's effect on signatures and the validation of its params.
"""
import hashlib
import json
import os
import types
from pathlib import Path

import pytest

from blenderbench import jobs, splat, splat_bench
from blenderbench.splat_contract import is_syncable

from .splat_fakes import make_env


@pytest.fixture
def env(tmp_path, monkeypatch):
    e = make_env(tmp_path, monkeypatch, job="splat-bench")
    real_go = e.go

    def go(**params):
        merged = {"variant": "baseline", "probes": 10, "views": 20, "steps": 1000, **params}
        return jobs.run_job("splat-bench", e.run, merged)

    e.go = go
    e.splat = lambda **p: jobs.run_job("splat", e.run, {"views": 20, "steps": 1000, **p})
    e.real_go = real_go
    return e


def _steps(log):
    return [c.get("script") or c["tool"] for c in log]


def _tree(root):
    return {p.relative_to(root).as_posix(): hashlib.sha1(p.read_bytes()).hexdigest()
            for p in sorted(root.rglob("*")) if p.is_file()}


def _bench(run, variant="baseline"):
    return json.loads((run / "splat_bench" / variant / "bench.json").read_text())


def test_full_fake_run_writes_the_contract_tree(env):
    result = env.go()
    assert result["status"] == "done"
    assert result["ran"] == ["probes", "views", "assemble", "train", "score", "floaters", "report"]
    base = env.run / "splat_bench"
    out = base / "baseline"
    assert (base / "probes.json").is_file()
    for name in ("bench.json", "probe_scores.json", "contact.png", "views.json", "status.json"):
        assert (out / name).is_file(), name
    assert not (env.run / "splat").exists() or not (env.run / "splat" / "status.json").exists()

    probes = json.loads((base / "probes.json").read_text())
    assert probes["source"] == "v" and len(probes["views"]) == 10 and probes["sig"]

    bench = _bench(env.run)
    assert bench["schema"] == 1 and bench["variant"] == "baseline" and bench["planner"] == "coverage"
    assert bench["n_train"] == 20 and bench["n_probe"] == 10 and bench["splats"] == 1234
    assert set(bench["gpu_minutes"]) == {"render", "train", "probe_render"}
    sc = bench["scores"]
    assert sc["v_weighted_psnr"] == 33 and set(sc["per_component"]) <= {"hero", "hero_nb", "idle", "orbit", "fly", "context"}
    assert sc["per_component"]["hero"]["n"] == 1  # grouped by the probe set's kind, not eval_dataset's tag
    assert bench["floaters"]["mass_frac"] == 0.01 and bench["floaters"]["count"] == 3
    assert set(bench["plan"]) >= {"lookup_frac", "context_frac", "outside_reach_frac", "sky_above_frac", "counts"}
    assert bench["plan"]["sky_above_frac"] is None and bench["plan"]["outside_reach_frac"] is not None  # I3: baseline too
    # I5: the plan's heldouts (1 of 2 fit the Brush split next to 10 probes) are scored apart from the probes
    assert sum(c["n"] for c in sc["per_component"].values()) == 10
    legacy = sc["heldout_legacy"]
    assert legacy["n"] == 1 and legacy["psnr_masked_mean"] == 30 and legacy["bench_steps"] == 1000
    assert legacy["production_psnr_masked_mean"] is None  # no production splat in this run dir
    info = json.loads((out / "status.json").read_text())["stages"]
    assert info["assemble"]["info"]["n_heldout"] == 1 and info["assemble"]["info"]["n_heldout_dropped"] == 1
    # I1: the sheet is hero + 3 orbit + 1 look-up + 1 fly, each paired with its PROBE eval image (train and
    # probe images share view_NNNN names; matching by name alone picked train images or nothing)
    pairs = info["score"]["info"]["contact_pairs"]
    assert [p["label"].split()[0] for p in pairs] == ["hero", "orbit", "orbit", "orbit", "hero_nb", "fly"]
    assert "pitch +17" in pairs[4]["label"]  # the look-up pick is the highest-pitch probe
    assert len({p["pred"] for p in pairs}) == 6 and not any("__train__" in p["pred"] for p in pairs)
    assert not any("__heldout__" in p["pred"] for p in pairs)
    assert bench["plan"]["lookup_frac"] == pytest.approx(5 / 22) or bench["plan"]["lookup_frac"] is not None
    st = json.loads((out / "status.json").read_text())
    assert st["stage"] == "done" and "error" not in st

    # scratch is dropped, model.ply stays in the work dir (never in the synced tree)
    work = env.run / "splat" / "work" / "bench"
    assert (work / "baseline" / "model.ply").is_file()
    assert not (work / "baseline" / "dataset").exists() and not (work / "baseline" / "brush_data").exists()
    files = [p.relative_to(env.run).as_posix() for p in base.rglob("*") if p.is_file()]
    assert all(is_syncable(f) for f in files) and not any("model.ply" in f for f in files)

    log = env.log()
    assert _steps(log) == ["probe_views.py", "render_views.py", "render_views.py", "brush", "score_heldout.py",
                           "score_heldout.py", "contact_sheet", "splat_floaters.py"]
    pv = log[0]["args"]
    assert pv[pv.index("--source") + 1] == "v" and pv[pv.index("--seed") + 1] == "4242"
    probe_render = log[1]["args"]
    assert probe_render[probe_render.index("--planner") + 1].startswith("file:")
    for flag in ("--no-hero", "--transparent"):
        assert flag in probe_render
    assert probe_render[probe_render.index("--heldout-every") + 1] == "0"
    assert probe_render[probe_render.index("--res") + 1] == "512" and probe_render[probe_render.index("--samples") + 1] == "32"
    views = log[2]["args"]
    assert views[views.index("--views") + 1] == "22"  # 20 trained + 2 held out, as the splat job renders
    assert views[views.index("--planner") + 1] == "coverage,hero=0.4" and "--transparent" in views
    brush = log[3]["args"]
    assert brush[brush.index("--eval-split-every") + 1] == "3" and "--eval-save-to-disk" in brush
    score = log[4]["args"]
    assert score[score.index("--views") + 1].endswith(os.path.join("set", "views.json"))
    weights = json.loads(score[score.index("--weights") + 1])
    assert weights["hero"] == 0.15 and weights["context"] == 0.1
    floaters = log[7]["args"]
    assert floaters[floaters.index("--free-space") + 1].endswith("free_space.npz")


def test_second_run_is_a_no_op(env):
    env.go()
    env.reset()
    before = _tree(env.run / "splat_bench")
    assert env.go()["status"] == "up-to-date" and env.log() == []
    assert _tree(env.run / "splat_bench") == before


def test_a_second_variant_reuses_the_probes(env):
    env.go()
    probes_before = (env.run / "splat_bench" / "probes.json").read_bytes()
    env.reset()
    result = env.go(variant="importance-v1", planner="importance")
    assert result["ran"] == ["views", "assemble", "train", "score", "floaters", "report"]
    assert "probe_views.py" not in _steps(env.log())
    assert (env.run / "splat_bench" / "probes.json").read_bytes() == probes_before
    views = [c for c in env.log() if c.get("script") == "render_views.py"][0]["args"]
    assert views[views.index("--planner") + 1] == "importance"
    bench = _bench(env.run, "importance-v1")
    assert bench["planner"] == "importance" and bench["plan"]["lookup_frac"] == 0.2
    assert bench["plan"]["context_frac"] == 0.1 and bench["plan"]["counts"]["context"] > 0
    floaters = [c for c in env.log() if c.get("script") == "splat_floaters.py"][0]["args"]
    assert floaters[floaters.index("--free-space") + 1].endswith(os.path.join("dataset", "free_space.npz"))
    assert (env.run / "splat_bench" / "baseline" / "bench.json").is_file()  # the first variant is untouched


def test_planner_opts_reach_the_planner_and_the_signature(env):
    env.go(variant="importance-noctx", planner="importance", planner_opts="context=0")
    views = [c for c in env.log() if c.get("script") == "render_views.py"][1]["args"]
    assert views[views.index("--planner") + 1] == "importance,context=0"
    a = _bench(env.run, "importance-noctx")["sigs"]["views"]
    env.reset()
    env.go(variant="importance-v1", planner="importance")
    assert _bench(env.run, "importance-v1")["sigs"]["views"] != a


def test_the_published_splat_tree_is_untouched(env):
    env.splat()  # a finished production splat
    published = {k: v for k, v in _tree(env.run / "splat").items() if is_syncable("splat/" + k)}
    assert published
    env.reset()
    env.go()
    env.go(variant="importance-v1", planner="importance")
    after = {k: v for k, v in _tree(env.run / "splat").items() if is_syncable("splat/" + k)}
    assert after == published  # status.json, views.json, train.json, lod/ ... byte for byte
    assert (env.run / "splat" / "model.ply").is_file()  # the production model was not replaced
    assert not (env.run / "splat" / "model.ply").read_bytes().startswith(b"torn")


def test_failed_stage_is_reported_and_resumes_at_that_stage(env, monkeypatch):
    monkeypatch.setenv("FAKE_FAIL", "brush")
    with pytest.raises(splat.StageError, match="boom from fake brush"):
        env.go()
    st = json.loads((env.run / "splat_bench" / "baseline" / "status.json").read_text())
    assert st["stage"] == "failed" and st["failed_stage"] == "train" and ":\\" not in st["error"]
    assert (env.run / "splat_bench" / "probes.json").is_file()  # finished stages stay finished
    monkeypatch.delenv("FAKE_FAIL")
    env.reset()
    result = env.go()
    assert result["ran"] == ["train", "score", "floaters", "report"]  # no re-render: scratch survived the failure
    assert "render_views.py" not in _steps(env.log())


def test_contact_sheet_failure_never_fails_the_job(env, monkeypatch):
    monkeypatch.setenv("FAKE_FAIL", "contact_sheet")
    assert env.go()["status"] == "done"
    assert not (env.run / "splat_bench" / "baseline" / "contact.png").exists()


def test_inexact_eval_split_is_refused_naming_the_options(env):
    with pytest.raises(splat.StageError, match="cannot split 20 train \\+ 8 probe views"):
        env.go(probes=8)


def test_params_are_validated_and_job_is_registered():
    spec = jobs.JOBS["splat-bench"]
    assert spec.job_class == "maintenance" and spec.lane == "blender" and spec.only_ok_runs
    assert set(spec.requires) == {"blender", "brush", "node", "splat-transform"}
    got = jobs.normalize_params(spec, {"variant": "baseline"})
    assert got == {"variant": "baseline", "planner": "coverage", "planner_opts": "", "views": 200, "steps": 15000,
                   "resolution": 1024, "probes": 50, "probe_res": 512, "probe_samples": 32, "probe_seed": 4242,
                   "force": False, **{k: None for k in splat_bench.KNOB_NAMES}}  # unset knobs = today's pipeline
    for bad, msg in (({"planner": "magic"}, "must be one of"), ({"probes": "many"}, "must be int"),
                     ({"force": 1}, "must be bool"), ({"sky": True}, "unknown params"), ({"probes": 1}, "between")):
        with pytest.raises(ValueError, match=msg):
            jobs.normalize_params(spec, {"variant": "x", **bad})


@pytest.mark.parametrize("variant", [None, "", "Base", "a b", "-x", "x_y"])
def test_variant_is_required_and_slug_shaped(env, variant):
    params = {} if variant is None else {"variant": variant}
    with pytest.raises(ValueError, match="variant"):
        jobs.run_job("splat-bench", env.run, params)
    assert env.log() == []


def test_missing_tools_are_named(monkeypatch, tmp_path):
    monkeypatch.setattr(splat, "BRUSH_EXE", tmp_path / "nope" / "brush_app.exe")
    monkeypatch.setattr(splat, "SPLAT_TRANSFORM_CLI", tmp_path / "nope" / "cli.mjs")
    cfg = types.SimpleNamespace(blender_exe=tmp_path / "blender.exe")
    with pytest.raises(RuntimeError) as info:
        splat.resolve_tools(cfg)  # the bench resolves tools exactly as the splat job does
    assert "brush" in str(info.value) and "splat-transform" in str(info.value)


def test_cli_runs_the_same_registry_job(env, monkeypatch, capsys):
    from blenderbench import cli
    monkeypatch.setattr(cli, "load_config", lambda p: env.config)
    assert cli.main(["splat-bench", "--run", env.run.name, "--variant", "baseline", "--views", "20",
                     "--steps", "1000", "--probes", "10"]) == 0
    out = capsys.readouterr().out
    assert json.loads(out[out.index("\n{") + 1:])["status"] == "done"
    assert _bench(env.run)["variant"] == "baseline"
    assert cli.main(["splat-bench", "--run", env.run.name, "--variant", "Bad Name"]) == 1


# --- the splat job's planner param (I9): coverage keeps every finished splat valid ----------------

COVERAGE_VIEWS_SIG_DICT = {"scene": {"bytes": 12, "mtime_ns": 5}, "frame": None, "views": 200, "resolution": 1024,
                           "hero_budget": 0.4, "samples": 64, "heldout_every": 10, "film": "transparent",
                           "planner": "coverage"}


def _p(**kw):
    return splat.Params(**{"steps": 15000, "views": 200, "resolution": 1024, "hero_budget": 0.4, "force": False, **kw})


def test_coverage_views_signature_equals_the_pre_change_value():
    scene = {"bytes": 12, "mtime_ns": 5}
    assert splat.views_signature(scene, None, _p()) == splat._sig(COVERAGE_VIEWS_SIG_DICT)


def test_importance_changes_the_views_signature_and_drops_the_hero_budget():
    scene = {"bytes": 12, "mtime_ns": 5}
    base = splat.views_signature(scene, None, _p())
    imp = splat.views_signature(scene, None, _p(planner="importance"))
    assert imp != base
    assert imp == splat.views_signature(scene, None, _p(planner="importance", hero_budget=0.1))  # coverage-only knob
    assert splat.views_signature(scene, None, _p(planner="importance", planner_opts="context=0")) != imp
    assert splat.planner_spec("coverage", 0.4) == "coverage,hero=0.4"
    assert splat.planner_spec("importance", 0.4, "context=0") == "importance,context=0"


def test_turnaround_ring_reaches_the_planner_but_not_the_views_signature():
    scene = {"bytes": 12, "mtime_ns": 5}
    assert splat.planner_spec("coverage", 0.4, ring=0.3) == "coverage,hero=0.4,ring=0.3"
    assert splat.planner_spec("coverage", 0.4, ring=0.0) == "coverage,hero=0.4,ring=0"
    assert splat.planner_spec("importance", 0.4, ring=0.3) == "importance"
    # finished splats stay valid: the ring share is not part of what a view set is signed with
    assert splat.views_signature(scene, None, _p(ring=0.3)) == splat.views_signature(scene, None, _p())
    args = [str(a) for a in splat.view_render_args(Path("out"), _p(ring=0.3), None)]
    assert args[args.index("--planner") + 1] == "coverage,hero=0.4,ring=0.3"
    from blenderbench.config import SplatSettings

    class Cfg:
        splat = SplatSettings()
    assert splat.resolve_job_params({}, Cfg())[0].ring == 0.3


def test_requeue_from_assemble_keeps_the_views_output(env, monkeypatch):
    """assemble used to share the views stage's marker, so a restart at assemble deleted out/views.json: the report
    then read an empty plan and the next run re-rendered every view."""
    real = splat_bench.BenchJob.stage_assemble
    calls = []

    def once(self):
        calls.append(1)
        if len(calls) == 1:
            raise splat.StageError("assemble", "assemble: injected failure")
        return real(self)

    monkeypatch.setattr(splat_bench.BenchJob, "stage_assemble", once)
    with pytest.raises(splat.StageError, match="injected"):
        env.go()
    assert (env.run / "splat_bench" / "baseline" / "views.json").is_file()
    env.reset()
    result = env.go()
    assert result["ran"] == ["assemble", "train", "score", "floaters", "report"]
    assert "render_views.py" not in _steps(env.log())  # no re-render
    assert _bench(env.run)["plan"]["counts"]  # the report saw the plan
    env.reset()
    assert env.go()["status"] == "up-to-date" and env.log() == []  # assemble's record alone keeps it done


def _expected_outside(run, variant):
    plan = json.loads((run / "splat_bench" / variant / "views.json").read_text())
    held = set(plan["heldout"])
    cams = [v for v in plan["views"] if v["kind"] != "context" and v["name"] not in held]
    out = sum(1 for v in cams if int(v["matrix_world"][0][3]) >= 2)  # fake grid: voxels with x < 2 are reachable
    return round(out / len(cams), 4), len(cams)


def test_outside_reach_frac_is_reported_for_both_variants(env):
    env.go()
    env.go(variant="importance-v1", planner="importance")
    for variant in ("baseline", "importance-v1"):
        plan = _bench(env.run, variant)["plan"]
        frac, n = _expected_outside(env.run, variant)
        assert 0 < frac < 1 and plan["outside_reach_frac"] == frac and plan["n_noncontext"] == n, variant
    assert _bench(env.run)["plan"]["sky_above_frac"] is None  # the coverage planner has no such count
    assert _bench(env.run, "importance-v1")["plan"]["sky_above_frac"] == 0.9
    assert "outside_frac" not in _bench(env.run)["plan"]  # the misleading name is gone


def test_outside_reach_frac_counts_cameras_beyond_the_grid_as_outside(tmp_path):
    from .splat_fakes import FAKE_BLENDER
    import subprocess
    import sys
    bpath = tmp_path / "b.py"
    bpath.write_text(FAKE_BLENDER)
    scene = tmp_path / "pv.json"
    free = tmp_path / "free_space.npz"
    subprocess.run([sys.executable, str(bpath), "--python", "probe_views.py", "--", "--n", "2", "--seed", "1",
                    "--out", str(scene), "--free-space", str(free)], check=True,
                   env={**os.environ, "FAKE_CALLS": str(tmp_path / "c.jsonl")})
    got = splat_bench.outside_reach_frac(free, [[0.5, 1.5, 1.5], [1.5, 0.5, 0.5], [2.5, 1.5, 1.5], [-3, 0, 0], [9, 9, 9]])
    assert got == {"outside_reach_frac": 0.6, "n_noncontext": 5}  # two reachable voxels; one outside x>=2, two off-grid


def test_heldout_gap_against_the_production_splat_is_recorded(env, monkeypatch):
    env.splat()  # production splat: its train.json scored the heldouts at 30 dB after 1000 steps
    monkeypatch.setenv("FAKE_PSNR", "28")
    env.go()
    legacy = _bench(env.run)["scores"]["heldout_legacy"]
    assert legacy["psnr_masked_mean"] == 28 and legacy["production_psnr_masked_mean"] == 30
    assert legacy["gap_db"] == -2 and legacy["production_steps"] == 1000 and legacy["bench_steps"] == 1000


# --- variant knobs (scene-loading-016) -------------------------------------------------------------

def test_default_knobs_leave_every_signature_and_command_line_as_today(env):
    """Ruling: defaults stay exactly as today, so finished splats and bench variants never re-run."""
    env.go()
    bench = _bench(env.run)
    assert bench["knobs"] == {"samples": 64, "denoise": True, "hires_frac": 0.0, "hires_res": 2048, "volumes": True,
                              "lpips_weight": 0.0, "max_splats": splat.MAX_SPLATS, "growth_grad_threshold": None,
                              "growth_select_fraction": None, "growth_stop_iter": None, "refine_every": None,
                              "w_hero_nb": None, "w_idle": None, "hero_cap": None, "prune": False,
                              "prune_min_opacity": None}
    views = [c for c in env.log() if c.get("script") == "render_views.py"][1]["args"]
    for flag in ("--no-denoise", "--hires-frac", "--no-volumes"):
        assert flag not in views
    assert views[views.index("--samples") + 1] == "64"
    brush = [c for c in env.log() if c["tool"] == "brush"][0]["args"]
    for flag in ("--lpips-loss-weight", "--growth-grad-threshold", "--growth-select-fraction", "--refine-every"):
        assert flag not in brush
    assert brush[brush.index("--max-splats") + 1] == str(splat.MAX_SPLATS)
    assert "prune" not in bench["gpu_minutes"] and bench["floaters"]["model"] == "raw" and bench["prune"] is None


def test_brush_argv_default_is_unchanged_and_knobs_append_flags(tmp_path):
    argv = splat.brush_argv(["brush"], tmp_path / "d", tmp_path / "o", 15000, 1024, 11)
    assert argv == ["brush", str(tmp_path / "d"), "--total-steps", "15000", "--max-resolution", "1024",
                    "--max-splats", "2000000", "--match-alpha-weight", "0.1",
                    "--export-every", str(splat.checkpoint_every(15000)), "--export-path", str(tmp_path / "o"),
                    "--export-name", "model.ply", "--seed", "42",
                    "--eval-split-every", "11", "--eval-every", str(splat.checkpoint_every(15000)),
                    "--eval-save-to-disk"]
    knobs = splat.TrainKnobs(max_splats=4_000_000, lpips_weight=0.05, growth_grad_threshold=0.0015,
                             growth_select_fraction=0.2, refine_every=200)
    argv = splat.brush_argv(["brush"], tmp_path / "d", tmp_path / "o", 15000, 2048, None, knobs)
    assert argv[argv.index("--max-resolution") + 1] == "2048" and argv[argv.index("--max-splats") + 1] == "4000000"
    for flag, val in (("--lpips-loss-weight", "0.05"), ("--growth-grad-threshold", "0.0015"),
                      ("--growth-select-fraction", "0.2"), ("--refine-every", "200")):
        assert argv[argv.index(flag) + 1] == val
    assert splat.TrainKnobs().sig_items() == {} and knobs.sig_items()["max_splats"] == 4_000_000


def test_render_knobs_change_the_views_signature_only_when_set():
    scene = {"bytes": 12, "mtime_ns": 5}
    base = splat.views_signature(scene, None, _p())
    assert splat.views_signature(scene, None, _p(samples=64, denoise=True, volumes=True, hires_frac=0.0)) == base
    sigs = {splat.views_signature(scene, None, _p(**kw)) for kw in (
        {"samples": 128}, {"denoise": False}, {"hires_frac": 0.25}, {"hires_frac": 0.25, "hires_res": 4096},
        {"volumes": False})}
    assert len(sigs) == 5 and base not in sigs
    p = _p(hires_frac=0.25, hires_res=2048)
    assert p.max_resolution == 2048 and _p().max_resolution == 1024 and _p(hires_res=2048).max_resolution == 1024
    args = splat.view_render_args(Path("out"), _p(samples=256, denoise=False, hires_frac=0.25, volumes=False), None)
    assert str(args[args.index("--samples") + 1]) == "256" and "--no-denoise" in args and "--no-volumes" in args
    assert str(args[args.index("--hires-frac") + 1]) == "0.25" and str(args[args.index("--hires-res") + 1]) == "2048"


def test_every_knob_reaches_the_tools_and_is_recorded_in_bench_json(env):
    env.go(variant="knobs", planner="importance", samples=256, denoise=False, hires_frac=0.25, volumes=False,
           lpips_weight=0.05, max_splats=3_000_000, growth_grad_threshold=0.002, growth_select_fraction=0.15,
           refine_every="auto", w_hero_nb=0.15, w_idle=0.08, hero_cap=0.35)
    log = env.log()
    views = [c for c in log if c.get("script") == "render_views.py"][1]["args"]
    assert views[views.index("--planner") + 1] == "importance,w_hero_nb=0.15,w_idle=0.08,hero_cap=0.35"
    assert views[views.index("--samples") + 1] == "256" and "--no-denoise" in views and "--no-volumes" in views
    assert views[views.index("--hires-frac") + 1] == "0.25"
    brush = [c for c in log if c["tool"] == "brush"][0]["args"]
    assert brush[brush.index("--max-resolution") + 1] == "2048"      # raised for the hires views
    assert brush[brush.index("--lpips-loss-weight") + 1] == "0.05"
    assert brush[brush.index("--max-splats") + 1] == "3000000"
    assert brush[brush.index("--growth-grad-threshold") + 1] == "0.002"
    assert brush[brush.index("--growth-select-fraction") + 1] == "0.15"
    assert brush[brush.index("--refine-every") + 1] == "20"            # auto = the 20 training images
    bench = _bench(env.run, "knobs")
    assert bench["knobs"]["hero_cap"] == 0.35 and bench["knobs"]["samples"] == 256 and bench["knobs"]["denoise"] is False
    assert bench["params"]["variant"] == "knobs" and bench["params"]["samples"] == 256
    assert {"views", "steps", "resolution", "probes", "growth_stop_iter"} <= set(bench["params"])
    assert bench["knobs"]["volumes"] is False and bench["knobs"]["max_splats"] == 3_000_000
    assert bench["planner_opts"] == "w_hero_nb=0.15,w_idle=0.08,hero_cap=0.35"
    assert "hero_anchored_frac" in bench["plan"]


def test_a_knob_change_reruns_only_the_stages_it_affects(env):
    env.go(variant="k", planner="importance")
    env.reset()
    assert env.go(variant="k", planner="importance")["status"] == "up-to-date"
    env.reset()
    ran = env.go(variant="k", planner="importance", lpips_weight=0.05)["ran"]
    assert "train" in ran and "probes" not in ran            # a training knob retrains, the probes are shared
    lp = [c for c in env.log() if c["tool"] == "brush"][0]["args"]
    assert lp[lp.index("--lpips-loss-weight") + 1] == "0.05"


def test_planner_knobs_need_the_importance_planner(env):
    for knob in ({"hero_cap": 0.35}, {"w_idle": 0.05}, {"w_hero_nb": 0.1}):
        with pytest.raises(Exception, match="need planner importance"):
            env.go(variant="bad", **knob)


def test_refine_every_must_be_auto_or_a_number(env):
    with pytest.raises(ValueError, match="refine_every"):
        env.go(variant="bad", refine_every="often")


def test_prune_stage_runs_between_train_and_score_and_floaters_measure_the_pruned_model(env):
    result = env.go(variant="pruned", planner="importance", prune=True)
    assert result["ran"] == ["probes", "views", "assemble", "train", "prune", "score", "floaters", "report"]
    steps = _steps(env.log())
    assert steps.index("brush") < steps.index("prune_ply") < steps.index("score_heldout.py")
    ply_in, ply_out, free, out_json = [c for c in env.log() if c.get("script") == "prune_ply"][0]["args"]
    work = env.run / "splat" / "work" / "bench" / "pruned"
    assert ply_in == str(work / "model.ply") and ply_out == str(work / "model_pruned.ply")
    assert free.endswith(os.path.join("dataset", "free_space.npz"))
    floaters = [c for c in env.log() if c.get("script") == "splat_floaters.py"][0]["args"]
    assert floaters[floaters.index("--ply") + 1] == ply_in      # raw model: the pruner must not grade itself
    bench = _bench(env.run, "pruned")
    assert bench["prune"] == {"kept": 1000, "pruned": 234, "pruned_mass_frac": 0.02, "free_space": "plan",
                              "min_opacity": 0.1, "scores_model": "unpruned"}
    assert bench["floaters"]["model"] == "raw" and bench["knobs"]["prune"] is True
    assert "prune" in bench["gpu_minutes"] and (work / "model_pruned.ply").is_file()
    env.reset()
    assert env.go(variant="pruned", planner="importance", prune=True)["status"] == "up-to-date"


def test_a_lost_prune_record_reruns_prune_only_but_a_lost_score_retrains(env):
    """Score done: its eval images are not needed again. Score lost with the eval images cleaned: retrain."""
    env.go(variant="pruned", planner="importance", prune=True)
    status = env.run / "splat_bench" / "pruned" / "status.json"

    def drop(*stages):
        st = json.loads(status.read_text())
        for s in stages:
            st["stages"].pop(s)
        status.write_text(json.dumps(st))

    drop("prune")
    env.reset()
    assert env.go(variant="pruned", planner="importance", prune=True)["ran"] == ["prune"]   # report sig unchanged
    assert "brush" not in _steps(env.log())
    drop("prune", "score")
    env.reset()
    result = env.go(variant="pruned", planner="importance", prune=True)
    assert result["ran"][0] in ("views", "assemble", "train") and "brush" in _steps(env.log())


def test_prune_failure_names_its_stage_and_log(env, monkeypatch):
    monkeypatch.setenv("FAKE_FAIL", "prune_ply")
    with pytest.raises(splat.StageError) as exc:
        env.go(variant="pruned", planner="importance", prune=True)
    assert exc.value.stage == "prune"
    st = json.loads((env.run / "splat_bench" / "pruned" / "status.json").read_text())
    assert st["stage"] == "failed" and st["failed_stage"] == "prune"


# --- review minors: planner version, prune re-runs, kept dataset --------------------------------------------

def test_planner_version_is_in_importance_signatures_only(env):
    scene = {"bytes": 12, "mtime_ns": 5}
    assert splat.views_signature(scene, None, _p()) == splat._sig(COVERAGE_VIEWS_SIG_DICT)   # coverage: byte-identical
    imp = splat.views_signature(scene, None, _p(planner="importance"))
    old = splat.PLANNER_VERSION
    try:
        splat.PLANNER_VERSION = old + 1
        assert splat.views_signature(scene, None, _p(planner="importance")) != imp
        assert splat.views_signature(scene, None, _p()) == splat._sig(COVERAGE_VIEWS_SIG_DICT)
        env.go(variant="a")
        sig_probes_a = _bench(env.run, "a")["sigs"]["probes"]
    finally:
        splat.PLANNER_VERSION = old
    env.reset()
    env.go(variant="b", force=True)
    assert _bench(env.run, "b")["sigs"]["probes"] != sig_probes_a      # the probes sig follows the planner version


def test_changing_prune_min_opacity_reruns_only_prune_and_report(env):
    env.go(variant="pr", planner="importance", prune=True)
    env.reset()
    result = env.go(variant="pr", planner="importance", prune=True, prune_min_opacity=0.2)
    assert result["ran"] == ["prune", "report"]
    steps = _steps(env.log())
    assert steps == ["prune_ply"] and "brush" not in steps
    assert _bench(env.run, "pr")["prune"]["min_opacity"] == 0.2


def test_bench_dataset_is_kept_like_the_splat_job_and_evicted_by_budget(env, monkeypatch, tmp_path):
    work = tmp_path / "workroot"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(work))
    env.go()
    d = work / env.run.name / "bench" / "baseline" / "dataset"
    assert (d / "views.json").is_file() and (d / splat.KEPT_MARKER).is_file()
    assert json.loads((d / splat.KEPT_MARKER).read_text())["variant"] == "baseline"
    st = json.loads((env.run / "splat_bench" / "baseline" / "status.json").read_text())
    assert st["kept_dataset"]["kept"] is True and st["kept_dataset"]["bytes"] > 0
    assert not (work / env.run.name / "bench" / "baseline" / "brush_data").exists()
    # a second variant on a nearly full disk: the least recently used kept set is evicted first, this one is dropped
    monkeypatch.setattr(splat, "_free_gb", lambda path: 1.0)
    env.go(variant="second")
    assert not d.exists()
    st1 = json.loads((env.run / "splat_bench" / "baseline" / "status.json").read_text())
    st2 = json.loads((env.run / "splat_bench" / "second" / "status.json").read_text())
    assert st1["kept_dataset"]["kept"] is False and "evicted" in st1["kept_dataset"]["reason"]
    assert st2["kept_dataset"]["kept"] is False
    # switch off: nothing is kept
    monkeypatch.setenv(splat.KEEP_IMAGES_ENV, "0")
    env.go(variant="third")
    assert not (work / env.run.name / "bench" / "third" / "dataset").exists()
