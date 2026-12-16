"""User intent: run ONE registry job (jobs.JOBS) in its own process, so the runner console can
kill it with its whole process tree (Blender, node) when an eval preempts it or the operator
cancels it, and a crash in a job never takes the console down.

    python -m blenderbench.job_worker <type> <run_dir> --result <file> [--params JSON] [--config PATH] [--job-id ID]

The outcome goes to --result as JSON: {"ok": true, "result": {...}} or {"ok": false, "error": "..."}.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import traceback
from pathlib import Path

from . import jobs


def _write_result(path: Path, payload: dict) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, default=str), encoding="utf-8")
    os.replace(tmp, path)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m blenderbench.job_worker")
    parser.add_argument("type", choices=sorted(jobs.JOBS))
    parser.add_argument("run_dir", type=Path)
    parser.add_argument("--result", type=Path, required=True)
    parser.add_argument("--params", default="{}")
    parser.add_argument("--config", type=Path, default=None)
    parser.add_argument("--job-id", default=None,
                        help="the queue's job id; jobs read it as BENCH_JOB_ID (splat: one-shot force)")
    args = parser.parse_args(argv)
    for stream in (sys.stdout, sys.stderr):
        # The console reads this output as UTF-8; on Windows a piped stdout defaults to the ANSI code page, and a
        # progress line quoting a tool's non-ASCII error (splat-transform's cross mark) raised UnicodeEncodeError
        # mid-job (j717).
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    if args.job_id:
        os.environ["BENCH_JOB_ID"] = args.job_id
    try:
        params = json.loads(args.params)
        if not isinstance(params, dict):
            raise ValueError("--params must be a JSON object")
        result = jobs.run_job(args.type, args.run_dir, params,
                              progress=lambda msg: print(msg, flush=True),
                              config_path=args.config)
    except Exception as exc:  # noqa: BLE001 - reported to the console, which owns the job state
        traceback.print_exc()
        _write_result(args.result, {"ok": False, "error": f"{type(exc).__name__}: {exc}"})
        return 1
    _write_result(args.result, {"ok": True, "result": result})
    return 0


if __name__ == "__main__":
    sys.exit(main())
