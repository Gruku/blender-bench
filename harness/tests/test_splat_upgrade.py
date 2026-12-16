# User intent: pin the in-place splat upgrade (splat_upgrade.py) with fake tools: only the new views render, training
# continues the finished model from its step with the schedule carried over, the finished splat keeps serving until the
# upgrade is promoted, and every failure (a stage, a worse result, a kill mid-promotion) leaves it intact or recovers.
import json
import os

import pytest

from blenderbench import jobs, splat, splat_upgrade as su
from .splat_fakes import make_env


@pytest.fixture
def env(tmp_path, monkeypatch):
    return make_env(tmp_path, monkeypatch)


def _upgrade(env, **params):
    return jobs.run_job("splat-upgrade", env.run, {"views": 30, "steps": 2000, **params})


def _status(env):
    return json.loads((env.run / "splat" / "status.json").read_text())


def _snapshot(env):
    """Bytes of every served splat file: the finished splat as the viewer and the vote gate see it."""
    out = env.run / "splat"
    files = sorted(p for p in out.rglob("*") if p.is_file() and "work" not in p.relative_to(out).parts
                   and p.name != "status.json")
    return {p.relative_to(out).as_posix(): p.read_bytes() for p in files}


def _calls(env, tool, script=None):
    return [c for c in env.log() if c["tool"] == tool and (script is None or c.get("script") == script)]


def _opt(args, name):
    return args[args.index(name) + 1] if name in args else None


def test_continue_lr_follows_the_full_length_schedule():
    lr = su.brush_continue_lr(40000, 60000)
    assert lr["lr_mean"] == pytest.approx(2e-5 * (1e-6 / 2e-5) ** (40000 / 60000))
    # Brush decays per step by (end / start) ** (1 / total) and runs total - start steps from --start-iter
    decay = (lr["lr_mean_end"] / lr["lr_mean"]) ** (1 / 60000)
    assert lr["lr_mean"] * decay ** 20000 == pytest.approx(1e-6)
    decay_s = (lr["lr_scale_end"] / lr["lr_scale"]) ** (1 / 60000)
    assert lr["lr_scale"] * decay_s ** 20000 == pytest.approx(6e-3)
    with pytest.raises(ValueError):
        su.brush_continue_lr(60000, 60000)


def test_upgrade_renders_only_new_views_and_continues_training(env, tmp_path, monkeypatch):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))
    monkeypatch.setenv(splat.KEEP_SAFETY_FREE_GB_ENV, "0")
    env.go()
    base_views = json.loads((env.run / "splat" / "views.json").read_text())
    n_base = len(base_views["views"])
    base_model = (disk / env.run.name / "model.ply").read_bytes()
    env.reset()
    monkeypatch.setenv("FAKE_BRUSH_SPLATS", "5678")
    result = _upgrade(env)
    assert result["status"] == "done" and result["upgraded"]["views"] == 30

    (render,) = _calls(env, "blender", "render_views.py")
    args = render["args"]
    assert _opt(args, "--extend").endswith("views.json") and _opt(args, "--reuse-from").endswith("dataset")
    assert int(_opt(args, "--views")) == splat.total_views(30) > n_base
    assert not _calls(env, "blender", "sky_equirect.py")  # the sky does not change
    (brush,) = _calls(env, "brush")
    b = brush["args"]
    assert _opt(b, "--start-iter") == "1000" and _opt(b, "--total-steps") == "2000"
    assert float(_opt(b, "--lr-mean")) == pytest.approx(su.brush_continue_lr(1000, 2000)["lr_mean"])
    assert _opt(b, "--growth-stop-iter") == str(1000 + 5000)  # growth reopens after the finished model's step
    assert brush["init_ply"] == base_model.decode("latin-1")  # Brush starts from the finished model

    st = _status(env)
    assert st["stage"] == "done" and st["n_views"] == 30 and st["steps"] == 2000 and st["quality"] == "ok"
    up = st["upgrade"]
    assert up["state"] == "done" and up["views"] == 30 and up["steps"] == 2000
    assert up["from"]["views"] == 20 and up["from"]["steps"] == 1000 and up["from"]["splats"] == 1234
    assert up["stages"]["views"]["reused_views"] == n_base and up["stages"]["views"]["rendered_views"] == splat.total_views(30) - n_base
    assert "upgrade_attempt" not in st and "published_at" not in st
    views = json.loads((env.run / "splat" / "views.json").read_text())
    assert [v["name"] for v in views["views"][:n_base]] == [v["name"] for v in base_views["views"]]
    assert set(base_views["heldout"]) <= set(views["heldout"])  # finished QA views stay held out
    assert views["viewer"]["splat"] == {"views": 30, "steps": 2000, "resolution": 1024, "samples": splat.SAMPLES,
                                        "from": up["from"], "error_views": up["error_views"]}  # error share on by default
    train = json.loads((env.run / "splat" / "train.json").read_text())
    assert train["steps"] == 2000 and train["splats"] == 5678 and train["upgrade"]["start_step"] == 1000
    # the upgraded set is now the run's kept dataset; the staging area and the old LOD are gone
    work = disk / env.run.name
    assert len(list((work / "dataset" / "images").iterdir())) == splat.total_views(30)
    assert st["kept_dataset"]["kept"] is True
    assert not (work / su.UPGRADE_DIR).exists() and not (env.run / "splat" / "lod.prev").exists()
    assert (work / "model.ply").read_bytes() != base_model

    # a plain splat job with the same defaults leaves the upgrade alone
    env.reset()
    assert env.go()["status"] == "up-to-date"
    assert _status(env)["steps"] == 2000
    # and a second upgrade to the same target is a no-op
    assert _upgrade(env)["status"] == "up-to-date"


