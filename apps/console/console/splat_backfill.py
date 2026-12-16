"""User intent: "passive splatting": when this console is idle it makes the missing splats one by one, so a
person never has to queue 293 MAKE SPLATS by hand. The operator switches it on per console (this PC or any
runner, same code); anything a person queues goes first (the console's scheduler ranks and preempts backfill jobs
below every person-queued one), and it never retries a run it already failed on, also after a restart.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Awaitable, Callable

from .paths import runner_state_dir

ORIGIN = "backfill"
JOB_TYPE = "splat"
TICK_S = 30.0  # how often an idle console looks for the next run
TRACK_TICK_S = 10.0  # ... while its own splat job is queued or running (so the next one follows quickly)
SCAN_CACHE_S = 20.0  # a status poll never rescans the runs folder more often than this
MAX_SKIPPED_SHOWN = 20
MAX_DONE_SHOWN = 10

_TS = re.compile(r"(\d{8})-(\d{6})$")
_LOCK = threading.Lock()


def settings_path() -> Path:
    return runner_state_dir() / "splat-backfill.json"


def load_state() -> dict:
    """{"enabled": bool, "skipped": [{"run_id", "reason", "at"}]}; a missing or damaged file means off and nothing
    skipped (never a surprise GPU job)."""
    try:
        raw = json.loads(settings_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = None
    raw = raw if isinstance(raw, dict) else {}
    skipped = [s for s in raw.get("skipped", []) if isinstance(s, dict) and isinstance(s.get("run_id"), str)] \
        if isinstance(raw.get("skipped"), list) else []
    return {"enabled": raw.get("enabled") is True,
            "skipped": [{"run_id": s["run_id"], "reason": str(s.get("reason") or "")[:200], "at": str(s.get("at") or "")}
                        for s in skipped]}


def save_state(**changes) -> None:
    """Merge `enabled` and/or `skipped` into the state file, atomically."""
    path = settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with _LOCK:
        state = {**load_state(), **changes}
        tmp = path.with_name(path.name + f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(state, indent=2), encoding="utf-8")
        os.replace(tmp, path)


def load_enabled() -> bool:
    return load_state()["enabled"]


def save_enabled(enabled: bool) -> None:
    save_state(enabled=bool(enabled))


@dataclass(frozen=True)
class Candidate:
    run_id: str
    gated: bool  # the run's vote is gated on the splat (scene tasks): these go first
    stamp: int  # the run id's timestamp, YYYYMMDDHHMMSS; newest first


def _stamp(run_id: str) -> int:
    m = _TS.search(run_id)
    return int(m.group(1) + m.group(2)) if m else 0


def scan_candidates(runs_root: Path, outputs_of: Callable[[Path, str], object | None],
                    splat_wanted: Callable[[Path, object], bool], synced_from: Callable[[Path], str | None],
                    queued: set[str]) -> list[Candidate]:
    """Runs that lack a splat but could get one here, in backfill order. Eligibility is the harness's own
    (protocol.splat_chain_wanted, passed as `splat_wanted`: status ok, task gets a splat, hero not blank, no
    finished splat) plus: scene.blend is on this PC, the run is not owned by another runner (`synced_from`: a
    sync record names one, also for a run the dev PC seeded onto it, so exactly one side backfills a run), it
    is not a virtual variant task (id with "~", e.g. <task>~animate: video-only, no static splat), and no
    splat job for it is queued or running. `outputs_of(run_dir, task_id)` resolves the task's outputs
    (outputs.outputs_for_run in the console)."""
    out: list[Candidate] = []
    try:
        entries = sorted(runs_root.iterdir())
    except OSError:
        return out
    for run_dir in entries:
        name = run_dir.name
        if name.startswith((".", "_")) or name in queued or not run_dir.is_dir():
            continue
        try:
            metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(metrics, dict) or metrics.get("status") != "ok" or not (run_dir / "scene.blend").is_file():
            continue
        task_id = str(metrics.get("task") or "")
        if "~" in task_id:
            continue
        outputs = outputs_of(run_dir, task_id)
        if outputs is None or not splat_wanted(run_dir, outputs) or synced_from(run_dir):
            continue
        out.append(Candidate(name, bool(getattr(outputs, "gates_vote_on_splat", False)), _stamp(name)))
    out.sort(key=lambda c: (0 if c.gated else 1, -c.stamp, c.run_id))
    return out


@dataclass
class JobView:
    """What the backfill needs to know about a job in the console's queue."""
    id: str
    type: str
    state: str  # pending | running | <final status: ok, error, cancelled, skipped, ...>
    run_id: str | None = None
    error: str | None = None


