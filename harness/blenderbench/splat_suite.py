"""User intent: run the splat camera/render/training knobs as a regression benchmark: one command queues every
variant on the 10 benchmark runs on the runner (resumable: the splat-bench job skips what is up to date) and one
aggregate JSON per suite says which variant wins overall, per component and on the worst views.

Variants are named knob presets over the splat-bench job params (scene-loading-016/017). The report is written
under runs/_reports/ (underscore: not a run dir), where the dev inspector reads it; it never touches run data.
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

REPORT_SCHEMA = 1
DEFAULT_CONSOLE_URL = "http://127.0.0.1:8765"
TOKEN_ENV = "BENCH_HUB_TOKEN"

# Design section 7 plus the two proposed fill-ins (phase-1 plan, wave 3).
SUITES = {
    "default": [
        "engine-cutaway-sim__claude-opus-5.5-think-high__r1__20261117-161957",
        "toon-frame__claude-opus-5.5-think-high__r1__20261118-164712",
        "hyperreal-still__claude-fable-5.2-think-high__r1__20261116-041235",
        "night-market__claude-opus-5.5-think-high__r1__20261116-111732",
        "book-cover__gpt-6-luna-think-xhigh__r1__20261116-123846",
        "forest-level-tile__claude-opus-5.5-think-high__r1__20261118-131226",
        "cabin-pond__gpt-6.2-astra-think-xhigh__r1__20261117-234911",
        "goldfish__claude-opus-5.5-think-high__r1__20261118-101016",
        "robotic-arm__claude-opus-5.5-think-high__r1__20261117-171410",
        "stylized-chest__claude-fable-5.2-think-high__r1__20261118-185253",
    ],
}

# Named presets: splat-bench job params that differ from today's pipeline. Every preset except baseline plans with
# the importance planner. Values for the Brush growth knobs are starting points for the benchmark to judge.
_IMP = {"planner": "importance"}
VARIANTS: dict[str, dict] = {
    "baseline": {"planner": "coverage"},
    "importance": dict(_IMP),
    "imp-cap35": {**_IMP, "hero_cap": 0.35},                                   # ruling 10: cap anchored views
    "imp-light-anchor": {**_IMP, "w_hero_nb": 0.15, "w_idle": 0.08},           # ruling 10: lighter V weights
    "imp-cap35-light": {**_IMP, "hero_cap": 0.35, "w_hero_nb": 0.15, "w_idle": 0.08},
    "spp128": {**_IMP, "samples": 128},
    "spp256-raw": {**_IMP, "samples": 256, "denoise": False},
    "hires25": {**_IMP, "hires_frac": 0.25, "hires_res": 2048},
    "lpips": {**_IMP, "lpips_weight": 0.05},
    "splats4m": {**_IMP, "max_splats": 4_000_000},
    "grow-more": {**_IMP, "growth_grad_threshold": 0.00002, "growth_select_fraction": 0.2},  # Brush 0.3 defaults 0.00004 / 0.1; lower threshold = more growth
    "refine-auto": {**_IMP, "refine_every": "auto"},
    "no-volumes": {**_IMP, "volumes": False},                                  # measurement only (ruling 9)
    "prune": {**_IMP, "prune": True},
    # floor around the subject weighted like the subject and wanting steep views (engine-cutaway floor, 2026-11-25)
    "imp-ground": {**_IMP, "planner_opts": "ground_w=3,ground_steep=35"},
    # 2026-11-27 speed + rankings-by-eye round: walk-through views get a budget and context views stay near the subject
    # on floor-dominated scenes; 768 px / 16 spp is the cheap render that looked as good as 1024 px / 64 spp.
    "imp-walk": {**_IMP, "planner_opts": "fly_budget=0.15,ctx_cap=3"},
    "imp-fast": {**_IMP, "resolution": 768, "samples": 16},
    "baseline-fast": {"planner": "coverage", "resolution": 768, "samples": 16},  # the old planner won night-market by eye
    "imp-walk-fast": {**_IMP, "planner_opts": "fly_budget=0.15,ctx_cap=3", "resolution": 768, "samples": 16},
}


def resolve_variants(names: list[str], overrides: dict | None = None) -> dict[str, dict]:
    unknown = [n for n in names if n not in VARIANTS]
    if unknown:
        raise ValueError(f"unknown variant(s): {', '.join(unknown)} (known: {', '.join(VARIANTS)})")
    out = {n: {**VARIANTS[n], **(overrides or {})} for n in names}
    for params in out.values():
        if "refine_every" in params:
            params["refine_every"] = str(params["refine_every"])  # the job param is a string ("auto" or a number)
    return out


def job_requests(runs: list[str], variants: dict[str, dict]) -> list[dict]:
    """POST /api/jobs bodies, run-major so a run's variants share its probe set back to back."""
    return [{"type": "splat-bench", "subject": {"runs": [run]}, "params": {"variant": name, **params},
             "origin": "splat-bench-suite"} for run in runs for name, params in variants.items()]