def test_a_plain_job_that_rebuilds_the_base_drops_the_upgrade(env, monkeypatch):
    env.go()
    _upgrade(env)
    env.reset()
    env.go(force=True)
    st = _status(env)
    assert "upgrade" not in st and st["n_views"] == 20 and st["steps"] == 1000
    # a failed attempt is forgotten too: its staged result belongs to the old base
    monkeypatch.setenv("FAKE_FAIL", "splat-transform")
    with pytest.raises(splat.StageError):
        _upgrade(env, views=40, steps=3000)
    monkeypatch.delenv("FAKE_FAIL")
    env.go(force=True)
    assert "upgrade_attempt" not in _status(env)


@pytest.mark.parametrize("tool", ["brush", "splat-transform", "render_views.py"])
def test_a_failed_upgrade_leaves_the_finished_splat_untouched(env, monkeypatch, tool):
    env.go()
    before, st0 = _snapshot(env), _status(env)
    monkeypatch.setenv("FAKE_FAIL", tool)
    with pytest.raises(splat.StageError):
        _upgrade(env)
    assert _snapshot(env) == before
    st = _status(env)
    for key in ("stage", "quality", "steps", "n_views", "stages"):
        assert st[key] == st0[key]
    assert "upgrade" not in st
    att = st["upgrade_attempt"]
    assert att["state"] == "failed" and att["views"] == 30 and "boom" in att["error"]
    assert att["failed_stage"] == {"brush": "trained", "splat-transform": "lod", "render_views.py": "views"}[tool]
    assert ":\\" not in att["error"] and "/Users/" not in att["error"]  # no runner paths leave the runner
    # the next attempt resumes the staged stages and promotes
    monkeypatch.delenv("FAKE_FAIL")
    env.reset()
    result = _upgrade(env)
    assert result["status"] == "done"
    ran = [c.get("script") or c["tool"] for c in env.log()]
    assert ("render_views.py" in ran) == (tool == "render_views.py")  # renders done before a later failure stay
    assert _status(env)["upgrade"]["state"] == "done" and "upgrade_attempt" not in _status(env)


def test_a_worse_upgrade_is_rejected_and_the_finished_splat_stays(env, monkeypatch):
    env.go()
    before = _snapshot(env)
    monkeypatch.setenv("FAKE_PSNR", "5")  # below the clear-failure threshold: low_quality
    with pytest.raises(splat.StageError, match="worse"):
        _upgrade(env)
    assert _snapshot(env) == before
    st = _status(env)
    assert st["quality"] == "ok" and "upgrade" not in st
    assert st["upgrade_attempt"]["state"] == "rejected" and st["upgrade_attempt"]["quality"] == "low_quality"


