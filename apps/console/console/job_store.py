"""User intent: the runner's job queue must survive console restarts and runner package updates
(design 2026-11-19-runner-job-system §2.1): pending work is kept, an interrupted eval is never
silently re-run (it spends API credit), an interrupted post/maintenance job is requeued.
"""
from __future__ import annotations

import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

from .paths import runner_state_dir

VERSION = 1
# A post/maintenance job interrupted this many times (e.g. it takes the console down with it)
# ends as an error instead of looping forever.
MAX_ATTEMPTS = 3
EVAL_TYPES = ("eval", "eval-resume")  # job_types.EVAL_TYPES (kept here: job_types imports blenderbench)
EVAL_INTERRUPTED = ("console restarted mid-eval; not re-run automatically because an eval "
                    "spends API credit (queue it again to retry)")


def journal_path() -> Path:
    return runner_state_dir() / "jobs.jsonl"


def save(header: dict, jobs: list[dict], path: Path | None = None) -> None:
    """Atomically rewrite the journal: line 1 is the header, then one job per line.

    tmp + os.replace, so a crash mid-write leaves the previous journal intact. Windows may
    briefly refuse the replace while a scanner holds the file, so it is retried."""
    path = path or journal_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    lines = [json.dumps({"kind": "header", "version": VERSION, **header}, ensure_ascii=False)]
    lines += [json.dumps({"kind": "job", **job}, ensure_ascii=False) for job in jobs]
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")
        handle.flush()
        os.fsync(handle.fileno())  # on disk before the rename makes it the journal
    for attempt in range(5):
        try:
            os.replace(tmp, path)
            break
        except PermissionError:
            if attempt == 4:
                raise
            time.sleep(0.05 * (attempt + 1))
    _fsync_dir(path.parent)


def _fsync_dir(directory: Path) -> None:
    """Persist the rename itself. POSIX only: Windows cannot open a directory this way, and
    NTFS journals the rename's metadata."""
    if os.name == "nt":
        return
    try:
        fd = os.open(directory, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


class JournalWriter:
    """Writes journal snapshots on one background thread, so the console's event loop never
    waits on the disk (or on save()'s retry sleeps). Snapshots coalesce: the newest wins, and
    a caller that needs its state on disk (an eval about to start) waits for its generation."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._next: tuple[int, dict, list[dict], Path] | None = None
        self._gen = 0
        self._done_gen = 0
        self._ok = True
        self._error: str | None = None
        self._thread: threading.Thread | None = None

    @property
    def error(self) -> str | None:
        with self._cond:
            return None if self._ok else self._error

    def submit(self, header: dict, jobs: list[dict], path: Path) -> int:
        with self._cond:
            self._gen += 1
            self._next = (self._gen, header, jobs, path)
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._loop, name="job-journal",
                                                daemon=True)
                self._thread.start()
            self._cond.notify_all()
            return self._gen

    def wait(self, gen: int, timeout: float = 30.0) -> tuple[bool, str | None]:
        """(written ok, error) once a write covering `gen` has finished."""
        with self._cond:
            if not self._cond.wait_for(lambda: self._done_gen >= gen, timeout):
                return False, f"journal write still pending after {timeout:g} s"
            return self._ok, self._error

    def flush(self, timeout: float = 30.0) -> bool:
        with self._cond:
            gen = self._gen
        return self.wait(gen, timeout)[0]

    def _loop(self) -> None:
        while True:
            with self._cond:
                self._cond.wait_for(lambda: self._next is not None)
                gen, header, jobs, path = self._next
                self._next = None
            try:
                save(header, jobs, path)
                ok, error = True, None
            except Exception as exc:  # noqa: BLE001 - reported to waiters and the log
                ok, error = False, f"{type(exc).__name__}: {exc}"
                print(f"[console] could not journal the job queue: {error}")
            with self._cond:
                self._done_gen, self._ok, self._error = gen, ok, error
                self._cond.notify_all()


WRITER = JournalWriter()


def load(path: Path | None = None) -> tuple[dict, list[dict]] | None:
    """(header, jobs) from the journal, or None when there is none.

    A journal that cannot be parsed is moved aside (never deleted) and treated as empty, so a
    corrupt file can't keep the console from starting."""
    path = path or journal_path()
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    header: dict | None = None
    jobs: list[dict] = []
    try:
        for line in text.splitlines():
            if not line.strip():
                continue
            entry = json.loads(line)
            if not isinstance(entry, dict):
                raise ValueError("journal line is not an object")
            kind = entry.pop("kind", None)
            if kind == "header":
                header = entry
            elif kind == "job":
                jobs.append(entry)
        if header is None or header.get("version") != VERSION:
            raise ValueError(f"unsupported journal header: {header!r}")
    except (ValueError, json.JSONDecodeError) as exc:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S")
        aside = path.with_name(f"{path.name}.corrupt-{stamp}")
        try:
            os.replace(path, aside)
        except OSError:
            pass
        print(f"[console] job journal unreadable ({exc}); moved to {aside.name}, starting empty")
        return None
    return header, jobs


def recover(jobs: list[dict], now_iso: str | None = None) -> tuple[list[dict], list[dict]]:
    """Apply the restart rules to journaled jobs. Returns (pending, done), each in order.

    - pending stays pending;
    - a running eval becomes an error (paid work, never silently re-run);
    - a running post/maintenance job goes back to the FRONT of pending with attempt + 1,
      unless it has already been interrupted MAX_ATTEMPTS times (then error);
    - finished jobs stay finished.
    """
    now_iso = now_iso or datetime.now(timezone.utc).isoformat()
    requeued: list[dict] = []
    pending: list[dict] = []
    done: list[dict] = []
    for job in jobs:
        status = job.get("status")
        if status == "running":
            job = dict(job)
            if job.get("type", "eval") in EVAL_TYPES:
                job.update(status="error", error=EVAL_INTERRUPTED, finished_iso=now_iso)
                done.append(job)
                continue
            attempt = int(job.get("attempt") or 1)
            if attempt >= MAX_ATTEMPTS:
                job.update(status="error", finished_iso=now_iso,
                           error=f"interrupted by {attempt} console restarts; not requeued again")
                done.append(job)
                continue
            job.update(status="pending", attempt=attempt + 1, started_iso=None,
                       requeued_iso=now_iso)
            requeued.append(job)
        elif status == "pending":
            pending.append(dict(job))
        else:
            done.append(dict(job))
    return requeued + pending, done