def queue_jobs(requests: list[dict], console_url: str = DEFAULT_CONSOLE_URL, token: str | None = None,
               post=None) -> list[dict]:
    """Queue every request; one result per request ({"ok", "ids"|"error"}). Never raises on a refused job: the
    suite goes on and the caller reports which runs were refused (e.g. not synced to that runner yet)."""
    token = token if token is not None else os.environ.get(TOKEN_ENV)
    post = post or _post_json
    out = []
    for body in requests:
        label = f"{body['subject']['runs'][0]}/{body['params']['variant']}"
        try:
            reply = post(console_url.rstrip("/") + "/api/jobs", body, token)
            out.append({"ok": True, "job": label, "ids": [j.get("id") for j in reply.get("jobs", [])],
                        "deduped": bool(reply.get("deduped"))})
        except Exception as exc:  # noqa: BLE001 - one refusal must not stop the batch
            out.append({"ok": False, "job": label, "error": str(exc)[:300]})
    return out


def _post_json(url: str, body: dict, token: str | None) -> dict:
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-Blender-Bench-Token"] = token
    req = urllib.request.Request(url, json.dumps(body).encode(), headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"HTTP {exc.code}: {exc.read()[:300].decode('utf-8', 'replace')}") from exc


# aggregate report ---------------------------------------------------------------

def _mean(values) -> float | None:
    vals = [v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool)]
    return round(sum(vals) / len(vals), 4) if vals else None


def _run_summary(bench: dict, bench_dir: Path, run_id: str) -> dict:
    sc, pl, fl = bench.get("scores") or {}, bench.get("plan") or {}, bench.get("floaters") or {}
    contact = bench_dir / "contact.png"
    return {"v_weighted_psnr": sc.get("v_weighted_psnr"), "v_weighted_ssim": sc.get("v_weighted_ssim"),
            "per_component": {k: (v.get("psnr") if isinstance(v, dict) else v)
                              for k, v in (sc.get("per_component") or {}).items()},
            "worst_decile_psnr": sc.get("worst_decile_psnr") if isinstance(sc.get("worst_decile_psnr"), (int, float)) else None,
            "outside_reach_frac": pl.get("outside_reach_frac"), "lookup_frac": pl.get("lookup_frac"),
            "context_frac": pl.get("context_frac"), "hero_anchored_frac": pl.get("hero_anchored_frac"),
            "floater_mass": fl.get("mass_frac"), "pruned_mass_frac": (bench.get("prune") or {}).get("pruned_mass_frac"),
            "pruned_count": (bench.get("prune") or {}).get("pruned"),
            "scores_model": (bench.get("prune") or {}).get("scores_model"),  # "unpruned" when prune is on
            "gpu_minutes": bench.get("gpu_minutes") or {}, "splats": bench.get("splats"),
            "contact_sheet": f"{run_id}/splat_bench/{bench_dir.name}/contact.png" if contact.is_file() else None,
            "knobs": bench.get("knobs"), "finished_at": bench.get("finished_at")}


def aggregate(runs_root: Path, runs: list[str], variants: list[str], suite: str = "custom",
              baseline: str | None = None) -> dict:
    """Per variant: means over the runs that finished it, plus the paired difference to the baseline variant
    (same runs only), so a variant missing a run never looks better or worse for it."""
    per_variant: dict[str, dict] = {}
    for v in variants:
        rows = {}
        for run in runs:
            d = Path(runs_root) / run / "splat_bench" / v
            try:
                bench = json.loads((d / "bench.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            rows[run] = _run_summary(bench, d, run)
        comps = sorted({c for r in rows.values() for c in r["per_component"]})
        stages = sorted({s for r in rows.values() for s in r["gpu_minutes"]})
        per_variant[v] = {
            "scores_model": "unpruned" if any(r["scores_model"] == "unpruned" for r in rows.values()) else None,
            "runs_done": len(rows), "runs_total": len(runs), "missing": [r for r in runs if r not in rows],
            "mean": {k: _mean(r[k] for r in rows.values()) for k in
                     ("v_weighted_psnr", "v_weighted_ssim", "worst_decile_psnr", "outside_reach_frac", "lookup_frac",
                      "context_frac", "hero_anchored_frac", "floater_mass", "pruned_mass_frac")},
            "per_component_psnr": {c: _mean(r["per_component"].get(c) for r in rows.values()) for c in comps},
            "gpu_minutes_total": {s: round(sum(r["gpu_minutes"].get(s) or 0 for r in rows.values()), 2) for s in stages},
            "per_run": rows}
    base = per_variant.get(baseline or (variants[0] if variants else ""))
    if base:
        for v, data in per_variant.items():
            shared = [r for r in data["per_run"] if r in base["per_run"]]
            quality = ("v_weighted_psnr", "v_weighted_ssim", "worst_decile_psnr")
            unmeasured = data["scores_model"] == "unpruned"  # prune on: the scores are of the model that was not pruned
            data["vs_baseline"] = {"baseline": baseline or variants[0], "n_shared_runs": len(shared), "delta_mean": {
                k: None if unmeasured and k in quality else
                _mean(data["per_run"][r][k] - base["per_run"][r][k] for r in shared
                      if None not in (data["per_run"][r][k], base["per_run"][r][k]))
                for k in (*quality, "floater_mass", "outside_reach_frac")}}
            if unmeasured:
                data["vs_baseline"]["quality_delta"] = "not measured: scores are of the unpruned model"
    return {"schema": REPORT_SCHEMA, "suite": suite, "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "runs": runs, "variants": per_variant}


def write_report(report: dict, out: Path) -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp")
    tmp.write_text(json.dumps(report, indent=1), encoding="utf-8")
    os.replace(tmp, out)
    return out


def report_path(runs_root: Path, suite: str) -> Path:
    return Path(runs_root) / "_reports" / f"splat_bench_{suite}.json"