def test_a_kill_mid_promotion_is_finished_by_the_next_run(env, monkeypatch):
    env.go()
    real_move = su.move_atomic
    calls = []

    def dying_move(src, dst):
        calls.append(dst.name)
        if dst.name == "model.ply" and len(calls) == 2:
            raise KeyboardInterrupt  # the process is killed after the LOD went in
        return real_move(src, dst)

    monkeypatch.setattr(su, "move_atomic", dying_move)
    with pytest.raises(KeyboardInterrupt):
        _upgrade(env)
    assert _status(env)["upgrade_attempt"]["state"] == "promoting"
    env.reset()
    result = _upgrade(env)
    assert result["status"] == "done" and not env.log()  # nothing re-rendered or re-trained
    st = _status(env)
    assert st["upgrade"]["state"] == "done" and st["n_views"] == 30 and st["upgrade"]["from"]["views"] == 20


def test_refusals(env):
    with pytest.raises(su.UpgradeRefused, match="no finished splat"):
        _upgrade(env)
    env.go(steps=2000)
    with pytest.raises(su.UpgradeRefused, match="choose more steps"):
        _upgrade(env, views=30, steps=2000)  # more views without more steps: nothing to continue
    with pytest.raises(su.UpgradeRefused, match="below the finished 1024 px"):
        _upgrade(env, steps=3000, resolution=768)
    with pytest.raises(su.UpgradeRefused, match="below the finished"):
        _upgrade(env, steps=3000, samples=8)
    (env.run / "scene.blend").write_bytes(b"BLENDER-fake-changed")
    with pytest.raises(su.UpgradeRefused, match="no longer matches"):
        _upgrade(env)


def test_refuses_an_importance_splat_and_a_missing_model(env):
    env.go()
    st = _status(env)
    (env.run / "splat" / "model.ply").unlink()
    with pytest.raises(su.UpgradeRefused, match="model.ply"):
        _upgrade(env)
    st["planner"] = "importance"
    (env.run / "splat" / "status.json").write_text(json.dumps(st))
    with pytest.raises(su.UpgradeRefused, match="coverage"):
        _upgrade(env)


def test_failed_upgrade_renders_are_visible_to_the_keep_budget(env, tmp_path, monkeypatch):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))
    monkeypatch.setenv(splat.KEEP_SAFETY_FREE_GB_ENV, "0")
    env.go()
    monkeypatch.setenv("FAKE_FAIL", "brush")
    with pytest.raises(splat.StageError):
        _upgrade(env)
    kept = {p.relative_to(disk).as_posix(): meta for _at, p, meta in splat.kept_datasets(disk)}
    staged = f"{env.run.name}/{su.UPGRADE_DIR}/dataset"
    assert staged in kept and kept[staged]["upgrade"] is True
    # evicting it never touches the run's own kept_dataset record (that is about the finished set)
    record = _status(env)["kept_dataset"]
    splat._evict(disk / staged, kept[staged])
    assert _status(env)["kept_dataset"] == record and not (disk / staged).exists()


def test_job_registry_and_params():
    spec = jobs.JOBS["splat-upgrade"]
    assert spec.job_class == "maintenance" and spec.lane == "blender" and spec.only_ok_runs
    assert jobs.normalize_params(spec, {}) == {"views": None, "steps": None, "resolution": None, "samples": None,
                                               "growth_steps": None, "error_frac": None, "error_probes": None,
                                               "error_probe_minutes": None, "anchors": None, "anchor_frac": None,
                                               "anchor_views": None, "force": False}
    assert jobs.normalize_params(spec, {"error_frac": 0.25})["error_frac"] == 0.25
    for bad in ({"resolution": 4096}, {"error_frac": 1.5}, {"error_probes": 1000}, {"error_probe_minutes": -1}):
        with pytest.raises(ValueError):
            jobs.normalize_params(spec, bad)
    with pytest.raises(ValueError):
        jobs.normalize_params(spec, {"resolution": 4096})
    with pytest.raises(ValueError):
        jobs.normalize_params(spec, {"views": 5})


