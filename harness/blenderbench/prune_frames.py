"""User intent: per-frame PNGs are only an intermediate for animation/sweep webms;
reclaim their disk once the video is verified, never touching anything else.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

from .archive import ARCHIVE_DIRNAME
from .capture import count_frames, remove_frames_dir, verify_output


@dataclass
class PruneEntry:
    run_id: str
    path: Path
    bytes: int


@dataclass
class PruneReport:
    entries: list[PruneEntry] = field(default_factory=list)
    skipped: list[tuple[str, str]] = field(default_factory=list)  # (path, reason)

    @property
    def total_bytes(self) -> int:
        return sum(e.bytes for e in self.entries)


def _dir_bytes(path: Path) -> int:
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())


def _referenced_videos(metrics: dict) -> set[str]:
    capture = metrics.get("capture")
    if not isinstance(capture, dict):
        return set()
    refs = set()
    if isinstance(capture.get("video"), str):
        refs.add(capture["video"])
    for sweep in capture.get("sweeps") or []:
        if isinstance(sweep, dict) and isinstance(sweep.get("video"), str):
            refs.add(sweep["video"])
    return refs


def _run_dirs(runs_dir: Path, include_archive: bool) -> list[Path]:
    roots = [runs_dir]
    if include_archive and (runs_dir / ARCHIVE_DIRNAME).is_dir():
        roots.append(runs_dir / ARCHIVE_DIRNAME)
    out = []
    for root in roots:
        for d in sorted(root.iterdir()):
            if d.is_dir() and not d.name.startswith(("_", ".")) \
                    and (d / "metrics.json").is_file():
                out.append(d)
    return out


def prune_frames(runs_dir: Path, *, dry_run: bool = True,
                 include_archive: bool = False) -> PruneReport:
    """Remove renders/anim and renders/sweep_<slug> frame dirs that have a verified,
    metrics-referenced sibling webm. Nothing else is ever deleted."""
    report = PruneReport()
    for run in _run_dirs(runs_dir, include_archive):
        try:
            metrics = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            report.skipped.append((str(run), "metrics.json unreadable"))
            continue
        refs = _referenced_videos(metrics) if isinstance(metrics, dict) else set()
        renders = run / "renders"
        candidates = [(renders / "anim", "renders/animation.webm")]
        if renders.is_dir():
            candidates += [(d, f"renders/{d.name}.webm")
                           for d in sorted(renders.glob("sweep_*")) if d.is_dir()]
        for frames_dir, video_rel in candidates:
            if not frames_dir.is_dir():
                continue
            if video_rel not in refs:
                report.skipped.append((str(frames_dir), "webm not referenced in metrics"))
                continue
            err = verify_output(run / video_rel, video_rel)
            if err:
                report.skipped.append((str(frames_dir), err))
                continue
            size = _dir_bytes(frames_dir)
            if not dry_run:
                remove_frames_dir(frames_dir)
            report.entries.append(PruneEntry(run.name, frames_dir, size))
    return report
