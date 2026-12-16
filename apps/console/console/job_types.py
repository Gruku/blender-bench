"""User intent: one registry of the non-eval job types the runner can queue (POST /api/jobs), so
heavy work runs on any runner through the same queue as evals. Each type wraps an existing harness
function; the console queue stays in app.py. Harness-side registry is runner-workhorse-004.
"""
from __future__ import annotations

import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from blenderbench import jobs

from .paths import harness_config_path

EVAL = "eval"
# Continues a budget-exhausted eval's own run (blenderbench.resume). Same class as an eval: it spends
# model money, needs the Blender lane, and obeys the same pause, key and queue rules.
EVAL_RESUME = "eval-resume"
EVAL_TYPES = frozenset({EVAL, EVAL_RESUME})


def is_eval_type(job_type: str | None) -> bool:
    return job_type in EVAL_TYPES


@dataclass(frozen=True)
class JobType:
    name: str
    job_class: str  # eval | post | maintenance (scheduler seam, runner-workhorse-007)
    lane: str  # blender | cpu (scheduler seam)
    subject_kind: str  # "runs"
    # name -> jobs.ParamSpec (type + default; default None = optional).
    params: dict
    # Tool names (runner-tools.json) this type needs; checked by capabilities.missing_for.
    requires: tuple
    # run(run_dir, params) -> result dict (JSON-safe); raises on failure.
    run: Callable[[Path, dict], dict]
    # Optional override returning missing-capability messages (tests); default derives from `requires`.
    missing: Callable[[], list[str]] | None = None
    # command(run_dir, params, result_path) -> argv of a separate job process
    # (blenderbench.job_worker). Jobs with a command run out of process so the scheduler can
    # kill their whole tree (preemption, cancel); None runs `run` on a daemon thread (tests).
    command: Callable[[Path, dict, Path], list[str]] | None = None
    only_ok_runs: bool = False  # subject {"runs": "all"} picks status-ok runs only

    @property
    def preemptible(self) -> bool:
        """Maintenance jobs give way to a queued eval (design §2.3, ruling 2026-11-19)."""
        return self.job_class == "maintenance"


def normalize_params(jt: "JobType", params: dict) -> dict:
    """Validate against the type's declared params and fill defaults; ValueError on bad input."""
    spec = jobs.JobSpec(jt.name, jt.job_class, jt.lane, jt.requires, jt.params, lambda *a: {})
    return jobs.normalize_params(spec, params)


def _from_spec(spec: jobs.JobSpec) -> JobType:
    return JobType(
        name=spec.name, job_class=spec.job_class, lane=spec.lane, subject_kind="runs",
        params=spec.params, requires=spec.requires, only_ok_runs=spec.only_ok_runs,
        # Looked up at call time (harness registry stays the single source) and run against
        # the console's own harness config, so runner and CLI agree on blender_exe/tasks.
        run=lambda run_dir, params, _n=spec.name: jobs.run_job(
            _n, run_dir, params, config_path=harness_config_path()),
        command=lambda run_dir, params, result, _n=spec.name: [
            sys.executable, "-m", "blenderbench.job_worker", _n, str(run_dir),
            "--params", json.dumps(params), "--config", str(harness_config_path()),
            "--result", str(result),
            # The result file is .runner/jobs/<job id>.result.json (app._job_files).
            "--job-id", result.name.split(".", 1)[0]])


JOB_TYPES: dict[str, JobType] = {name: _from_spec(spec) for name, spec in jobs.JOBS.items()}


def missing_tools(jt: JobType) -> list[str]:
    from . import capabilities
    if jt.missing is not None:
        return jt.missing()
    found = capabilities.missing_for(jt.requires)
    if found:  # a 409 re-checks fresh, so a just-installed tool is not refused from a stale cache
        found = capabilities.missing_for(jt.requires, refresh=True)
    return found


def supported_types() -> list[str]:
    return [EVAL, *JOB_TYPES]