def test_a_resolution_or_samples_increase_renders_every_view_and_keeps_the_poses(env, tmp_path, monkeypatch):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))
    monkeypatch.setenv(splat.KEEP_SAFETY_FREE_GB_ENV, "0")
    env.go()
    base_views = json.loads((env.run / "splat" / "views.json").read_text())
    env.reset()
    result = _upgrade(env, resolution=2048, samples=128)
    assert result["status"] == "done"
    (render,) = _calls(env, "blender", "render_views.py")
    args = render["args"]
    assert _opt(args, "--res") == "2048" and _opt(args, "--samples") == "128"
    assert "--reuse-from" not in args and _opt(args, "--extend")  # nothing reusable, the poses still are
    (brush,) = _calls(env, "brush")
    assert _opt(brush["args"], "--max-resolution") == "2048" and _opt(brush["args"], "--start-iter") == "1000"
    st = _status(env)
    assert st["resolution"] == 2048 and st["upgrade"]["samples"] == 128
    assert st["upgrade"]["stages"]["views"]["rendered_views"] == splat.total_views(30)
    assert st["upgrade"]["root"] == {"views": 20, "steps": 1000, "resolution": 1024, "samples": splat.SAMPLES}
    views = json.loads((env.run / "splat" / "views.json").read_text())
    assert [v["matrix_world"] for v in views["views"][:len(base_views["views"])]] == \
        [v["matrix_world"] for v in base_views["views"]]
    # a plain job stays up to date and keeps the upgraded resolution; a further upgrade still finds its base current
    env.reset()
    assert env.go()["status"] == "up-to-date" and _status(env)["resolution"] == 2048
    assert _upgrade(env, steps=3000, resolution=2048, samples=128)["status"] == "done"
    assert _status(env)["upgrade"]["from"]["resolution"] == 2048


def test_plan_shows_levers_estimate_and_the_rerender_tradeoff(env, tmp_path, monkeypatch):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))
    monkeypatch.setenv(splat.KEEP_SAFETY_FREE_GB_ENV, "0")
    none = su.plan_upgrade(env.run, {}, env.config)
    assert none["eligible"] is False and "no finished splat" in none["reason"]
    env.go()
    st = _status(env)
    st["kept_dataset"] = {**st["kept_dataset"], "bytes": 120 * 2 ** 20, "files": 100}  # 1.2 MB a view, as at 1024 px
    (env.run / "splat" / "status.json").write_text(json.dumps(st))
    plan = su.plan_upgrade(env.run, {}, env.config)
    assert plan["eligible"] and plan["base"]["views"] == 20 and plan["base"]["renders_kept"]
    assert plan["defaults"] == {"views": 600, "steps": 60000, "resolution": 1024, "samples": splat.SAMPLES}
    assert plan["target"] == plan["defaults"]
    assert plan["levers"]["resolution"] == [1024, 1536, 2048] and 600 in plan["levers"]["views"]
    est = plan["estimate"]
    n_base = plan["base"]["n_rendered"]
    assert not est["rerender_all"] and est["rerender_reason"] is None
    assert est["render_views"] == splat.total_views(600) - n_base and est["reuse_views"] == n_base
    assert est["minutes"]["total"] >= 0
    assert est["disk_gb"] == pytest.approx(splat.total_views(600) * 1.2 / 1024, abs=0.01)
    hi = su.plan_upgrade(env.run, {"resolution": 2048}, env.config)["estimate"]
    assert hi["rerender_all"] and hi["render_views"] == splat.total_views(600) and "render again" in hi["rerender_reason"]
    assert hi["disk_gb"] == pytest.approx(est["disk_gb"] * 4, rel=0.01)
    assert hi["minutes"]["render"] >= est["minutes"]["render"]
    bad = su.plan_upgrade(env.run, {"steps": 1000}, env.config)
    assert bad["eligible"] is False and "more steps" in bad["reason"]


