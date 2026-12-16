"""User intent: "download the standalone splat HTML" from the UI. The console that holds the run packs it on demand
(CPU only, in a background thread, so the runner proxy's 30 s header wait never bites), remembers the progress for the
UI to poll, and serves the cached file with its proper name. This module is the registry and the pure state logic;
app.py only maps it onto /api/runs/{id}/splat-html. The packing itself is blenderbench.splat_share (also the CLI's).
"""
from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Callable

from blenderbench import splat_share

MIN_MB, MAX_MB = 5.0, 200.0
MAX_MESSAGES = 20
RETRY_WINDOW_S = 600  # a failed pack's error stays visible this long; after it the entry is dropped (state "none", retry freely)


class Refusal(Exception):
    """A request the console answers with an error body: status plus a plain message."""

    def __init__(self, status: int, message: str, code: str | None = None):
        super().__init__(message)
        self.status, self.message, self.code = status, message, code


def clamp_mb(value: float | None) -> float:
    if value is None:
        return splat_share.DEFAULT_MAX_MB
    return min(MAX_MB, max(MIN_MB, float(value)))


class _Pack:
    def __init__(self) -> None:
        self.started = time.time()
        self.messages: list[str] = []
        self.error: str | None = None
        self.done = False
        self.finished: float | None = None


def sweep_leftovers(runs_root: Path) -> list[Path]:
    """Console start: drop the orphan .part files and temp dirs an interrupted pack left (the CLI's own are kept: only old ones go)."""
    return splat_share.sweep_leftovers(runs_root)


class SharePacks:
    """In-flight and failed packs per (run, size budget). Finished packs live on disk (the cache), not here."""

    def __init__(self, pack: Callable | None = None, tool_check: Callable | None = None):
        # looked up at call time so a runner-side swap of splat_share's functions (and tests) takes effect
        self._pack = pack or (lambda *a, **k: splat_share.share_run_cached(*a, **k))
        self._tool_check = tool_check or (lambda: splat_share.find_splat_transform())
        self._lock = threading.Lock()
        self._packs: dict[tuple[str, float], _Pack] = {}

    def _prune(self) -> None:
        """Forget finished packs (the cache on disk is the record of a success) and failures past the retry window. Hold the lock."""
        now = time.time()
        for key, pack in list(self._packs.items()):
            if pack.done and (pack.error is None or now - (pack.finished or now) > RETRY_WINDOW_S):
                del self._packs[key]

    def _view(self, run: Path, config, max_mb: float) -> dict:
        base = {"run_id": run.name, "filename": splat_share.share_filename(run.name), "max_mb": max_mb}
        why = splat_share.finished_splat(run)
        if why:
            return {**base, "state": "unavailable", "reason": why}
        hit = splat_share.cached_share(run, config, max_mb=max_mb)
        if hit:
            return {**base, "state": "ready", "cached": True, "bytes": hit.bytes, "level": hit.level, "splats": hit.splats}
        with self._lock:
            self._prune()
            pack = self._packs.get((run.name, max_mb))
            if pack and not pack.done:
                return {**base, "state": "packing", "messages": list(pack.messages), "seconds": round(time.time() - pack.started)}
            if pack and pack.error:
                return {**base, "state": "failed", "error": pack.error}
        return {**base, "state": "none"}

    def status(self, run: Path, config, max_mb: float | None = None) -> dict:
        return self._view(run, config, clamp_mb(max_mb))

    def start(self, run: Path, config, max_mb: float | None = None) -> dict:
        """Begin packing unless the file is cached or a pack is already running; returns the same view as status."""
        mb = clamp_mb(max_mb)
        why = splat_share.finished_splat(run)
        if why:
            raise Refusal(404, f"{run.name}: {why}", "no-splat")
        view = self._view(run, config, mb)
        if view["state"] == "ready":
            return view
        # Check-and-register under one lock: two requests racing in cannot both start a thread (the loser sees "packing").
        with self._lock:
            self._prune()
            running = self._packs.get((run.name, mb))
            if running is None or running.done:
                try:
                    self._tool_check()
                except splat_share.ShareError as exc:
                    raise Refusal(503, str(exc), "tool-missing") from exc
                pack = self._packs[(run.name, mb)] = _Pack()
            else:
                pack = None
        if pack is None:
            return self._view(run, config, mb)
        threading.Thread(target=self._work, args=(run, config, mb, pack), daemon=True, name=f"splat-share-{run.name}").start()
        return self._view(run, config, mb)

    def _work(self, run: Path, config, mb: float, pack: _Pack) -> None:
        def progress(message: str) -> None:
            pack.messages = (pack.messages + [message])[-MAX_MESSAGES:]
        try:
            self._pack(run, config, max_mb=mb, progress=progress)
        except Exception as exc:  # the UI shows it; nothing else is waiting on this thread
            pack.error = str(exc) or exc.__class__.__name__
        finally:
            pack.finished = time.time()
            pack.done = True

    def file(self, run: Path, config, max_mb: float | None = None) -> tuple[Path, str]:
        """(packed file, download name) for a finished pack; 404 while there is none."""
        mb = clamp_mb(max_mb)
        why = splat_share.finished_splat(run)
        if why:
            raise Refusal(404, f"{run.name}: {why}", "no-splat")
        hit = splat_share.cached_share(run, config, max_mb=mb)
        if hit is None:
            raise Refusal(404, f"{run.name}: no packed HTML yet (start it with POST first)", "not-packed")
        return hit.path, splat_share.share_filename(run.name)