@dataclass
class Env:
    """The console's side, injected so the loop can be driven with a fake queue and a fake splat runner."""
    candidates: Callable[[], list[Candidate]]  # blocking scan (called off the event loop)
    live_jobs: Callable[[], list[JobView]]  # every pending or running job
    find_job: Callable[[str], JobView | None]  # any job by id, finished ones included
    queue_splat: Callable[[str], Awaitable[str]]  # queue one splat job for the run; returns its job id, raises BackfillError
    missing_tools: Callable[[], list[str]]  # what the splat job type needs and this console lacks
    quiet_until: Callable[[], datetime | None]  # end of the quiet period when GPU jobs may not start
    paused: Callable[[], bool]  # the queue is paused
    clock: Callable[[], float] = time.monotonic
    cancel_pending: Callable[[str], bool] = lambda job_id: False  # take a not-yet-started job out of the queue


class BackfillError(RuntimeError):
    pass


@dataclass
class Backfill:
    env: Env
    enabled: bool = False
    job_id: str | None = None  # the splat job this backfill queued and is waiting for
    job_run: str | None = None
    done: list[str] = field(default_factory=list)  # runs whose backfill splat job ended ok, this session
    skipped: dict[str, str] = field(default_factory=dict)  # run id -> why it is not retried (kept across restarts)
    skipped_at: dict[str, str] = field(default_factory=dict)  # run id -> when it was skipped (ISO, UTC)
    reason: str | None = None  # why nothing is being made right now (None while one is)
    remaining: int | None = None  # runs still to do, as of the last scan
    next_run: str | None = None
    _scanned_at: float | None = None
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)

    @classmethod
    def load(cls, env: Env) -> "Backfill":
        """The persisted switch and skip list: a restart must not retry every broken run (~40 GPU-min each)."""
        state = load_state()
        bf = cls(env, enabled=state["enabled"])
        for s in state["skipped"]:
            bf.skipped[s["run_id"]] = s["reason"]
            bf.skipped_at[s["run_id"]] = s["at"]
        return bf

    def _skip(self, run_id: str, reason: str) -> None:
        self.skipped[run_id] = reason[:200]
        self.skipped_at[run_id] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        self._save_skipped()

    def _save_skipped(self) -> None:
        save_state(skipped=[{"run_id": r, "reason": why, "at": self.skipped_at.get(r, "")}
                            for r, why in self.skipped.items()])

    # --- the operator's switch ----------------------------------------------------------------
    def set_enabled(self, enabled: bool, persist: bool = True) -> None:
        """Off stops new jobs. A splat job of ours that has not started is taken back out of the queue; a running
        one finishes."""
        self.enabled = bool(enabled)
        if persist:
            save_enabled(self.enabled)
        if not self.enabled:
            self._cancel_unstarted()

    def _cancel_unstarted(self) -> None:
        if self.job_id is None:
            return
        job = self.env.find_job(self.job_id)
        if job is not None and job.state == "pending" and self.env.cancel_pending(self.job_id):
            self.job_id = self.job_run = None
            self._scanned_at = None  # the run is a candidate again

    def adopt(self, job_id: str, run_id: str | None) -> None:
        """A backfill splat job the journal brought back after a restart is ours again (status, skip on failure)."""
        if self.job_id is None:
            self.job_id, self.job_run = job_id, run_id

    def clear_skipped(self) -> int:
        n = len(self.skipped)
        self.skipped.clear()
        self.skipped_at.clear()
        self._save_skipped()
        return n

    # --- one look at the queue ------------------------------------------------------------------
    def _settle(self) -> bool:
        """Account for the job we are waiting on. True while it is still queued or running."""
        if self.job_id is None:
            return False
        job = self.env.find_job(self.job_id)
        run = self.job_run or ""
        if job is not None and job.state in ("pending", "running"):
            return True
        if job is None:
            self._skip(run, "its backfill job was removed from the queue")
        elif job.state == "ok":
            self.done.append(run)  # a scan that still lists it moves it to skipped (see _refresh)
        else:
            self._skip(run, job.error or f"job ended {job.state}")
        self.job_id = self.job_run = None
        self._scanned_at = None  # the splat folder changed: the next look rescans
        return False

    async def _refresh(self) -> list[Candidate]:
        found = await asyncio.to_thread(self.env.candidates)
        self._scanned_at = self.env.clock()
        listed = {c.run_id for c in found}
        for run in set(self.done) & listed:
            # Its splat job reported ok yet the run still lacks a splat: do not loop on it.
            if run not in self.skipped:
                self._skip(run, "its splat job ended ok but no splat appeared")
        todo = [c for c in found if c.run_id not in self.skipped and c.run_id != self.job_run]
        self.remaining = len(todo) + (1 if self.job_run else 0)
        self.next_run = todo[0].run_id if todo else None
        return todo

    async def tick(self) -> None:
        """Settle the job we queued, then (switched on, console idle, GPU allowed) queue the next one."""
        async with self._lock:  # the loop and a switch-on request never both queue
            await self._tick()

    async def _tick(self) -> None:
        waiting = self._settle()
        if waiting:
            self.reason = None
            return
        if not self.enabled:
            self.reason = None
            return
        missing = await asyncio.to_thread(self.env.missing_tools)
        if missing:
            self.reason = "this console cannot make splats: missing " + "; ".join(missing)
            return
        if self.env.paused():
            self.reason = "the queue is paused"
            return
        busy = self.env.live_jobs()
        if busy:
            self.reason = f"waiting for {len(busy)} other job{'s' if len(busy) != 1 else ''} in the queue to finish"
            return
        until = self.env.quiet_until()
        if until is not None:
            self.reason = f"quiet hours until {until.strftime('%H:%M')}"
            return
        todo = await self._refresh()
        if not todo:
            self.reason = "nothing left to make" if not self.skipped else "nothing left to make (skipped runs are listed)"
            return
        # Someone may have queued work while the scan ran: they go first.
        if self.env.live_jobs():
            self.reason = "waiting for other jobs in the queue to finish"
            return
        run_id = todo[0].run_id
        try:
            self.job_id = await self.env.queue_splat(run_id)
            self.job_run = run_id
            self.reason = None
            if not self.enabled:  # switched off while the job was being queued
                self._cancel_unstarted()
        except BackfillError as exc:
            self._skip(run_id, str(exc))
            self.reason = f"could not queue {run_id}: {exc}"

    # --- what the UI shows ------------------------------------------------------------------------
    async def status(self, refresh: bool = False) -> dict:
        self._settle()
        stale = self._scanned_at is None or self.env.clock() - self._scanned_at > SCAN_CACHE_S
        if self.job_id is None and (refresh or stale):
            await self._refresh()  # the remaining count and the next run, also while others are busy
        job = self.env.find_job(self.job_id) if self.job_id else None
        making = None
        if self.job_id and job is not None and job.state in ("pending", "running"):
            making = {"job_id": self.job_id, "run_id": self.job_run, "state": job.state}
        if making:
            state = "making"
        elif not self.enabled:
            state = "off"
        elif self.reason and self.reason.startswith("nothing left"):
            state = "done"
        else:
            state = "waiting"
        return {
            "enabled": self.enabled,
            "state": state,  # off | making | waiting | done
            "making": making,
            # Switching off stops new jobs only: a running backfill splat finishes (a queued eval still stops it
            # and requeues it, like any splat job).
            "finishing_after_off": bool(making and not self.enabled),
            "reason": None if making else self.reason,
            "next_run": self.next_run,
            "remaining": self.remaining,
            "done_this_session": len(self.done),
            "done": self.done[-MAX_DONE_SHOWN:][::-1],
            "skipped": [{"run_id": r, "reason": why, "at": self.skipped_at.get(r, "")}
                        for r, why in list(self.skipped.items())[-MAX_SKIPPED_SHOWN:]],
            "skipped_count": len(self.skipped),
        }