def test_an_upgrade_that_reuses_the_kept_renders_renews_them(env, tmp_path, monkeypatch):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))
    monkeypatch.setenv(splat.KEEP_SAFETY_FREE_GB_ENV, "0")
    env.go()
    marker = disk / env.run.name / "dataset" / splat.KEPT_MARKER
    marker.write_text(json.dumps({**json.loads(marker.read_text()), "kept_at": "2026-01-01T00:00:00+00:00"}))
    monkeypatch.setenv("FAKE_FAIL", "brush")  # stop after the views: the base set stays the run's kept set
    with pytest.raises(splat.StageError):
        _upgrade(env)
    assert json.loads(marker.read_text())["kept_at"] > "2026-11-01"


def test_plan_says_whether_the_renders_are_kept_and_what_dropping_them_costs(env, tmp_path, monkeypatch):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))
    monkeypatch.setenv(splat.KEEP_SAFETY_FREE_GB_ENV, "0")
    env.go()
    plan = su.plan_upgrade(env.run, {}, env.config)
    r = plan["renders"]
    assert r["kept"] is True and r["reason"] is None and r["soft_gb"] == 30.0 and r["hard_gb"] == 60.0 and r["soft_hours"] == 72.0 and r["sets"] == 1
    st = _status(env)
    st["kept_dataset"]["kept"] = False
    splat._evict(disk / env.run.name / "dataset", {"run": str(env.run)}, "evicted: unused 72 h while over the 30 GB soft limit")
    plan = su.plan_upgrade(env.run, {}, env.config)
    assert plan["renders"]["kept"] is False and plan["renders"]["reason"] == "evicted: unused 72 h while over the 30 GB soft limit"
    est = plan["estimate"]
    assert est["render_views"] == splat.total_views(600) and "were not kept" in est["rerender_reason"]
    assert est["base_rerender_minutes"] >= 0


def test_the_error_share_goes_to_render_views_and_is_recorded(env, tmp_path, monkeypatch):
    disk = tmp_path / "data-disk"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(disk))
    monkeypatch.setenv(splat.KEEP_SAFETY_FREE_GB_ENV, "0")
    env.go()
    env.reset()
    result = _upgrade(env, error_frac=0.5, error_probes=12, error_probe_minutes=3)
    assert result["status"] == "done"
    (render,) = _calls(env, "blender", "render_views.py")
    args = render["args"]
    assert _opt(args, "--error-from") == str(disk / env.run.name / "model.ply")  # the finished model, before promote
    assert _opt(args, "--error-frac") == "0.5" and _opt(args, "--error-probes") == "12"
    assert _opt(args, "--error-probe-minutes") == "3.0"
    assert _opt(args, "--error-probe-res") == str(su.ERROR_PROBE_RES)
    assert _opt(args, "--error-probe-samples") == str(su.ERROR_PROBE_SAMPLES)
    views = json.loads((env.run / "splat" / "views.json").read_text())
    st = _status(env)
    n_err = st["upgrade"]["error_views"]["n"]
    assert n_err == sum(1 for v in views["views"] if v.get("picked_by") == "error") > 0
    assert st["upgrade"]["error_views"] == {"frac": 0.5, "n": n_err, "by": "probed error", "probes": 12}
    assert views["viewer"]["splat"]["error_views"]["n"] == n_err


def test_error_share_defaults_from_config_and_zero_turns_it_off(env, monkeypatch):
    env.go()
    env.reset()
    assert _upgrade(env, error_frac=0)["status"] == "done"
    (render,) = _calls(env, "blender", "render_views.py")
    assert "--error-from" not in render["args"]  # coverage only, exactly as before
    assert "error_views" not in _status(env)["upgrade"]
    d = su.resolve_error_params({}, None)
    assert d == {"frac": 0.5, "probes": 48, "probe_minutes": 6.0}  # config.py defaults mirror config.toml [splat]
    assert su.resolve_error_params({"error_frac": 3, "error_probes": -1}, None)["frac"] == 1.0
    assert su.resolve_error_params({"error_probes": -1}, None)["probes"] == 0


