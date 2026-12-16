# User intent: give every run that has an animation or orbit .webm a stored .mp4 twin (plays on iOS, social, editors),
# for runs made before the harness started encoding one. Idempotent; belongs on the runner that owns the run (heavy CPU
# stays off the dev PC, and sync then pulls the MP4s); never touches runs pulled by run sync unless forced.
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import json

from .capture import transcode_webm_to_mp4
from .jobs import owns_metrics
from .prune_frames import _run_dirs

# renders/<name>.webm -> renders/<name>.mp4
VIDEO_NAMES = ("animation", "orbit")


@dataclass
class Mp4Report:
    made: list[str] = field(default_factory=list)       # "<run>/renders/<name>.mp4" written (or would be, on a dry run)
    up_to_date: list[str] = field(default_factory=list)
    failed: list[tuple[str, str]] = field(default_factory=list)  # (path, reason)
    runs: int = 0                                       # runs looked at
    runs_without_video: int = 0
    skipped_synced: list[tuple[str, str | None]] = field(default_factory=list)  # (run id, runner id) pulled by run sync
    problems: list[tuple[str, str]] = field(default_factory=list)  # (run id, why) for ids that could not be processed


def needs_mp4(mp4: Path) -> bool:
    """True when the .mp4 is missing or empty. No mtime or size comparison with the webm: run sync does not keep
    mtimes, and the encoders delete the twin whenever they re-encode the webm, so an existing twin is current."""
    try:
        return not mp4.is_file() or mp4.stat().st_size == 0
    except OSError:
        return True


def _sync_runner(run: Path) -> str | None:
    try:
        return json.loads((run.parent / ".sync" / f"{run.name}.json").read_text(encoding="utf-8")).get("runner_id")
    except (OSError, ValueError, AttributeError):
        return None


def backfill_mp4(runs_dir: Path, run_ids: list[str] | None = None, *, dry_run: bool = False,
                 include_archive: bool = False, force: bool = False, force_synced: bool = False) -> Mp4Report:
    """Transcode each run's animation/orbit .webm that lacks an .mp4 (`force`: redo existing ones too).
    `run_ids` None = every run. A run pulled from a runner by run sync (runs/.sync/<id>.json) is skipped and
    reported unless `force_synced`: writing into it changes its local fingerprint, and later runner-side changes
    would then show as sync conflicts and never be pulled."""
    report = Mp4Report()
    wanted = set(run_ids) if run_ids is not None else None
    runs = _run_dirs(runs_dir, include_archive)
    if wanted is not None:
        have = {r.name for r in runs}
        archived = {r.name for r in _run_dirs(runs_dir, True)} - have
        for rid in sorted(wanted - have):
            report.problems.append((rid, "archived, pass --include-archive" if rid in archived else "not found"))
    for run in runs:
        if wanted is not None and run.name not in wanted:
            continue
        if not owns_metrics(run) and not force_synced:
            report.skipped_synced.append((run.name, _sync_runner(run)))
            continue
        report.runs += 1
        found = False
        for name in VIDEO_NAMES:
            webm = run / "renders" / f"{name}.webm"
            if not webm.is_file() or webm.stat().st_size == 0:
                continue
            found = True
            mp4 = webm.with_suffix(".mp4")
            rel = f"{run.name}/renders/{mp4.name}"
            if not (force or needs_mp4(mp4)):
                report.up_to_date.append(rel)
            elif dry_run:
                report.made.append(rel)
            else:
                err = transcode_webm_to_mp4(webm, mp4)
                (report.failed.append((rel, err)) if err else report.made.append(rel))
        if not found:
            report.runs_without_video += 1
    return report
