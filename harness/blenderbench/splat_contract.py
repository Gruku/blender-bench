"""Which files under runs/<id>/splat/ may leave a runner.

User intent: model.ply and the training datasets are hundreds of MB and stay on the runner; only the
SPLAT viewer's contract files sync to the controller. The same list lives in
apps/web/lib/splatContract.ts and deploy/splat-publish-allowlist.txt; tests on both sides compare them.
"""
from __future__ import annotations

import re

SPLAT_DIR = "splat"
# A FINISH attempt's transaction record and staging (resume.ResumeAttempt): runner-local state of a running
# job, never part of a run's synced identity.
ATTEMPT_DIR = ".resume-attempt"
# The trained 4D model (splat4d.py, openftgs FTGS-IF, 60-100 MB): runner-only like splat/model.ply; the web gets fg.sog.
SPLAT4D_MODEL_DIR = "splat4d/model"
RUNNER_ONLY_DIRS = (ATTEMPT_DIR, SPLAT4D_MODEL_DIR)
# Publish list (relative to splat/); a trailing slash is the streamed LOD tree. Sync adds train.json
# because the /dev/splats tracker reads it.
PUBLISH_PATHS = ("lod/", "views.json", "status.json", "sky_equirect.png")
SYNC_PATHS = (*PUBLISH_PATHS, "train.json")

_SEGMENT = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]*$")
_LOD_EXT = {"json", "webp", "sog"}


def _is_lod_file(rel: str) -> bool:
    parts = rel.split("/")
    if parts[0] != "lod" or not 2 <= len(parts) <= 3:
        return False
    if not all(_SEGMENT.match(p) and p != ".." for p in parts):
        return False
    name = parts[-1]
    return "." in name and name.rsplit(".", 1)[1].lower() in _LOD_EXT


def is_syncable(run_rel: str) -> bool:
    """True for any path outside splat/; inside splat/ only the sync allowlist passes. An open FINISH
    attempt's directory and the raw 4D model (RUNNER_ONLY_DIRS) never sync."""
    if any(run_rel == d or run_rel.startswith(d + "/") for d in RUNNER_ONLY_DIRS):
        return False
    if run_rel != SPLAT_DIR and not run_rel.startswith(SPLAT_DIR + "/"):
        return True
    rel = run_rel[len(SPLAT_DIR) + 1:]
    if not rel:
        return False
    return any(_is_lod_file(rel) if entry.endswith("/") else rel == entry for entry in SYNC_PATHS)