def test_the_error_share_changes_the_views_signature(env):
    env.go()
    st = _status(env)
    base = su.describe_base(env.run, su._final_frame(env.run, env.config))
    target, knobs, growth = su.resolve_upgrade_params({"views": 30, "steps": 2000}, env.config, st, {})
    sigs = []
    for err in ({"frac": 0.0, "probes": 48, "probe_minutes": 6.0}, {"frac": 0.5, "probes": 48, "probe_minutes": 6.0},
                {"frac": 0.5, "probes": 0, "probe_minutes": 6.0}):
        job = su.SplatUpgrade(env.run, target, env.config, lambda m: None, None, knobs, growth, err)
        job.compute_signatures()
        job.base_ident = base["ident"]
        job.compute_signatures()
        sigs.append(job.sigs["views"])
    assert len(set(sigs)) == 3


def test_plan_and_estimate_show_the_error_share_and_its_probe_cost(env, tmp_path, monkeypatch):
    env.go()
    plan = su.plan_upgrade(env.run, {"views": 30, "steps": 2000, "error_probes": 10, "error_probe_minutes": 60},
                           env.config)
    assert plan["eligible"] and plan["error"] == {"frac": 0.5, "probes": 10, "probe_minutes": 60.0}
    est = plan["estimate"]
    assert est["error"]["frac"] == 0.5 and est["error"]["views"] == round(0.5 * est["new_views"])
    assert est["error"]["probes"] == 10 + su.ERROR_FLOOR_PROBES
    assert est["minutes"]["probe"] == est["error"]["minutes"] > 0
    assert est["minutes"]["total"] == pytest.approx(sum(v for k, v in est["minutes"].items() if k != "total"), abs=0.15)
    off = su.plan_upgrade(env.run, {"views": 30, "steps": 2000, "error_frac": 0}, env.config)["estimate"]
    assert "probe" not in off["minutes"] and off["error"]["views"] == 0


def test_a_failed_error_pass_falls_back_to_coverage_and_says_why(env, monkeypatch):
    env.go()
    env.reset()
    monkeypatch.setenv("FAKE_ERROR_FAILED", "ValueError: model.ply: list properties are not supported")
    assert _upgrade(env)["status"] == "done"  # the views stage did not fail
    ev = _status(env)["upgrade"]["error_views"]
    assert ev["n"] == 0 and ev["failed"].startswith("ValueError: model.ply")
    views = json.loads((env.run / "splat" / "views.json").read_text())
    assert not any(v.get("picked_by") == "error" for v in views["views"])


def test_probe_cost_is_capped_by_the_minutes_budget():
    base = {"splats": 1_500_000}
    p = splat.Params(steps=60000, views=600, resolution=1024, hero_budget=0.4, force=False, planner="coverage",
                     samples=32)
    many = su.probe_minutes(base, 5.0, p, {"frac": 0.5, "probes": 256, "probe_minutes": 6})
    per = 5.0 * (192 / 1024) ** 2 * (16 / 32) + 0.5 + 3.0 + 6.0 * 1.5
    cheap = 5.0 + 10.0 * 1.5
    assert many["probes"] == int((6 * 60 - cheap) // per) + 1  # the pass may overrun the budget by one probe
    assert many["total"] <= 6 + per / 60 + 0.05
    few = su.probe_minutes(base, 5.0, p, {"frac": 0.5, "probes": 4, "probe_minutes": 6})
    assert few["probes"] == 4 + su.ERROR_FLOOR_PROBES
    assert few["total"] == pytest.approx((cheap + few["probes"] * per) / 60, abs=0.05)
    assert su.probe_minutes(base, 5.0, p, {"frac": 0.0, "probes": 48, "probe_minutes": 6})["probes"] == 0


# --- operator-marked weak views (anchors) ----------------------------------------------------------------------

ANCHOR_A = {"id": "back", "position": [0.0, 4.0, 1.5], "target": [0.0, 0.0, 1.0], "fov_deg": 50.0, "note": "back of the dog"}
ANCHOR_B = {"id": "paws", "position": [2.0, 2.0, 0.6], "target": [0.0, 0.0, 0.2], "fov_deg": 40.0, "note": ""}


def _kept_env(env, tmp_path, monkeypatch):
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(tmp_path / "data-disk"))
    monkeypatch.setenv(splat.KEEP_SAFETY_FREE_GB_ENV, "0")
    env.go()
    env.reset()


