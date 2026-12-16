"""Make every recorded run's evaluation mode explicit in metrics.json.

The migration rewrites metrics in place. It never renames run directories and
never touches votes, whose run identifiers therefore remain byte-for-byte
stable. Both the transformer and directory driver are idempotent.
"""

import json
import os
import re
from pathlib import Path

from .contestants import normalize_slug
from .modes import MODES

_ROUND_RE = re.compile(r"__r(\d+)__")


def _rep_from_run_id(run_id: str) -> int:
    match = _ROUND_RE.search(run_id)
    return int(match.group(1)) if match else 1


def migrate_run_metrics(metrics: dict, run_id: str) -> tuple[dict, bool]:
    """Return an updated copy and whether it differs from the input."""
    out = dict(metrics)

    existing_mode = out.get("mode")
    if existing_mode not in MODES:
        out["mode"] = (
            "oneshot" if out.get("harness") == "oneshot" else "full")

    slug = out.get("slug")
    if isinstance(slug, str) and slug:
        out["slug"] = normalize_slug(slug)

    if not isinstance(out.get("rep"), int):
        out["rep"] = _rep_from_run_id(run_id)

    return out, out != metrics


def migrate_runs(runs_root: Path, dry_run: bool = False) -> tuple[int, int]:
    """Rewrite run metrics atomically; return ``(scanned, changed)``."""
    scanned = 0
    changed = 0
    if not runs_root.is_dir():
        return (0, 0)

    for entry in sorted(runs_root.iterdir()):
        metrics_path = entry / "metrics.json"
        if not entry.is_dir() or not metrics_path.is_file():
            continue
        try:
            metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            continue
        if not isinstance(metrics, dict):
            continue

        scanned += 1
        updated, did_change = migrate_run_metrics(metrics, entry.name)
        if not did_change:
            continue
        changed += 1
        if dry_run:
            continue

        tmp = metrics_path.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps(updated, indent=2, ensure_ascii=False),
            encoding="utf-8")
        os.replace(tmp, metrics_path)

    return (scanned, changed)
