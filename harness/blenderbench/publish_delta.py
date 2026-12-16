"""Decide which staged runs actually need shipping.

User intent: publishing a handful of new runs must not re-upload the whole
corpus. Runs are immutable artifacts keyed by directory name, so a per-run
digest over (relpath, size) is enough to tell new/changed from unchanged.
"""
from __future__ import annotations

import hashlib
from pathlib import Path

ARCHIVE_DIRNAME = "_archive"
MANIFEST_NAME = "_manifest.sha"


def iter_run_dirs(stage: Path) -> list[Path]:
    """Every published unit under `stage`.

    Active runs are top-level directories. Archived runs live one level deeper
    under `_archive/` and are units in their own right, so re-archiving one run
    does not re-upload the whole archive. `_archive` itself is never a unit.
    """
    units: list[Path] = []
    for child in sorted(stage.iterdir()):
        if not child.is_dir():
            continue
        if child.name == ARCHIVE_DIRNAME:
            units.extend(sorted(g for g in child.iterdir() if g.is_dir()))
        else:
            units.append(child)
    return sorted(units, key=lambda p: p.as_posix())


def run_digest(run_dir: Path) -> str:
    """sha256 over sorted "<relpath>\\t<size>" lines.

    Size, never mtime: staging copies with `cp`, which rewrites mtimes, so an
    mtime-bearing digest would mark every run changed on every deploy — the
    exact full-re-upload this exists to avoid. The manifest file is excluded
    from its own digest so writing it is idempotent.
    """
    rows = sorted(
        f"{f.relative_to(run_dir).as_posix()}\t{f.stat().st_size}"
        for f in run_dir.rglob("*")
        if f.is_file() and f.name != MANIFEST_NAME
    )
    return hashlib.sha256("\n".join(rows).encode("utf-8")).hexdigest()


def write_manifests(stage: Path) -> dict[str, str]:
    """Write `_manifest.sha` into every staged run. Returns {unit_id: digest}."""
    manifests: dict[str, str] = {}
    for run in iter_run_dirs(stage):
        unit = run.relative_to(stage).as_posix()
        digest = run_digest(run)
        (run / MANIFEST_NAME).write_text(digest + "\n", encoding="utf-8")
        manifests[unit] = digest
    return manifests


def read_remote_manifests(text: str) -> dict[str, str]:
    """Parse the remote lister's "<unit_id> <digest>" lines.

    A run with no manifest yet is reported as "-", which never equals a real
    digest, so it re-uploads. Blank lines are ignored.
    """
    out: dict[str, str] = {}
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        unit, _, digest = line.partition(" ")
        if unit:
            out[unit] = digest.strip() or "-"
    return out


def partition(local: dict[str, str], remote: dict[str, str]) -> tuple[list[str], list[str]]:
    """Split into (upload, prune).

    Refuses an empty `local`: an empty stage means staging failed, and pruning
    every remote run on the strength of that would wipe the published corpus.
    """
    if not local:
        raise ValueError("refusing to compute a delta from an empty stage")
    upload = sorted(unit for unit, digest in local.items() if remote.get(unit) != digest)
    prune = sorted(unit for unit in remote if unit not in local)
    return upload, prune
