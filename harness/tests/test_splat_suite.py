# User intent: pin the splat-bench suite (scene-loading-017): variants are named presets the job accepts, the queue
# requests are run-major, a refused job never stops the batch, and the aggregate report is paired against the baseline.
import json

import pytest

from blenderbench import jobs, splat_suite as ss


def test_every_variant_preset_is_a_valid_splat_bench_job():
    spec = jobs.JOBS["splat-bench"]
    for name, params in ss.resolve_variants(list(ss.VARIANTS)).items():
        got = jobs.normalize_params(spec, {"variant": name, **params})
        assert got["variant"] == name


def test_default_suite_is_the_ten_benchmark_runs():
    assert len(ss.SUITES["default"]) == 10 and len(set(ss.SUITES["default"])) == 10


def test_imp_ground_preset_passes_planner_opts():
    v = ss.resolve_variants(["imp-ground"])["imp-ground"]
    assert v["planner"] == "importance" and v["planner_opts"] == "ground_w=3,ground_steep=35"


def test_unknown_variant_is_refused_naming_the_known_ones():
    with pytest.raises(ValueError, match="unknown variant.*known:.*baseline"):
        ss.resolve_variants(["nope"])


def test_requests_are_run_major_and_overrides_apply_to_every_variant():
    variants = ss.resolve_variants(["baseline", "imp-cap35"], {"steps": 5000})
    reqs = ss.job_requests(["r1", "r2"], variants)
    assert [(r["subject"]["runs"][0], r["params"]["variant"]) for r in reqs] == [
        ("r1", "baseline"), ("r1", "imp-cap35"), ("r2", "baseline"), ("r2", "imp-cap35")]
    assert all(r["type"] == "splat-bench" and r["params"]["steps"] == 5000 for r in reqs)
    assert reqs[1]["params"]["hero_cap"] == 0.35 and reqs[1]["params"]["planner"] == "importance"
    assert ss.resolve_variants(["refine-auto"], {})["refine-auto"]["refine_every"] == "auto"
    assert ss.resolve_variants(["baseline"], {"refine_every": 200})["baseline"]["refine_every"] == "200"


def test_a_refused_job_does_not_stop_the_batch():
    sent = []

    def post(url, body, token):
        sent.append((url, body["subject"]["runs"][0], token))
        if body["subject"]["runs"][0] == "r2":
            raise RuntimeError("HTTP 404: unknown run(s): r2")
        return {"jobs": [{"id": "job-" + body["subject"]["runs"][0]}], "deduped": False}

    reqs = ss.job_requests(["r1", "r2", "r3"], ss.resolve_variants(["baseline"]))
    out = ss.queue_jobs(reqs, "http://runner/", token="secret", post=post)
    assert [o["ok"] for o in out] == [True, False, True] and "unknown run" in out[1]["error"]
    assert [s[0] for s in sent] == ["http://runner/api/jobs"] * 3 and sent[0][2] == "secret"


def _bench(root, run, variant, psnr, mass, lookup=0.2, contact=True):
    d = root / run / "splat_bench" / variant
    d.mkdir(parents=True)
    (d / "bench.json").write_text(json.dumps({
        "variant": variant, "finished_at": "t", "splats": 100, "knobs": {"hero_cap": None},
        "gpu_minutes": {"render": 10, "train": 20},
        "scores": {"v_weighted_psnr": psnr, "v_weighted_ssim": 0.9, "worst_decile_psnr": psnr - 5,
                   "per_component": {"hero": {"n": 1, "psnr": psnr + 1}, "orbit": {"n": 3, "psnr": psnr - 1}}},
        "floaters": {"mass_frac": mass}, "plan": {"lookup_frac": lookup, "context_frac": 0.1, "outside_reach_frac": 0.0,
                                                    "hero_anchored_frac": 0.5}}))
    if contact:
        (d / "contact.png").write_bytes(b"png")