def test_marked_views_go_to_render_views_and_their_before_after_is_reported(env, tmp_path, monkeypatch):
    _kept_env(env, tmp_path, monkeypatch)
    result = _upgrade(env, views=40, error_frac=0, anchors=[ANCHOR_A, ANCHOR_B], anchor_frac=0.4, anchor_views=6)
    assert result["status"] == "done"
    (render,) = _calls(env, "blender", "render_views.py")
    sent = json.loads(open(_opt(render["args"], "--anchors")).read()) if os.path.exists(_opt(render["args"], "--anchors")) else None
    views = json.loads((env.run / "splat" / "views.json").read_text())
    by_anchor = {}
    for v in views["views"]:
        if v.get("picked_by") == "anchor":
            by_anchor.setdefault(v["anchor"], []).append(v)
    assert set(by_anchor) == {"back", "paws"}
    added = len(views["views"]) - views["extended_from"]["views"]
    assert sum(map(len, by_anchor.values())) == round(0.4 * added) > 2  # anchor_frac (0.4 here) of the added views go around the marked ones
    held = set(views["heldout"])
    marked = [v for v in views["views"] if v["kind"] == "anchor"]
    assert {v["name"] for v in marked} <= held and len(marked) == 2  # the marked poses themselves are held out
    assert not any(v["name"] in held for v in views["views"] if v["kind"] == "anchor_nb")  # their neighbours train
    report = _status(env)["upgrade"]["anchors"]
    assert [r["id"] for r in report] == ["back", "paws"]
    assert report[0] == {"id": "back", "note": "back of the dog", "views": len(by_anchor["back"]), "before_psnr": 24.0,
                         "after_psnr": 27.5, "delta_db": 3.5}
    assert views["viewer"]["splat"]["anchors"] == report
    assert sent is None or sent["items"][0]["id"] == "back"  # the file lives in the staging folder, gone after promote
    assert _calls(env, "blender", "score_anchors.py") and len(_calls(env, "blender", "score_anchors.py")) == 2  # before, after


def test_the_anchors_file_handed_to_the_planner_carries_the_poses_and_the_share(env, tmp_path, monkeypatch):
    _kept_env(env, tmp_path, monkeypatch)
    seen = {}
    real = su.SplatUpgrade.extra_view_args

    def spy(self):
        args = real(self)
        seen["file"] = json.loads(open(_opt(args, "--anchors")).read())
        return args

    monkeypatch.setattr(su.SplatUpgrade, "extra_view_args", spy)
    _upgrade(env, anchors=[ANCHOR_A])
    assert seen["file"] == {"items": [{**ANCHOR_A}], "frac": 0.65, "per_max": 100}  # config.toml defaults


def test_no_anchors_plans_exactly_as_before(env, tmp_path, monkeypatch):
    _kept_env(env, tmp_path, monkeypatch)
    assert _upgrade(env)["status"] == "done"
    (render,) = _calls(env, "blender", "render_views.py")
    assert "--anchors" not in render["args"] and not _calls(env, "blender", "score_anchors.py")
    st = _status(env)["upgrade"]
    assert "anchors" not in st
    views = json.loads((env.run / "splat" / "views.json").read_text())
    assert not any(v.get("picked_by") == "anchor" for v in views["views"])


def test_the_marked_views_change_the_views_signature(env):
    env.go()
    st = _status(env)
    base = su.describe_base(env.run, su._final_frame(env.run, env.config))
    target, knobs, growth = su.resolve_upgrade_params({"views": 30, "steps": 2000}, env.config, st, {})
    sigs = []
    for anchors in (None, {"items": [ANCHOR_A], "frac": 0.65, "per_max": 100}, {"items": [ANCHOR_A], "frac": 0.2, "per_max": 100},
                    {"items": [ANCHOR_A, ANCHOR_B], "frac": 0.65, "per_max": 100}, {"items": [], "frac": 0.65, "per_max": 100}):
        job = su.SplatUpgrade(env.run, target, env.config, lambda m: None, None, knobs, growth, None, anchors)
        job.compute_signatures()
        job.base_ident = base["ident"]
        job.compute_signatures()
        sigs.append(job.sigs["views"])
    assert len(set(sigs[:4])) == 4 and sigs[4] == sigs[0]  # an empty list is no anchors


