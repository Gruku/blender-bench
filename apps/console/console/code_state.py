"""Which code this console process loaded, and whether the checkout has moved on since.

User intent: a console that kept running through merges silently served 500s and refused splat jobs because Python
had loaded the old harness; the operator wants the console, the station window and Eval Lab to say "restart the
console" instead (2026-11-30). One source of truth: this module, reported in /api/health under "code".
"""
from __future__ import annotations

import hashlib
import subprocess
import threading
import time
from pathlib import Path


# Everything a running console has already imported or parsed. Static files, tests and docs are read per request or
# not at all, so editing them never makes a console stale.
WATCHED: tuple[str, ...] = (
    "apps/console/console",
    "apps/console/pyproject.toml",
    "apps/console/uv.lock",
    "harness/blenderbench",
    "harness/config.toml",
    "harness/pyproject.toml",
    "harness/uv.lock",
)
EXCLUDED: tuple[str, ...] = (
    "apps/console/console/static",
    # bytecode caches are ignored by git, but a stray one must not count as a change
    "**/__pycache__",
)
PATHSPEC: tuple[str, ...] = (*WATCHED, *(f":(exclude){p}" for p in EXCLUDED))

# "Now" is recomputed at most this often; /api/health is polled every few seconds.
CHECK_TTL_S = 45.0
GIT_TIMEOUT_S = 10.0
_MAX_FILES = 8
_MAX_FINGERPRINT_BYTES = 8 * 1024 * 1024


def _git(root: Path, *args: str) -> str | None:
    """Stdout of a git command in `root`, or None for any failure (no git, not a checkout, timeout)."""
    try:
        done = subprocess.run(
            # --no-optional-locks: status/diff must not take .git/index.lock in a checkout other sessions commit in.
            ["git", "--no-optional-locks", "-C", str(root), *args],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=GIT_TIMEOUT_S, stdin=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout if done.returncode == 0 else None


def snapshot(root: Path) -> dict | None:
    """The revision (last commit touching the watched paths), whether they are dirty and a fingerprint of that
    dirt, so a second edit to an already-dirty file still counts. None when `root` is not a readable checkout."""
    rev = _git(root, "log", "-1", "--format=%H", "--", *PATHSPEC)
    if rev is None or not rev.strip():
        return None
    status = _git(root, "status", "--porcelain", "--untracked-files=all", "--", *PATHSPEC)
    if status is None:
        return None
    dirty = bool(status.strip())
    fingerprint = ""
    if dirty:
        digest = hashlib.sha1()
        digest.update(status.encode("utf-8", "replace"))
        digest.update((_git(root, "diff", "HEAD", "--", *PATHSPEC) or "")[:_MAX_FINGERPRINT_BYTES].encode("utf-8", "replace"))
        for line in status.splitlines():
            if line.startswith("??"):  # untracked: the status line has no content, so fold the file in
                try:
                    stat = (root / line[3:].strip().strip('"')).stat()
                    digest.update(f"{line}:{stat.st_size}:{stat.st_mtime_ns}".encode())
                except OSError:
                    pass
        fingerprint = digest.hexdigest()
    return {"rev": rev.strip(), "dirty": dirty, "fingerprint": fingerprint}


def _short(rev: str | None) -> str:
    return (rev or "unknown")[:12]


def compare(started: dict | None, now: dict | None, root: Path | None = None) -> dict:
    """The verdict: state "fresh" | "stale" | "unknown", a sentence for the operator, how many commits and which
    files differ. Pure apart from the git reads that count commits and name files."""
    if started is None:
        return {"state": "unknown", "reason": "this console could not read the git revision it started on", "commits_behind": None, "files": []}
    if now is None:
        return {"state": "unknown", "reason": "the checkout's git revision can't be read right now", "commits_behind": None, "files": []}
    if started["rev"] == now["rev"] and started["fingerprint"] == now["fingerprint"]:
        return {"state": "fresh", "reason": None, "commits_behind": 0, "files": []}
    behind: int | None = None
    files: list[str] = []
    if root is not None:
        if started["rev"] != now["rev"]:
            ancestor = _git(root, "merge-base", "--is-ancestor", started["rev"], "HEAD") is not None
            counted = _git(root, "rev-list", "--count", f"{started['rev']}..HEAD", "--", *PATHSPEC) if ancestor else None
            behind = int(counted.strip()) if counted and counted.strip().isdigit() else None
        names = _git(root, "diff", "--name-only", started["rev"], "--", *PATHSPEC)
        files = [n for n in (names or "").splitlines() if n.strip()]
    if started["rev"] != now["rev"]:
        what = f"{behind} commits touch" if behind and behind > 1 else "1 commit touches" if behind == 1 else "other commits touch"
        reason = (f"started on {_short(started['rev'])}, checkout has {_short(now['rev'])}"
                  f"{' plus uncommitted changes' if now['dirty'] else ''}: {what} the console or harness")
    elif now["dirty"] and not started["dirty"]:
        reason = f"started on {_short(started['rev'])}; the console or harness has uncommitted changes since"
    elif started["dirty"] and not now["dirty"]:
        reason = f"started on {_short(started['rev'])} plus uncommitted changes that are gone from the checkout"
    else:
        reason = f"started on {_short(started['rev'])}; uncommitted changes to the console or harness changed since"
    return {"state": "stale", "reason": reason, "commits_behind": behind, "files": files[:_MAX_FILES], "files_total": len(files)}


class CodeWatch:
    """Records the code at construction (process start) and answers "has the checkout moved?" from a short cache."""

    def __init__(self, root: Path | None = None) -> None:
        # The tree this code was imported from (apps/console/console/code_state.py -> repo root), not BENCH_REPO_ROOT,
        # which may point a test or a runner at another data checkout.
        self.root = (root or Path(__file__).resolve().parents[3]).resolve()
        self.started_at = time.time()
        self.started = snapshot(self.root)
        # True when the start snapshot failed (git timeout or missing at import) and was read on a later report: it
        # then describes the tree at that later time, which may already be newer than the code loaded.
        self.started_late = False
        self._lock = threading.Lock()  # guards the cache swap only; git never runs under it
        self._cached: tuple[float, dict] | None = None
        self._refreshing = False

    def report(self) -> dict:
        with self._lock:
            hit = self._cached
            if hit is not None and time.monotonic() - hit[0] < CHECK_TTL_S:
                return hit[1]
            if hit is not None and self._refreshing:
                return hit[1]  # someone is already reading git; serve the last answer rather than wait
            self._refreshing = True
        try:
            if self.started is None:
                self.started = snapshot(self.root)
                self.started_late = self.started is not None
            now = snapshot(self.root)
            verdict = compare(self.started, now, self.root)
            if self.started_late and verdict["state"] == "stale":
                verdict["reason"] += " (the start revision was read late, after git failed at start, so this may undercount)"
            value = {
                **verdict,
                "started": {**(self.started or {}), "at": self.started_at, "late": self.started_late} if self.started else None,
                "checkout": {**now, "checked_at": time.time()} if now else None,
            }
            with self._lock:
                self._cached = (time.monotonic(), value)
            return value
        finally:
            with self._lock:
                self._refreshing = False


_WATCH: CodeWatch | None = None
_WATCH_LOCK = threading.Lock()


def watch() -> CodeWatch:
    """The process-wide watch; created on first use, which is at app import (see app.py)."""
    global _WATCH
    with _WATCH_LOCK:
        if _WATCH is None:
            _WATCH = CodeWatch()
        return _WATCH
