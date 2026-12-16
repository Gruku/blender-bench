# User intent: retire runs made with a superseded prompt version off the
# leaderboard and out of voting WITHOUT deleting them — move them under
# runs/_archive/ and stamp metrics.json so they stay browsable and self-describing.
"""Archive a run: stamp its metrics.json and move it under ``runs/_archive/``.

A run is archived when BOTH hold: its directory lives at
``runs/_archive/<run-id>/`` and its ``metrics.json`` carries a top-level
``archived`` stamp. The move keeps every active-pool consumer (leaderboard,
voting, charts) clean by construction; the stamp makes the run self-describing
wherever it is copied. There is deliberately no unarchive command — the reverse
move is trivial and rare; add one when it is actually needed.
"""
import json
import os
import shutil
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

# Reserved directory name for archived runs. It can never collide with a run id
# (run ids are ``task__contestant__rN__stamp``, which always contain ``__``).
ARCHIVE_DIRNAME = "_archive"


@dataclass(frozen=True)
class ArchivedRun:
    run_id: str
    reason: str
    archived_at: str


class ArchiveError(Exception):
    """A refused archive request (bad id, already archived, target exists)."""


def _iso_now(now: datetime | None) -> str:
    """UTC ISO-8601 with a trailing ``Z`` (e.g. ``2026-07-20T00:00:00Z``)."""
    moment = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    return moment.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _resolve_run(runs_root: Path, run_id: str) -> Path:
    """Validate ``run_id`` names one direct child of ``runs_root`` and return it.

    Same containment rule as ``bench orbit-video``: reject path separators and
    anything that resolves outside the runs root. The reserved ``_archive``
    directory is not a run and is refused outright.
    """
    root = runs_root.resolve()
    if run_id == ARCHIVE_DIRNAME:
        raise ArchiveError(f"{ARCHIVE_DIRNAME!r} is the archive directory, not a run")
    run_path = (root / run_id).resolve()
    if Path(run_id).name != run_id or run_path.parent != root:
        raise ArchiveError("run id must name one direct child of runs_root")
    if not run_path.is_dir():
        raise ArchiveError(f"run not found: {run_id}")
    return run_path


def _read_metrics(run_path: Path) -> dict:
    """Read metrics.json, or return a minimal aborted-run record when absent.

    A run aborted mid-build may never have written metrics.json; it can still be
    archived, so synthesize the minimal self-describing record the design calls
    for rather than refusing."""
    path = run_path / "metrics.json"
    if not path.is_file():
        return {"run_id": run_path.name, "status": "aborted"}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ArchiveError(f"metrics.json unreadable: {exc}")
    if not isinstance(data, dict):
        raise ArchiveError("metrics.json is not a JSON object")
    return data


def archive_run(runs_root: Path, run_id: str, reason: str,
                now: datetime | None = None) -> ArchivedRun:
    """Stamp ``metrics.json`` with the archive reason, then move the run under
    ``runs/_archive/``. Atomic where it can be: the stamp is written via a temp
    file + ``os.replace`` before the directory move, so a crash never leaves a
    half-stamped run in its original place.

    Raises ``ArchiveError`` on a bad id, an already-archived run, or a name
    collision inside ``_archive``.
    """
    run_path = _resolve_run(runs_root, run_id)
    metrics = _read_metrics(run_path)
    if isinstance(metrics.get("archived"), dict):
        raise ArchiveError(f"already archived: {run_id}")

    archive_root = runs_root.resolve() / ARCHIVE_DIRNAME
    target = archive_root / run_id
    if target.exists():
        raise ArchiveError(f"already present in {ARCHIVE_DIRNAME}: {run_id}")

    stamp = {"reason": reason, "at": _iso_now(now)}
    metrics.setdefault("run_id", run_id)
    metrics["archived"] = stamp

    tmp = run_path / "metrics.json.archive-tmp"
    try:
        tmp.write_text(json.dumps(metrics, indent=2, ensure_ascii=False),
                       encoding="utf-8")
        os.replace(tmp, run_path / "metrics.json")
    except OSError as exc:
        tmp.unlink(missing_ok=True)
        raise ArchiveError(f"could not stamp metrics.json: {exc}")

    archive_root.mkdir(parents=True, exist_ok=True)
    try:
        shutil.move(str(run_path), str(target))
    except OSError as exc:
        raise ArchiveError(f"could not move run into {ARCHIVE_DIRNAME}: {exc}")

    return ArchivedRun(run_id=run_id, reason=reason, archived_at=stamp["at"])


def list_archived(runs_root: Path) -> list[ArchivedRun]:
    """Every archived run, newest-first by run-id stamp. Runs whose metrics are
    missing or carry no ``archived`` stamp are reported with empty fields rather
    than dropped, so a hand-edited archive is never silently hidden."""
    archive_root = runs_root.resolve() / ARCHIVE_DIRNAME
    if not archive_root.is_dir():
        return []
    out: list[ArchivedRun] = []
    for entry in sorted(archive_root.iterdir(), key=lambda p: p.name, reverse=True):
        if not entry.is_dir():
            continue
        reason = ""
        archived_at = ""
        metrics_path = entry / "metrics.json"
        if metrics_path.is_file():
            try:
                data = json.loads(metrics_path.read_text(encoding="utf-8"))
                stamp = data.get("archived") if isinstance(data, dict) else None
                if isinstance(stamp, dict):
                    reason = str(stamp.get("reason", ""))
                    archived_at = str(stamp.get("at", ""))
            except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                pass
        out.append(ArchivedRun(entry.name, reason, archived_at))
    return out