def test_a_second_improve_can_add_anchors_to_an_already_upgraded_run(env, tmp_path, monkeypatch):
    _kept_env(env, tmp_path, monkeypatch)
    assert _upgrade(env, views=30, steps=2000)["status"] == "done"
    env.reset()
    assert _upgrade(env, views=45, steps=3000, error_frac=0, anchors=[ANCHOR_B])["status"] == "done"
    up = _status(env)["upgrade"]
    assert up["from"]["upgraded"] and [r["id"] for r in up["anchors"]] == ["paws"]
    views = json.loads((env.run / "splat" / "views.json").read_text())
    added = len(views["views"]) - views["extended_from"]["views"]
    assert sum(1 for v in views["views"] if v.get("picked_by") == "anchor" and v["anchor"] == "paws") == round(0.65 * added)


def test_a_failing_anchor_score_is_a_note_not_a_failed_upgrade(env, tmp_path, monkeypatch):
    _kept_env(env, tmp_path, monkeypatch)
    monkeypatch.setenv("FAKE_FAIL", "score_anchors.py")
    assert _upgrade(env, anchors=[ANCHOR_A])["status"] == "done"
    (row,) = _status(env)["upgrade"]["anchors"]
    assert row["before_psnr"] is None and row["delta_db"] is None and row["error"]


def test_plan_shows_the_saved_marked_views_and_how_the_added_views_split(env):
    env.go()
    from blenderbench import splat_anchors
    plan = su.plan_upgrade(env.run, {"views": 40, "steps": 2000}, env.config)
    assert plan["anchors"] == [] and plan["estimate"]["anchors"] == {"anchors": 0, "views": 0}
    splat_anchors.add(env.run, ANCHOR_A)
    splat_anchors.add(env.run, ANCHOR_B)
    plan = su.plan_upgrade(env.run, {"views": 40, "steps": 2000}, env.config)
    assert [a["id"] for a in plan["anchors"]] == ["back", "paws"]
    est = plan["estimate"]["anchors"]
    assert est["anchors"] == 2 and est["views"] == round(0.65 * plan["estimate"]["new_views"]) and sum(est["per_anchor"]) == est["views"]
    assert plan["anchor_plan"] == {"frac": 0.65, "per_max": 100}
    full = su.plan_upgrade(env.run, {"views": 40, "steps": 2000, "error_frac": 0.5}, env.config)["estimate"]
    assert full["error"]["views"] == round(0.5 * (full["new_views"] - full["anchors"]["views"]))  # of what the anchors leave
    splat_anchors.mark_applied(env.run, ["back", "paws"])
    plan = su.plan_upgrade(env.run, {"views": 40, "steps": 2000}, env.config)
    assert [bool(a.get("applied_at")) for a in plan["anchors"]] == [True, True]  # shown, but not planned again
    assert plan["estimate"]["anchors"] == {"anchors": 0, "views": 0}


def test_a_finished_upgrade_marks_only_the_anchors_it_planned_for_as_applied(env, tmp_path, monkeypatch):
    from blenderbench import splat_anchors as sa
    _kept_env(env, tmp_path, monkeypatch)
    sa.add(env.run, ANCHOR_A)
    sa.add(env.run, ANCHOR_B)
    assert _upgrade(env, views=40, error_frac=0, anchors=[ANCHOR_A])["status"] == "done"
    by_id = {a["id"]: a for a in sa.load(env.run)}
    assert by_id["back"].get("applied_at") and not by_id["paws"].get("applied_at")  # only the one it planned for
    assert su.resolve_anchor_params({}, env.config, sa.load(env.run))["items"][0]["id"] == "paws"  # the next one skips it


def test_a_rejected_upgrade_leaves_its_anchors_armed(env, tmp_path, monkeypatch):
    from blenderbench import splat_anchors as sa
    _kept_env(env, tmp_path, monkeypatch)
    sa.add(env.run, ANCHOR_A)
    monkeypatch.setenv("FAKE_PSNR", "5")  # worse than the finished splat: rejected, nothing changes
    with pytest.raises(splat.StageError, match="worse"):
        _upgrade(env, views=40, error_frac=0, anchors=[ANCHOR_A])
    assert not any(a.get("applied_at") for a in sa.load(env.run))