def test_aggregate_pairs_variants_against_the_baseline_on_shared_runs(tmp_path):
    _bench(tmp_path, "r1", "baseline", 30.0, 0.04)
    _bench(tmp_path, "r2", "baseline", 20.0, 0.08, contact=False)
    _bench(tmp_path, "r1", "cap", 31.0, 0.02)           # r2 not finished for this variant
    rep = ss.aggregate(tmp_path, ["r1", "r2"], ["baseline", "cap"], suite="t")
    base, cap = rep["variants"]["baseline"], rep["variants"]["cap"]
    assert base["runs_done"] == 2 and cap["runs_done"] == 1 and cap["missing"] == ["r2"]
    assert base["mean"]["v_weighted_psnr"] == 25.0 and base["mean"]["floater_mass"] == 0.06
    assert base["per_component_psnr"] == {"hero": 26.0, "orbit": 24.0}
    assert base["gpu_minutes_total"] == {"render": 20, "train": 40}
    assert cap["vs_baseline"]["n_shared_runs"] == 1                   # only r1: no flattering by a missing run
    assert cap["vs_baseline"]["delta_mean"]["v_weighted_psnr"] == 1.0
    assert cap["vs_baseline"]["delta_mean"]["floater_mass"] == -0.02
    assert base["per_run"]["r1"]["contact_sheet"] == "r1/splat_bench/baseline/contact.png"
    assert base["per_run"]["r2"]["contact_sheet"] is None
    out = ss.write_report(rep, ss.report_path(tmp_path, "t"))
    assert out.parent.name == "_reports" and json.loads(out.read_text())["schema"] == ss.REPORT_SCHEMA


def test_prune_variant_quality_delta_is_marked_not_measured(tmp_path):
    _bench(tmp_path, "r1", "baseline", 30.0, 0.04)
    _bench(tmp_path, "r1", "prune", 30.0, 0.04)
    p = tmp_path / "r1" / "splat_bench" / "prune" / "bench.json"
    d = json.loads(p.read_text())
    d["prune"] = {"kept": 900, "pruned": 100, "pruned_mass_frac": 0.03, "scores_model": "unpruned"}
    p.write_text(json.dumps(d))
    rep = ss.aggregate(tmp_path, ["r1"], ["baseline", "prune"])
    pr, base = rep["variants"]["prune"], rep["variants"]["baseline"]
    assert pr["scores_model"] == "unpruned" and base["scores_model"] is None
    assert pr["per_run"]["r1"]["scores_model"] == "unpruned" and pr["per_run"]["r1"]["pruned_count"] == 100
    assert pr["mean"]["pruned_mass_frac"] == 0.03
    delta = pr["vs_baseline"]
    assert delta["delta_mean"]["v_weighted_psnr"] is None and delta["delta_mean"]["worst_decile_psnr"] is None
    assert "not measured" in delta["quality_delta"]
    assert delta["delta_mean"]["floater_mass"] == 0.0           # the floater delta stays (raw model)
    assert "quality_delta" not in base["vs_baseline"]


def test_cli_dry_run_prints_requests_and_report_only_writes_the_report(tmp_path, monkeypatch, capsys):
    import types

    from blenderbench import cli
    monkeypatch.setattr(cli, "load_config", lambda p: types.SimpleNamespace(runs_root=tmp_path))
    assert cli.main(["splat-bench-suite", "--runs", "r1", "--variants", "baseline,prune", "--dry-run"]) == 0
    reqs = json.loads(capsys.readouterr().out)
    assert [r["params"]["variant"] for r in reqs] == ["baseline", "prune"] and reqs[1]["params"]["prune"] is True
    _bench(tmp_path, "r1", "baseline", 30.0, 0.04)
    assert cli.main(["splat-bench-suite", "--runs", "r1", "--variants", "baseline", "--report-only"]) == 0
    assert "report" in capsys.readouterr().out
    assert (tmp_path / "_reports" / "splat_bench_default.json").is_file()
    assert cli.main(["splat-bench-suite", "--runs", "r1", "--variants", "nope", "--dry-run"]) == 2
