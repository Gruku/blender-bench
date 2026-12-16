"""FastAPI backend for the Blender-Bench Run Console.

Wraps the ``blenderbench`` harness so an operator can list/add contestants,
launch runs, and browse results. Runs are SERIAL: a run opens a GUI Blender
window and binds port 9876, so only one may be in progress at a time.

Execution is a SERIAL QUEUE. Operators enqueue (task x contestant) jobs; a
single background worker drains them one at a time so two Blenders never run
concurrently. When the queue empties the worker exits; enqueuing again restarts
it.
"""
from . import stdio_guard

# First, before anything prints: output goes to the agent's log file, never to a pipe that may die.
stdio_guard.install()

import asyncio
import hashlib
import hmac
import json
import os
import re
import shutil
import socket
import threading
import time
import urllib.parse
from decimal import Decimal
from dataclasses import asdict, dataclass, fields, replace
from datetime import datetime, timezone
from pathlib import Path

from starlette.concurrency import run_in_threadpool

import httpx
import yaml
from fastapi import FastAPI, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field

from blenderbench import glb_optimize
from blenderbench.archive import ARCHIVE_DIRNAME
from blenderbench.capture import MAX_SWEEP_PARAMS, SWEEP_FRAMES, count_frames, slug_param
from blenderbench.config import load_config
from blenderbench.outputs import outputs_for, outputs_for_run
from blenderbench.blender.control import OPERATOR_CANCEL, TOOL_TIMEOUT, RunControl
from blenderbench.contestants import load_contestants, normalize_slug
from blenderbench.protocol import (
    POST_STEP_METRICS_KEY,
    ResumeAttemptFailed,
    ResumeNotStarted,
    deferred_post_jobs,
    splat_chain_wanted,
    patch_capture_metrics,
    resume_run,
    run_once,
    run_once_oneshot,
)
from blenderbench.resume import (
    ResumeError,
    has_open_attempt,
    last_transcript_status,
    recover_interrupted_attempts,
    resume_refusal,
    stop_info,
)
from blenderbench.prompts import list_category_system_prompts, load_system_prompt
from blenderbench.providers.routing import (
    ROUTE_KEY_ENVS,
    ROUTE_LABELS,
    ROUTE_OPENROUTER,
    MissingApiKeyError,
    build_provider,
    direct_list_price,
    direct_long_context_price,
    is_direct_route,
    missing_credential_envs,
    provider_route,
    route_configured,
)
from blenderbench.splat_contract import is_syncable
from blenderbench.task_chain import find_upstream_run
from blenderbench.splat_share import share_filename
from blenderbench.task_inputs import image_refs, run_refusal, vision_error
from blenderbench.task_variants import (
    VARIANT_SEP, has_variant, load_template, make_variant, parse_variant_id, resolve_task, template_path, variant_drift,
)
from blenderbench.tasks import load_default_views_table, load_task, prompts_compatible

from .paths import (
    contestants_path,
    harness_config_path,
    published_runs_path,
    repo_root,
    runner_state_dir,
    runs_root,
    tasks_dir,
)
from . import content as content_sync
from . import code_state
from . import (capabilities, job_exec, job_progress, job_store, job_types, key_slots, lan_sync, quiet_hours,
               run_seed, runner_mcp, runner_secrets, spend_cap, splat_backfill, splat_share_pack)

# Record the code this process runs now (git revision of what it just imported), once, for /api/health "code".
code_state.watch()


# Transcript event types after which the harness is blocked awaiting the model's
# next turn — the in-flight llm_call has not been written yet (it is logged only
# on completion), so the newest event is one of these. "image" is the last event
# for vision contestants: raw.py writes it AFTER the tool_result when a tool
# returns an image and vision is on. "tool_call_malformed" is the retry path
# (malformed args, retries left) where the model is re-called. A terminal
# "status" event is deliberately excluded — it marks the end of the
# conversation, not a wait.
_WAITING_ON_MODEL_EVENTS = frozenset(
    {"user", "system_prompt", "tool_result", "tool_error", "image",
     "tool_call_malformed", "resume"}
)

# The harness mirrors an in-flight streaming call to stream_progress.json. A
# file older than this (a call that crashed mid-write) is ignored so it can't
# mask the honest "waiting on model" state.
_STREAM_PROGRESS_STALE_S = 30.0


def _read_stream_progress(run_dir: Path, last_event_ts: datetime | None) -> dict | None:
    """Parse a fresh stream_progress.json, or None if absent/stale/malformed.

    Fresh means updated after the newest transcript event and within
    ``_STREAM_PROGRESS_STALE_S`` of now — a live streaming heartbeat, not a
    leftover from a crashed call.
    """
    path = run_dir / "stream_progress.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeError):
        return None
    if not isinstance(data, dict):
        return None
    try:
        updated = datetime.fromisoformat(data["updated_at"])
        # A naive updated_at makes the aware-minus-naive subtraction (and the
        # comparison) raise TypeError — treat it as malformed, not a 500.
        now = datetime.now(timezone.utc)
        if (now - updated).total_seconds() > _STREAM_PROGRESS_STALE_S:
            return None
        if last_event_ts is not None and updated <= last_event_ts:
            return None
    except (KeyError, TypeError, ValueError):
        return None
    return data


# --- Serial job queue (module-level state) ----------------------------------
@dataclass
class Job:
    """A single (task x contestant) unit of work in the serial queue."""

    id: str
    task: str = ""
    contestant: str = ""
    mode: str = "full"
    rep: int | None = None
    status: str = "pending"  # pending | running | ok | error | cancelled
    run_id: str | None = None
    error: str | None = None
    enqueued_iso: str = ""
    started_iso: str | None = None
    # Chained task: id of the upstream job queued in the same batch. The job
    # starts from exactly that job's run, and is not run if it didn't succeed.
    after_job: str | None = None
    # Animate variant launched from a run: the run whose scene it animates (pinned, harness upstream_run_id).
    source_run_id: str | None = None
    # Generic job envelope (runner-workhorse-002). Evals keep task/contestant/mode
    # as their subject; other types carry {"run_id": ...} in `subject`.
    type: str = "eval"
    subject: dict | None = None
    params: dict | None = None
    job_class: str = "eval"  # eval | post | maintenance: scheduling priority (runner-workhorse-007)
    key: str | None = None  # natural idempotency key: an identical pending/running job is not queued twice
    result: dict | None = None
    origin: str | None = None
    # Persistence (runner-workhorse-003): attempt grows each time a console restart
    # interrupts a post/maintenance job and it is requeued (evals are never requeued).
    attempt: int = 1
    finished_iso: str | None = None
    requeued_iso: str | None = None
    # Scheduler (runner-workhorse-007). depends_on: run only after each listed job ended
    # ok, else end "skipped". after: run only after each listed job ended, whatever the
    # outcome. parent: the eval whose post-step this is (runs before the next eval).
    depends_on: list[str] | None = None
    after: list[str] | None = None
    parent: str | None = None
    preemptions: int = 0  # times an eval took the blender lane back (requeued from scratch)


def _is_eval(job) -> bool:
    """An eval or an eval-resume: the jobs that spend model money and hold the Blender lane, so the
    pause, key-change, journaling, preemption and queue-stopping-error rules apply to both."""
    return job_types.is_eval_type(getattr(job, "type", None))


# --- Spend allowance (spend_cap.py): a key over its monthly allowance starts no NEW paid work -------------
# Evals and eval-resumes are the only jobs that call a provider. They are refused at enqueue and held while
# pending (like the pause, but per key); a running job is never stopped. Spend = this console's runs plus
# the synced copies it holds, month-to-date UTC, attributed per key slot exactly as the Eval Lab's panel does.
_SPEND_INDEX = spend_cap.RunSpendIndex()
_ARCHIVE_SPEND_INDEX = spend_cap.RunSpendIndex()


def _iter_archived_run_dirs() -> list[Path]:
    root = runs_root() / ARCHIVE_DIRNAME
    if not root.is_dir():
        return []
    return [entry for entry in root.iterdir() if entry.is_dir() and (entry / "metrics.json").exists()]


def _spend_ledger_path() -> Path:
    return runner_state_dir() / spend_cap.LEDGER_NAME


def _spend_fleet_path() -> Path:
    return runner_state_dir() / spend_cap.FLEET_NAME


def _spend_rows() -> list[dict]:
    """Every run that billed a key, each once: live runs, else archived ones, else deleted ones (the ledger)."""
    return spend_cap.merge_rows(_SPEND_INDEX.rows(_iter_run_dirs),
                                _ARCHIVE_SPEND_INDEX.rows(_iter_archived_run_dirs),
                                spend_cap.read_ledger(_spend_ledger_path()))


def _record_deleted_spend(run_dirs: dict[str, Path]) -> str | None:
    """Append each run's cost to the spend ledger BEFORE its directory goes (deleted work still counts toward the
    monthly allowance). Returns an error text when the ledger cannot be written: then nothing is deleted."""
    now = datetime.now(timezone.utc)
    entries = []
    for run_id, run_dir in run_dirs.items():
        try:
            metrics = _read_metrics(run_dir)
        except (OSError, ValueError):
            continue  # unreadable metrics record no cost to keep
        entry = spend_cap.ledger_entry(run_id, metrics, now) if isinstance(metrics, dict) else None
        if entry is not None:
            entries.append(entry)
    try:
        spend_cap.append_ledger(_spend_ledger_path(), entries)
    except OSError as exc:
        return f"could not record the run's spend in the ledger, nothing deleted: {exc}"
    return None


_SPEND_UI_TTL_S = 2.0
_SPEND_RECHECK_S = 60.0  # while a job is held: look again (runs deleted, month rolled over)
_SPEND_UI_CACHE: tuple[float, "_SpendCtx"] | None = None


class _SpendCtx:
    """One look at the recorded month's spend, shared by every check of a scheduler pass or request."""

    def __init__(self, now: datetime | None = None) -> None:
        self.now = now or datetime.now(timezone.utc)
        self._totals: dict | None = None
        self._fleet: dict | None = None
        self._fleet_read = False
        self._contestants: dict | None = None
        self._status: dict[str, dict] = {}

    def route_of(self, slug: str) -> str | None:
        if self._contestants is None:
            try:
                self._contestants = load_contestants(contestants_path())
            except Exception:  # noqa: BLE001 - an unreadable registry never blocks the queue here
                self._contestants = {}
        contestant = self._contestants.get(normalize_slug(slug))
        return provider_route(contestant.model) if contestant is not None else None

    def status(self, route: str) -> dict:
        found = self._status.get(route)
        if found is None:
            if self._totals is None:
                self._totals = spend_cap.month_spend(_spend_rows(), self.now)
            if not self._fleet_read:  # the Eval Lab's fleet-wide totals, while fresh: they raise this runner's own
                self._fleet, self._fleet_read = spend_cap.load_fleet(_spend_fleet_path(), self.now), True
            known = route in runner_secrets.CREDENTIALS  # a route with no saved-key store has no slots
            found = spend_cap.key_status(route, key_slots.active_key_slot(route) if known else None,
                                         key_slots.list_key_slots(route)["slots"] if known else [], self._totals,
                                         self._fleet)
            self._status[route] = found
        return found


def _spend_ui_ctx() -> _SpendCtx:
    """A recent _SpendCtx for queue reads (every pending job asks): at most a couple of seconds old."""
    global _SPEND_UI_CACHE
    now = time.monotonic()
    if _SPEND_UI_CACHE is None or now - _SPEND_UI_CACHE[0] > _SPEND_UI_TTL_S:
        _SPEND_UI_CACHE = (now, _SpendCtx())
    return _SPEND_UI_CACHE[1]


def _spend_changed() -> None:
    """An allowance or the active key changed: forget cached looks and let held jobs start if they now may."""
    global _SPEND_UI_CACHE
    _SPEND_UI_CACHE = None
    _wake()


def _spend_hold(job, ctx: _SpendCtx | None = None) -> dict | None:
    """The key status holding this pending job (its key is at or over its allowance), else None."""
    if not _is_eval(job):
        return None
    ctx = ctx or _SpendCtx()
    route = ctx.route_of(job.contestant)
    if route is None:
        return None
    status = ctx.status(route)
    return status if status["blocked"] else None


def _spend_wake_seconds() -> float | None:
    """Re-check interval while evals are held for their key's allowance, so the queue resumes by itself."""
    ctx = _SpendCtx()
    return _SPEND_RECHECK_S if any(_spend_hold(j, ctx) for j in list(_PENDING) if _is_eval(j)) else None


def _spend_refusal(contestants: list) -> JSONResponse | None:
    """409 naming every key a launch would bill that is at or over its monthly allowance (new work only)."""
    ctx = _SpendCtx()
    blocked: dict[str, dict] = {}
    for contestant in contestants:
        status = ctx.status(provider_route(contestant.model))
        if status["blocked"]:
            entry = blocked.setdefault(status["route"], {**status, "contestants": []})
            if contestant.slug not in entry["contestants"]:
                entry["contestants"].append(contestant.slug)
    if not blocked:
        return None
    return JSONResponse(status_code=409, content={
        "error": "Over the monthly allowance, nothing queued: " + "; ".join(
            f"{entry['reason']} (for {', '.join(entry['contestants'])})" for entry in blocked.values())
            + ". Running jobs are not stopped; raise or clear the allowance to start new paid runs.",
        "spend_blocked": list(blocked.values())})


_JOB_COUNTER = 0  # monotonic; source of deterministic short job ids
_PENDING: list[Job] = []  # FIFO of not-yet-started jobs
_CURRENT: Job | None = None  # the job on the BLENDER lane (one Blender at a time)
_CURRENT_CONTROL: RunControl | None = None  # process control for _CURRENT
_CPU_RUNNING: dict[str, tuple[Job, RunControl]] = {}  # the CPU lane: id -> (job, control)
_CPU_CAPACITY = 2
_WAKE: asyncio.Event | None = None  # set whenever the scheduler should look again
_WAKE_LOOP: asyncio.AbstractEventLoop | None = None
_SLOT_TASKS: set = set()  # strong refs to running job tasks
_DONE: list[Job] = []  # finished jobs (ok|error|cancelled), capped to _DONE_CAP
_DONE_CAP = 50
_WORKER: asyncio.Task | None = None  # the scheduler task (exits when nothing is runnable)
_PAUSED_REASON: str | None = None  # terminal credential/quota failure
_PAUSED_JOB_ID: str | None = None
_PAUSED_ISO: str | None = None
_PAUSED_KIND: str | None = None  # manual | error
_SHUTTING_DOWN = False
_PUBLICATION_LOCK = threading.Lock()
_CREDENTIAL_LOCK = threading.RLock()


_PERSIST_LOCK = threading.Lock()  # one consistent snapshot at a time
_RECOVERED_EVALS: list = []  # evals found complete on disk at startup: their children to queue
# Outcome of every recent eval, by job id: {"status", "run_id", "task"}. A chained eval
# looks its upstream up here, since _DONE (capped) churns with child and cpu jobs.
_EVAL_OUTCOMES: dict[str, dict] = {}
_EVAL_OUTCOMES_CAP = 1000


def _persist_queue() -> int:
    """Journal the whole queue to .runner/jobs.jsonl (runner-workhorse-003).

    Called after every queue change. Takes a snapshot here and hands it to the journal
    writer thread, so the event loop never waits on the disk; returns the snapshot's
    generation. Never raises: a full or locked disk costs restart survival until the next
    successful write, except that an eval only starts once its "running" snapshot is on
    disk (_run_slot waits for it), so a crash can never re-run paid work."""
    with _PERSIST_LOCK:
        jobs = [*list(_DONE), *_running_jobs(), *list(_PENDING)]
        header = {
            "counter": _JOB_COUNTER,
            "requests": dict(_JOB_REQUESTS),
            "paused": ({"reason": _PAUSED_REASON, "job_id": _PAUSED_JOB_ID,
                        "paused_iso": _PAUSED_ISO, "kind": _PAUSED_KIND}
                       if _PAUSED_REASON is not None else None),
            "eval_outcomes": dict(_EVAL_OUTCOMES),
        }
        return job_store.WRITER.submit(header, [asdict(job) for job in jobs],
                                       job_store.journal_path())


def _recover_finished_eval(job: Job) -> None:
    """A restart can land after run_once wrote metrics.json but before the job's end was
    journaled. That run is complete: take its outcome from metrics.json (never re-run it)
    and queue its post-steps at startup."""
    try:
        run_dir = _live_run_dir(job)
        metrics = (json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
                   if run_dir is not None and (run_dir / "metrics.json").is_file() else None)
    except (OSError, ValueError):
        metrics = None
    if not isinstance(metrics, dict):
        return
    job.run_id = run_dir.name
    job.error = None
    _status_from_metrics(job, metrics)
    job.result = {**(job.result or {}), "recovered": "metrics.json found after a restart"}
    _RECOVERED_EVALS.append(job)


def _job_from_dict(data: dict) -> Job:
    known = {f.name for f in fields(Job)}
    return Job(**{k: v for k, v in data.items() if k in known})


def _restore_queue() -> None:
    """Reload the journal at startup and apply the restart rules (job_store.recover):
    pending stays pending, an interrupted eval becomes an error, an interrupted
    post/maintenance job is requeued. The pause and the idempotency map survive too."""
    global _JOB_COUNTER, _CURRENT, _CURRENT_CONTROL
    global _PAUSED_REASON, _PAUSED_JOB_ID, _PAUSED_ISO, _PAUSED_KIND
    loaded = job_store.load()
    if loaded is None:
        return
    header, raw_jobs = loaded
    pending_raw, done_raw = job_store.recover(raw_jobs)
    pending = [_job_from_dict(d) for d in pending_raw]
    done = [_job_from_dict(d) for d in done_raw]
    _PENDING[:] = pending
    _DONE[:] = done[-_DONE_CAP:]
    _CURRENT = None
    _CURRENT_CONTROL = None
    _CPU_RUNNING.clear()
    ids = [int(j.id[1:]) for j in (*pending, *done) if j.id[:1] == "j" and j.id[1:].isdigit()]
    counter = header.get("counter")
    _JOB_COUNTER = max([counter if isinstance(counter, int) else 0, *ids])
    requests = header.get("requests")
    _JOB_REQUESTS.clear()
    if isinstance(requests, dict):
        _JOB_REQUESTS.update({k: list(v) for k, v in requests.items()
                              if isinstance(k, str) and isinstance(v, list)})
    outcomes = header.get("eval_outcomes")
    _EVAL_OUTCOMES.clear()
    if isinstance(outcomes, dict):
        _EVAL_OUTCOMES.update({k: v for k, v in outcomes.items()
                               if isinstance(k, str) and isinstance(v, dict)})
    _RECOVERED_EVALS.clear()
    for job in done:
        # An interrupted eval-resume is not recovered: its run's metrics.json is the one from before it.
        if job.type == "eval" and job.error == job_store.EVAL_INTERRUPTED:
            _recover_finished_eval(job)
        if _is_eval(job):  # an eval the restart turned into an error is an outcome too
            _record_eval_outcome(job)
    paused = header.get("paused")
    if isinstance(paused, dict) and paused.get("reason"):
        _PAUSED_REASON = paused["reason"]
        _PAUSED_JOB_ID = paused.get("job_id")
        _PAUSED_ISO = paused.get("paused_iso")
        _PAUSED_KIND = paused.get("kind") or "error"
    requeued = sum(1 for j in pending if j.requeued_iso)
    print(f"[console] job queue restored: {len(pending)} pending ({requeued} requeued after "
          f"an interrupted run), {len(done)} finished")
    _persist_queue()


# --- OpenRouter model catalog cache (module-level) --------------------------
OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models"
_MODELS_CACHE: list[dict] | None = None  # slim, sorted-by-id catalog
_MODELS_FETCHED_AT: float | None = None  # time.monotonic() of last successful fetch
_MODELS_TTL_S = 3600.0  # refetch only if empty or older than ~1 hour


class ContestantIn(BaseModel):
    slug: str
    model: str
    harness: str | None = None  # accepted for back-compat, no longer written
    vision: bool = False
    reasoning: dict | None = None


class JobIn(BaseModel):
    type: str
    # {"runs": [ids]} or {"runs": "all"}
    subject: dict | None = None
    params: dict | None = None
    # post | maintenance; default from the registry. Maintenance yields to evals.
    job_class: str | None = Field(default=None, alias="class")
    # Job ids that must end ok before these jobs start (else they end "skipped").
    depends_on: list[str] | None = Field(default=None, max_length=50)
    idempotency_key: str | None = Field(default=None, max_length=128)
    origin: str | None = None

    model_config = ConfigDict(populate_by_name=True)


class RunIn(BaseModel):
    task: str
    contestant: str
    mode: str = "full"
    # Animate variant / chained task: pin the start scene to this finished run of the base task (by the same
    # contestant). Omitted = the contestant's newest finished run (harness task_chain.find_upstream_run).
    source_run: str | None = None
    # Validate and describe the launch (prompt, source run, outputs) without queueing anything.
    dry_run: bool = False


class BatchIn(BaseModel):
    tasks: list[str]
    contestants: list[str]
    mode: str = "full"
    skip_completed: bool = False


class PublicationIn(BaseModel):
    published: bool


class BatchDeleteIn(BaseModel):
    run_ids: list[str]


class ProviderKeyIn(BaseModel):
    api_key: str


class KeySlotIn(BaseModel):
    """A new named key for a route; allowance is USD per calendar month."""
    name: str = Field(min_length=1, max_length=60)
    api_key: str
    allowance_usd: float | None = None
    activate: bool = False


class KeySlotPatch(BaseModel):
    """Rename a slot, set or clear its allowance, or replace its key."""
    name: str | None = Field(default=None, min_length=1, max_length=60)
    allowance_usd: float | None = None
    clear_allowance: bool = False
    api_key: str | None = None


# Kept for importers of the pre-Anthropic name.
OpenRouterKeyIn = ProviderKeyIn


app = FastAPI(title="Blender-Bench Run Console")

RUNNER_TOKEN_HEADER = "X-Blender-Bench-Token"


def _recover_resume_attempts() -> list[str]:
    """A FINISH attempt is a transaction on its run dir (harness resume.ResumeAttempt). One that a restart,
    a crash or a kill caught open is undone here, before any job can run: transcript, scene and metrics go
    back to what they were and the run stays finishable. The queue journal never re-runs it."""
    try:
        restored = recover_interrupted_attempts(runs_root())
    except Exception as exc:  # noqa: BLE001 - startup must not fail on a damaged run dir
        print(f"[console] could not check for interrupted FINISH attempts: {exc}")
        return []
    for run_id in restored:
        lan_sync.invalidate_fingerprint(run_id)
        print(f"[console] undid the interrupted FINISH attempt on {run_id}; the run can be finished again")
    return restored


def _warm_run_listing() -> None:
    try:
        list_runs()
    except Exception as exc:  # noqa: BLE001 - a warm-up must never matter
        print(f"[console] run listing warm-up failed: {exc}")


@app.on_event("startup")
def _queue_startup() -> None:
    global _SHUTTING_DOWN
    _SHUTTING_DOWN = False
    # Keys saved in the runner panel must survive a console restart and beat
    # stale env vars inherited from the launching shell.
    for route, ok in key_slots.load_persisted_keys().items():
        print(f"[console] persisted {route} key {'loaded' if ok else 'could not be read; ignored'}")
    _recover_resume_attempts()
    _restore_queue()
    # Detect tools/GPU off the event loop so the first health poll is warm (design 2.4).
    threading.Thread(target=capabilities.warm, args=(job_types.JOB_TYPES,), daemon=True).start()
    # The first run listing walks every run dir for its sync fingerprint (seconds on a few hundred runs);
    # do it now, off the event loop, so the first Eval Lab load after a restart is as fast as the next.
    threading.Thread(target=_warm_run_listing, daemon=True, name="run-listing-warm").start()


@app.on_event("startup")
async def _queue_resume_startup() -> None:
    # Evals that had finished before the restart still get their post-steps.
    parents = {j.parent for j in (*_PENDING, *_DONE) if j.parent}
    for job in list(_RECOVERED_EVALS):
        if job.id not in parents:
            try:
                await _queue_post_children(job)
            except Exception as exc:  # noqa: BLE001
                print(f"[console] could not queue post-steps for {job.run_id}: {exc}")
    _RECOVERED_EVALS.clear()
    threading.Thread(target=job_exec.prune_logs, args=(runner_state_dir() / "jobs",),
                     daemon=True).start()
    _persist_queue()
    # Restored pending jobs drain without waiting for a new launch.
    if _PENDING:
        _ensure_worker()


@app.on_event("shutdown")
def _queue_shutdown() -> None:
    global _SHUTTING_DOWN
    _SHUTTING_DOWN = True
    job_store.WRITER.flush(5)  # running jobs stay "running" on disk -> recovered at start


KEPT_RENDERS_SWEEP_S = 3600.0  # the retention tiers' 72 h rule needs a sweep even when no splat job runs for days
_KEPT_SWEEP_STOP = threading.Event()


def _sweep_kept_renders() -> list[str]:
    """Apply the kept-render retention tiers (blenderbench.splat.sweep_kept) on this runner's work root. Never touches
    the runs of running jobs, nor of queued splat-upgrade jobs (they are about to reuse their renders)."""
    from blenderbench.splat import sweep_work_root
    busy = {_job_run_id(j) for j in _running_jobs()}
    busy |= {_job_run_id(j) for j in list(_PENDING) if j.type == "splat-upgrade"}
    config = load_config(harness_config_path())
    return sweep_work_root(config, protect_runs={r for r in busy if r})


def _kept_renders_sweep_loop(stop: threading.Event, interval_s: float) -> None:
    while True:
        try:
            gone = _sweep_kept_renders()
            if gone:
                print(f"[console] kept renders swept: {', '.join(gone)}")
        except Exception as exc:  # noqa: BLE001 - housekeeping never stops the console
            print(f"[console] kept-render sweep failed: {exc}")
        if stop.wait(interval_s):
            return


@app.on_event("startup")
def _kept_renders_sweep_startup() -> None:
    _KEPT_SWEEP_STOP.clear()
    threading.Thread(target=_kept_renders_sweep_loop, args=(_KEPT_SWEEP_STOP, KEPT_RENDERS_SWEEP_S),
                     daemon=True, name="kept-renders-sweep").start()


@app.on_event("shutdown")
def _kept_renders_sweep_shutdown() -> None:
    _KEPT_SWEEP_STOP.set()


@app.on_event("startup")
def _seed_tmp_sweep() -> None:
    try:
        run_seed.sweep_tmp(runs_root())  # leftovers of an interrupted upload
    except OSError:
        pass


@app.on_event("startup")
def _share_leftovers_sweep() -> None:
    try:
        splat_share_pack.sweep_leftovers(runs_root())  # orphan .part files and temp dirs of an interrupted pack
    except OSError:
        pass


@app.on_event("startup")
async def _lan_tls_startup() -> None:
    # The LAN TLS listener serves this same app (lifespan off) from this
    # process, so the hooks above run once. Only a token-protected runner
    # opens it: an open local console has nothing to protect with tickets.
    port = lan_sync.configured_tls_port()
    if port is not None and _runner_token():
        await lan_sync.start_tls_listener(app, port)


@app.on_event("shutdown")
async def _lan_tls_shutdown() -> None:
    await lan_sync.stop_tls_listener()


def _runner_token() -> str:
    """Read the optional LAN pairing token per request.

    Reading the environment dynamically keeps tests hermetic and lets a
    foreground runner be restarted with a new token without rebuilding it.
    """
    return os.environ.get("BENCH_RUNNER_TOKEN", "").strip()


@app.middleware("http")
async def require_runner_token(request: Request, call_next):
    """Protect APIs and mounted artifacts when the runner is LAN-enabled.

    On the LAN TLS listener (marked in the ASGI scope by its own wrapper,
    never by a header) a sync ticket may stand in for the runner token, but
    only for the read-only finished-run downloads lan_sync allows. That
    listener never serves anything without the token or a ticket.
    """
    expected = _runner_token()
    supplied = request.headers.get(RUNNER_TOKEN_HEADER, "")
    token_ok = bool(expected) and hmac.compare_digest(
        supplied.encode("utf-8", "surrogatepass"), expected.encode("utf-8", "surrogatepass"))
    if request.scope.get(lan_sync.LAN_TLS_SCOPE_KEY) is True:
        if token_ok:
            return await call_next(request)
        ticket = request.headers.get(lan_sync.TICKET_HEADER, "")
        if ticket:
            try:
                allowed = lan_sync.ticket_authorizes(
                    ticket, request.method, request.scope.get("path", ""), runs_root())
            except Exception:
                allowed = False
            if allowed:
                return await call_next(request)
        return JSONResponse(
            status_code=401,
            content={"error": "runner authentication required"},
            headers={"WWW-Authenticate": "BlenderBenchToken"},
        )
    if expected and not token_ok:
        return JSONResponse(
            status_code=401,
            content={"error": "runner authentication required"},
            headers={"WWW-Authenticate": "BlenderBenchToken"},
        )
    return await call_next(request)


# --- Dynamic static mount ---------------------------------------------------
# Resolve runs_root() per request so tests (and env changes) are honored.
class _DynamicRunsStatic(StaticFiles):
    def __init__(self) -> None:
        super().__init__(directory=str(_safe_runs_dir()), check_dir=False)

    async def get_response(self, path, scope):
        directory = str(runs_root())
        self.directory = directory
        self.all_directories = [directory]
        response = await super().get_response(path, scope)
        # ?download=1 (the DOWNLOAD VIDEO / ORBIT buttons): save as <task>__<model>__rN__<file>, same naming as the site
        # (200 and 206: a player that range-requests the file still saves it under the readable name)
        if response.status_code in (200, 206) and "download=1" in scope.get("query_string", b"").decode("latin-1").split("&"):
            run_id, _, file_part = path.replace("\\", "/").strip("/").partition("/renders/")
            if run_id and file_part and "/" not in file_part:
                response.headers["content-disposition"] = _attachment_disposition(f"{share_filename(run_id)[:-5]}__{file_part}")
        return response


def _attachment_disposition(name: str) -> str:
    """Content-Disposition for a download: an ASCII fallback plus the UTF-8 form (same shape as the site's helper)."""
    ascii_name = re.sub(r'[^\x20-\x7e]|["\\]', "_", name)
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{urllib.parse.quote(name, safe='')}"


def _safe_runs_dir():
    try:
        return runs_root()
    except Exception:
        return os.getcwd()


app.mount("/runs", _DynamicRunsStatic(), name="runs")

# --- Frontend (single-page Run Console UI) ---------------------------------
_STATIC_DIR = Path(__file__).resolve().parent / "static"
app.mount("/static", StaticFiles(directory=str(_STATIC_DIR)), name="static")


@app.get("/")
def index():
    return FileResponse(str(_STATIC_DIR / "index.html"))


# The MCP check re-hashes the official add-on and server trees (~1 s, several seconds on a busy runner), and
# health is polled by the runner agent (10 s timeout), run sync and the Eval Lab. A verdict is reused for a
# while; a not-ready one is re-checked sooner, since it may just have been installed.
_MCP_HEALTH_TTL_OK_S = 120.0
_MCP_HEALTH_TTL_BAD_S = 10.0
_MCP_HEALTH_CACHE: dict = {}
_MCP_HEALTH_LOCK = threading.Lock()


def _mcp_health(root: Path, mcp_command: list[str]) -> dict:
    inspect = runner_mcp.inspect_official_mcp
    key = (str(root), tuple(mcp_command), os.environ.get("BENCH_MCP_ADDON_DIR"),
           os.environ.get("BENCH_MCP_BRIDGE_VERSION"), id(inspect))
    now = time.monotonic()
    with _MCP_HEALTH_LOCK:
        hit = _MCP_HEALTH_CACHE.get("entry")
        if hit is not None and hit[0] == key and now < hit[1]:
            return hit[2]
    value = inspect(root, mcp_command)
    ttl = _MCP_HEALTH_TTL_OK_S if value.get("ready") else _MCP_HEALTH_TTL_BAD_S
    with _MCP_HEALTH_LOCK:
        _MCP_HEALTH_CACHE["entry"] = (key, now + ttl, value)
    return value


@app.get("/api/health")
def runner_health():
    """Cheap readiness probe for a remote controller.

    This validates configuration only; it never opens Blender or spends model
    tokens. A reachable but incomplete runner is reported as degraded so the
    UI can distinguish setup problems from network failures.
    """
    configured = False
    blender_path: str | None = None
    blender_exists = False
    config_error: str | None = None
    mcp_command: list[str] = []
    try:
        config = load_config(harness_config_path())
        configured = True
        blender_path = str(config.blender_exe)
        blender_exists = config.blender_exe.is_file()
        mcp_command = config.mcp_command
    except Exception as exc:
        config_error = f"{type(exc).__name__}: {exc}"

    # Per route, with the harness's own credential rule (routing.
    # route_configured: e.g. BLENDERBENCH_OPENAI_API_KEY, else OPENAI_API_KEY;
    # for Google a Gemini API key or a Vertex AI project).
    key_fields: dict[str, bool] = {}
    for route in ROUTE_KEY_ENVS:
        key_fields[f"{route}_key_configured"] = route_configured(route)
        key_fields[f"{route}_key_persisted"] = _key_persisted(route)
    mcp_health = _mcp_health(repo_root(), mcp_command)
    mcp_ready = mcp_health["ready"]
    # Each route needs only its own key, so one configured provider key makes
    # the runner usable; launches for a route without its key are rejected
    # per contestant (see _missing_key_error).
    provider_key_ready = any(key_fields[f"{route}_key_configured"]
                             for route in ROUTE_KEY_ENVS)
    ready = configured and blender_exists and provider_key_ready and mcp_ready
    return {
        "service": "blender-bench-runner",
        "version": 1,
        "status": "ok" if ready else "degraded",
        "hostname": socket.gethostname(),
        "auth_required": bool(_runner_token()),
        # <route>_key_configured / <route>_key_persisted for every route.
        **key_fields,
        # Named keys per route and which one runs use (names/allowances only).
        "key_slots": key_slots.all_key_slots(),
        "blender": {
            "configured": configured,
            "exists": blender_exists,
            "path": blender_path,
            "error": config_error,
        },
        "mcp": mcp_health,
        "queue": {
            "running": len(_running_jobs()),
            "pending": len(_PENDING),
            "paused": _PAUSED_REASON is not None,
        },
        # Why run sync may fall back to the hub: {tls_port, firewall, profile}.
        "lan": lan_sync.lan_health(),
        "capabilities": capabilities.build(job_types.JOB_TYPES),
        # Which code this process loaded vs the checkout now (computed once at start, re-read on a 45 s cache).
        "code": code_state.watch().report(),
    }


@app.post("/api/sync/ticket")
async def issue_sync_ticket(request: Request):
    """A 15-minute read-only ticket for downloading finished runs over the
    LAN TLS listener, plus where to reach it and the cert to pin.

    With body {"scope": "seed", "run_id": "<id>"}: a 10-minute WRITE ticket for seeding that one
    run's files (PUT /api/runs/<id>/files/*, GET seed-state) and nothing else. The runner's own
    token never leaves the runner: callers reach this through the hub with their hub credentials.

    Normal token auth (it travels through the hub); the ticket itself is
    only honored on the TLS listener (see require_runner_token).
    """
    try:
        body = await request.json()
    except Exception:
        body = None
    if isinstance(body, dict) and body.get("scope") == "seed":
        run_id = body.get("run_id")
        if not isinstance(run_id, str) or not lan_sync.is_run_id_shape(run_id):
            return JSONResponse(status_code=400, content={"error": "seed ticket needs a valid run_id"})
        if lan_sync.listener() is None:
            return JSONResponse(status_code=409, content={"error": "this runner has no LAN TLS listener to seed over"})
        return lan_sync.ticket_payload("seed", run_id)
    return lan_sync.ticket_payload()


def _reset_openrouter_catalog_cache() -> None:
    global _MODELS_CACHE, _MODELS_FETCHED_AT
    _MODELS_CACHE = None
    _MODELS_FETCHED_AT = None


def _save_provider_key(label: str, save, api_key: str, *, reset_catalog: bool):
    """Shared POST semantics for every provider key; never echoes the value."""
    with _CREDENTIAL_LOCK:
        if _CURRENT is not None and _is_eval(_CURRENT):
            return JSONResponse(
                status_code=409,
                content={"error": f"Cannot change the {label} key while an eval is running."},
            )
        try:
            save(api_key)
        except runner_secrets.SecretValidationError:
            return JSONResponse(
                status_code=422,
                content={"error": f"Enter a valid single-line {label} API key."},
            )
        except runner_secrets.SecretStorageError:
            return JSONResponse(
                status_code=500,
                content={"error": f"Could not protect the {label} key."},
            )
        if reset_catalog:
            _reset_openrouter_catalog_cache()
        return {"configured": True, "persisted": True}


def _clear_provider_key(label: str, clear, *, reset_catalog: bool):
    """Shared DELETE semantics for every provider key."""
    with _CREDENTIAL_LOCK:
        if _CURRENT is not None and _is_eval(_CURRENT):
            return JSONResponse(
                status_code=409,
                content={"error": f"Cannot clear the {label} key while an eval is running."},
            )
        try:
            clear()
        except runner_secrets.SecretStorageError:
            return JSONResponse(
                status_code=500,
                content={"error": f"Could not remove the protected {label} key."},
            )
        if reset_catalog:
            _reset_openrouter_catalog_cache()
        return {"configured": False, "persisted": False}


def _key_persisted(route: str) -> bool:
    """A panel-saved key exists for ``route`` on this runner (False for a
    route the runner's secret store does not know)."""
    if route not in runner_secrets.CREDENTIALS:
        return False
    return key_slots.provider_key_persisted(route)


def _unknown_key_route(route: str) -> JSONResponse | None:
    if route in ROUTE_KEY_ENVS and route in runner_secrets.CREDENTIALS:
        return None
    return JSONResponse(status_code=404,
                        content={"error": f"Unknown provider route: {route}"})


@app.post("/api/settings/{route}")
def save_route_key(route: str, body: ProviderKeyIn):
    """Protect a submitted provider key on the runner; never return its value.

    One endpoint per route (openrouter, anthropic, openai, google): each
    stores its own key, so saving one never touches another. The Google key
    is a Gemini API key; Vertex AI is configured on the runner machine (env +
    gcloud), never through this panel.
    """
    unknown = _unknown_key_route(route)
    if unknown is not None:
        return unknown
    return _save_provider_key(
        ROUTE_LABELS[route],
        lambda value: key_slots.save_provider_key(route, value), body.api_key,
        reset_catalog=route == ROUTE_OPENROUTER)


@app.delete("/api/settings/{route}")
def delete_route_key(route: str):
    """Remove the route's persisted key when no eval is active."""
    unknown = _unknown_key_route(route)
    if unknown is not None:
        return unknown
    return _clear_provider_key(
        ROUTE_LABELS[route], lambda: key_slots.clear_provider_key(route),
        reset_catalog=route == ROUTE_OPENROUTER)


# --- Named key slots ----------------------------------------------------------
# Several keys per route, one active. Choosing a slot is like choosing the
# active runner: every following run uses it. A running eval already holds its
# provider (key captured at build), so switching never changes it mid-run;
# only replacing or deleting the ACTIVE slot's key waits for the eval.

def _slot_error(route: str, exc: Exception) -> JSONResponse:
    label = ROUTE_LABELS[route]
    if isinstance(exc, key_slots.SlotNotFoundError):
        return JSONResponse(status_code=404, content={"error": f"No such {label} key slot."})
    if isinstance(exc, runner_secrets.SecretValidationError):
        return JSONResponse(status_code=422, content={"error": str(exc) if "Allowance" in str(exc)
                                                      else f"Enter a valid single-line {label} API key."})
    return JSONResponse(status_code=500, content={"error": f"Could not update the protected {label} key."})


def _slot_busy(route: str, slot_id: str | None) -> JSONResponse | None:
    if _CURRENT is not None and _is_eval(_CURRENT) and slot_id is not None \
            and key_slots.list_key_slots(route)["active"] == slot_id:
        return JSONResponse(status_code=409, content={
            "error": f"Cannot change the active {ROUTE_LABELS[route]} key while an eval is running."})
    return None


@app.get("/api/settings/keys")
def list_all_key_slots():
    """Every route's key slots: names, allowances, which is active. Never a key."""
    return {"routes": key_slots.all_key_slots()}


@app.post("/api/settings/{route}/keys")
def add_key_slot(route: str, body: KeySlotIn):
    unknown = _unknown_key_route(route)
    if unknown is not None:
        return unknown
    with _CREDENTIAL_LOCK:
        if body.activate:
            busy = _slot_busy(route, key_slots.list_key_slots(route)["active"])
            if busy is not None:
                return busy
        try:
            key_slots.save_slot_key(route, body.api_key, name=body.name,
                                    allowance_usd=body.allowance_usd, activate=body.activate)
        except (key_slots.SlotNotFoundError, runner_secrets.SecretValidationError,
                runner_secrets.SecretStorageError) as exc:
            return _slot_error(route, exc)
        _spend_changed()
        if route == ROUTE_OPENROUTER:
            _reset_openrouter_catalog_cache()
        return key_slots.list_key_slots(route)


@app.put("/api/settings/{route}/keys/{slot_id}")
def patch_key_slot(route: str, slot_id: str, body: KeySlotPatch):
    unknown = _unknown_key_route(route)
    if unknown is not None:
        return unknown
    with _CREDENTIAL_LOCK:
        try:
            if body.api_key is not None:
                busy = _slot_busy(route, slot_id)
                if busy is not None:
                    return busy
                key_slots.save_slot_key(route, body.api_key, slot_id=slot_id, name=body.name,
                                        allowance_usd=body.allowance_usd)
                if body.clear_allowance:
                    key_slots.update_key_slot(route, slot_id, clear_allowance=True)
            else:
                key_slots.update_key_slot(route, slot_id, name=body.name,
                                          allowance_usd=body.allowance_usd,
                                          clear_allowance=body.clear_allowance)
        except (key_slots.SlotNotFoundError, runner_secrets.SecretValidationError,
                runner_secrets.SecretStorageError) as exc:
            return _slot_error(route, exc)
        _spend_changed()
        return key_slots.list_key_slots(route)


@app.post("/api/settings/{route}/keys/{slot_id}/activate")
def activate_key_slot(route: str, slot_id: str):
    unknown = _unknown_key_route(route)
    if unknown is not None:
        return unknown
    with _CREDENTIAL_LOCK:
        try:
            key_slots.activate_key_slot(route, slot_id)
        except (key_slots.SlotNotFoundError, runner_secrets.SecretValidationError,
                runner_secrets.SecretStorageError) as exc:
            return _slot_error(route, exc)
        _spend_changed()
        if route == ROUTE_OPENROUTER:
            _reset_openrouter_catalog_cache()
        return key_slots.list_key_slots(route)


@app.delete("/api/settings/{route}/keys/{slot_id}")
def delete_key_slot(route: str, slot_id: str):
    unknown = _unknown_key_route(route)
    if unknown is not None:
        return unknown
    with _CREDENTIAL_LOCK:
        busy = _slot_busy(route, slot_id)
        if busy is not None:
            return busy
        try:
            key_slots.clear_key_slot(route, slot_id)
        except (key_slots.SlotNotFoundError, runner_secrets.SecretStorageError) as exc:
            return _slot_error(route, exc)
        _spend_changed()
        return key_slots.list_key_slots(route)


# --- Helpers ----------------------------------------------------------------
def _find_task(task_id: str):
    if VARIANT_SEP in task_id:  # "<task>~animate": generated from its base task + the shared template
        try:
            return resolve_task(tasks_dir(), task_id)
        except Exception:
            return None
    for path in sorted(tasks_dir().glob("*.md")):
        try:
            task = load_task(path)
        except Exception:
            continue
        if task.id == task_id:
            return task
    return None


def _resolve_task_response(task_id: str):
    """(task, None) for a known id; (None, 404/400 response naming why) for an unknown or malformed one. A variant id that
    cannot be built (a variant of a variant, an opted-out or already animated base, a missing template) says so instead of
    reading as "unknown task"."""
    if VARIANT_SEP in task_id:
        try:
            return resolve_task(tasks_dir(), task_id), None
        except FileNotFoundError:
            return None, JSONResponse(status_code=404, content={"error": f"unknown task: {task_id} (its base task does not exist)"})
        except ValueError as exc:
            return None, JSONResponse(status_code=400, content={"error": f"task {task_id} cannot be launched: {exc}"})
        except Exception as exc:  # a broken base file or template: say what, do not call it unknown
            return None, JSONResponse(status_code=500, content={"error": f"task {task_id} could not be built: {exc}"})
    task = _find_task(task_id)
    if task is None:
        return None, JSONResponse(status_code=404, content={"error": f"unknown task: {task_id}"})
    return task, None


def _drift_warning(task) -> dict | None:
    """variant_drift for a variant task (wording changed without a new prompt version), else None."""
    try:
        return variant_drift(task, runs_root())
    except Exception:
        return None


_JOB_TASKS: dict[tuple[str, str, str], object] = {}


def _job_task(job: Job):
    """The task of a running job, loaded once per job: a queue poll used to re-parse every task file."""
    key = (str(tasks_dir()), job.id, job.task)
    if key not in _JOB_TASKS:
        if len(_JOB_TASKS) > 32:
            _JOB_TASKS.clear()
        task = _find_task(job.task)
        if task is None:
            return None   # not cached: a task file being added may appear on the next poll
        _JOB_TASKS[key] = task
    return _JOB_TASKS[key]


def _iter_run_dirs() -> list[Path]:
    root = runs_root()
    if not root.exists():
        return []
    # Skip the reserved _archive/ dir: its children are archived runs (retired
    # to the web archive), and the operator console never surfaces them. It has
    # no metrics.json of its own, so this is belt-and-suspenders.
    return [
        entry
        for entry in root.iterdir()
        if entry.is_dir()
        and entry.name != ARCHIVE_DIRNAME
        and (entry / "metrics.json").exists()
    ]


def _read_metrics(run_dir: Path) -> dict:
    return json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))


def _metrics_status(run_dir: Path) -> str | None:
    try:
        metrics = _read_metrics(run_dir)
    except (OSError, ValueError):
        return None
    return metrics.get("status") if isinstance(metrics, dict) else None


def _run_prompt_version(metrics: dict) -> str:
    """Legacy metrics predate prompt_version and therefore represent v1."""
    value = metrics.get("prompt_version")
    return value if isinstance(value, str) and value else "v1"


def _run_mode(metrics: dict) -> str:
    """Return explicit mode, deriving it for pre-migration run metrics."""
    mode = metrics.get("mode")
    if mode in ("full", "oneshot", "3d"):
        return mode
    return "oneshot" if metrics.get("harness") == "oneshot" else "full"


def _current_prompt_versions() -> dict[str, tuple[str, tuple[str, ...] | None]]:
    """task id -> (current prompt version, judged breaking versions or None when unjudged)."""
    versions: dict[str, tuple[str, tuple[str, ...] | None]] = {}
    for task in _iter_tasks(include_variants=True):
        versions[task.id] = (task.prompt_version, task.prompt_breaking)
    return versions


def _iter_tasks(include_variants: bool = False):
    """Every parseable task in tasks/, each followed by its generated variant when asked (task_variants)."""
    root = tasks_dir()
    template = views = None
    include_variants = include_variants and template_path(root).is_file()  # no template, no variants
    for path in sorted(root.glob("*.md")):
        try:
            task = load_task(path)
        except Exception:
            continue
        yield task
        if include_variants and has_variant(task):
            try:
                if template is None:
                    template, views = load_template(root), load_default_views_table(root)
                yield make_variant(task, template, default_views=views)
            except Exception:
                continue


def _safe_run_dir(run_id: str) -> Path | None:
    if not run_id or run_id in {".", ".."} or Path(run_id).name != run_id:
        return None
    root = runs_root().resolve()
    candidate = (root / run_id).resolve()
    if candidate.parent != root:
        return None
    return candidate


def _read_published_runs() -> set[str]:
    path = published_runs_path()
    if not path.exists():
        return set()
    raw = json.loads(path.read_text(encoding="utf-8"))
    if (
        not isinstance(raw, dict)
        or raw.get("version") != 1
        or not isinstance(raw.get("run_ids"), list)
        or not all(isinstance(item, str) for item in raw["run_ids"])
    ):
        raise ValueError("invalid published-runs.json")
    return set(raw["run_ids"])


def _write_published_runs(run_ids: set[str]) -> None:
    path = published_runs_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    payload = {"version": 1, "run_ids": sorted(run_ids)}
    temp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.replace(temp, path)


def _synced_from(run_dir: Path, include_seeded: bool = False) -> str | None:
    """Registry id of the runner this run was made on, when the dev PC's run sync
    brought it down (runs/.sync/<id>.json, written by the web sync engine). A
    seeded run was made here and uploaded, so it has no other origin (unless `include_seeded`: then a seeded run
    reports the runner it was seeded onto, which is what owns its passive splatting)."""
    try:
        record = json.loads((run_dir.parent / ".sync" / f"{run_dir.name}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(record, dict) or (record.get("seeded") and not include_seeded):
        return None
    runner = record.get("runner_id")
    return runner if isinstance(runner, str) and runner else None


def _resume_records(metrics: dict) -> list[dict]:
    return [r for r in (metrics.get("resumed") or []) if isinstance(r, dict)]


def _last_resume_outcome(metrics: dict) -> dict | None:
    records = _resume_records(metrics)
    if not records:
        return None
    last = records[-1]
    return {"outcome": last.get("outcome"), "rolled_back": bool(last.get("rolled_back")), "at": last.get("at")}


_TASK_LISTING_CACHE: dict[str, tuple[tuple, object]] = {}
_TASK_LISTING_TTL_S = 30.0


def _file_sig(path: Path) -> tuple[int, int] | None:
    try:
        st = path.stat()
    except OSError:
        return None
    return (st.st_mtime_ns, st.st_size)


def _listing_task(task_id: str):
    """(task, signature) for the run listing: _task_by_id without re-parsing every run's task file on every
    poll (412 runs used to re-parse ~600 YAML files, about 1 s of each listing). The signature changes when
    the task file, its blocks dir or (for a task found by scanning) the tasks dir changes; entries also
    expire after a short while, so an in-place edit that leaves those untouched is still picked up."""
    base = tasks_dir()
    parsed = parse_variant_id(task_id)
    # A variant is built from its base task file plus the shared template: either changing refreshes it.
    path = base / f"{parsed[0] if parsed else task_id}.md"
    sig = (str(base), _file_sig(path), _file_sig(base / "_blocks"), _file_sig(base),
           _file_sig(template_path(base)) if parsed else None)
    hit = _TASK_LISTING_CACHE.get(task_id)
    now = time.monotonic()
    if hit is not None and hit[0] == sig and now - hit[2] < _TASK_LISTING_TTL_S:
        return hit[1], sig
    task = _task_by_id(task_id)
    if len(_TASK_LISTING_CACHE) > 2000:
        _TASK_LISTING_CACHE.clear()
    _TASK_LISTING_CACHE[task_id] = (sig, task, now)
    return task, sig


_RUN_STOP_CACHE: dict[str, tuple[tuple, dict]] = {}


def _run_stop(run_dir: Path, metrics: dict) -> dict:
    """_compute_run_stop, remembered per run until something it reads changes: metrics.json, the transcript
    (its last line is what matters, but its size and mtime change with every write), scene.blend, a FINISH
    attempt's marker, the sync record, or the task. A listing of hundreds of runs re-reads nothing that
    did not change."""
    task, task_sig = _listing_task(str(metrics.get("task")))
    sig = (_file_sig(run_dir / "metrics.json"), _file_sig(run_dir / "transcript.jsonl"),
           _file_sig(run_dir / "scene.blend"), has_open_attempt(run_dir), _synced_from(run_dir), task_sig)
    hit = _RUN_STOP_CACHE.get(run_dir.name)
    if hit is not None and hit[0] == sig:
        return dict(hit[1])
    stop = _compute_run_stop(run_dir, metrics, task)
    if len(_RUN_STOP_CACHE) > 5000:
        _RUN_STOP_CACHE.clear()
    _RUN_STOP_CACHE[run_dir.name] = (sig, stop)
    return dict(stop)


def _compute_run_stop(run_dir: Path, metrics: dict, task) -> dict:
    """Why the run stopped, its working time against its limit, and whether it can be finished.

    stop_reason is metrics' own when recorded, else derived from the transcript's final status
    (blenderbench.resume.stop_info). resumable = a budget-exhausted run with working time and tool calls
    left (blenderbench.resume); resume_blocker says why a limit-stopped run cannot be finished.
    Cheap: metrics plus the transcript's last line, so a listing of hundreds of runs stays fast."""
    info = stop_info(run_dir, metrics, task)
    limit_stop = info["stop_reason"] in ("time", "tool_calls")
    resumable, blocker = False, None
    if has_open_attempt(run_dir):  # mid-FINISH (or caught by a restart): its transcript is mid-session
        return {**info, "resumable": False, "resume_blocker": resume_refusal(run_dir, task)[0]}
    if (limit_stop and metrics.get("status") == "ok" and not metrics.get("done_declared")
            and last_transcript_status(run_dir) == "budget_exhausted"):
        if _synced_from(run_dir):
            # a synced copy resumes on the runner that made it (POST answers 409); that runner's own
            # listing says whether it can
            blocker = None
        elif task is None:
            blocker = f"unknown task: {metrics.get('task')}"
        else:
            blocker = resume_refusal(run_dir, task)[0]
            resumable = blocker is None
    elif limit_stop:
        blocker = "its transcript does not end at the budget limit, so there is nothing to continue"
    return {**info, "resumable": resumable, "resume_blocker": blocker}


def _run_summary(run_dir: Path, published_ids: set[str] | None = None,
                 pending_jobs: dict[str, int] | None = None) -> dict:
    metrics = _read_metrics(run_dir)
    stop = _run_stop(run_dir, metrics)
    return {
        "run_id": run_dir.name,
        "task": metrics.get("task"),
        "model": metrics.get("model"),
        # Normalize on read so runs recorded under legacy slugs (`sonnet-5/raw`)
        # group with runs recorded under the canonical identity (`sonnet-5`).
        "slug": normalize_slug(metrics["slug"]) if metrics.get("slug") else None,
        "mode": _run_mode(metrics),
        "rep": _run_rep(metrics, run_dir.name),
        "status": metrics.get("status"),
        "done_declared": metrics.get("done_declared"),
        "tool_calls": metrics.get("tool_calls"),
        "cost_usd": metrics.get("cost_usd"),
        "provider_route": metrics.get("provider_route"),
        "provider_backend": metrics.get("provider_backend"),
        # {id, name} of the runner key slot that billed it; null = the route's default key.
        "provider_key": metrics.get("provider_key"),
        # Runner the run was made on when run sync copied it here; null = made on this machine.
        "synced_from": _synced_from(run_dir),
        # Dates the run's spend for the Eval Lab's month-to-date budget panel.
        "started_at": metrics.get("started_at"),
        "cached_tokens": metrics.get("cached_tokens"),
        # Token totals feed the web spend estimator's pricing-based fallback tier.
        "tokens_in": metrics.get("tokens_in"),
        "tokens_out": metrics.get("tokens_out"),
        "prompt_version": _run_prompt_version(metrics),
        "has_hero": (run_dir / "renders" / "hero.png").exists(),
        "published": run_dir.name in (published_ids or set()),
        # Changes when the run's files change (e.g. a re-render), so run sync
        # knows to fetch it again.
        "fingerprint": lan_sync.run_fingerprint(run_dir),
        # Jobs still queued/running on this run (eval post-steps, backfills). Run sync waits
        # for 0 so a new run syncs once, complete (design §2.3 pending_jobs gate).
        "pending_jobs": (pending_jobs or {}).get(run_dir.name, 0),
        # It stopped at its time/tool budget and can be continued (POST /api/runs/<id>/resume) on the
        # runner that holds it; resume_count = how often that already happened.
        "resumable": stop["resumable"],
        "resume_count": sum(1 for r in _resume_records(metrics) if not r.get("rolled_back")),
        # How the latest FINISH attempt ended (completed attempts only count in resume_count); null if none.
        "last_resume_outcome": _last_resume_outcome(metrics),
        # Why the model loop ended (done | time | tool_calls | no_tool_calls | error; null for one-shot),
        # the working time it used against the limit, and when the run finished (total duration_s
        # also covers setup and capture). resume_blocker: why a limit-stopped run cannot be continued.
        "stop_reason": stop["stop_reason"],
        "model_time_s": stop["model_time_s"],
        "time_limit_s": stop["time_limit_s"],
        "tool_call_limit": stop["tool_call_limit"],
        "duration_s": metrics.get("duration_s"),
        "finished_at": metrics.get("finished_at"),
        "resume_blocker": stop["resume_blocker"],
        **_variant_summary(metrics),
    }


def _variant_summary(metrics: dict) -> dict:
    """variant ("animate" | null), base_task and source_run_id of a run of an animate variant (metrics `variant` block;
    the task id covers a run that failed before the block was written)."""
    block = metrics.get("variant") if isinstance(metrics.get("variant"), dict) else {}
    parsed = parse_variant_id(str(metrics.get("task") or ""))
    return {
        "variant": block.get("kind") or (parsed[1] if parsed else None),
        "base_task": block.get("base_task") or (parsed[0] if parsed else None),
        "source_run_id": block.get("source_run_id"),
    }


def _run_matrix_cells() -> list[dict]:
    groups: dict[tuple[str, str, str], dict] = {}
    latest_keys: dict[tuple[str, str, str], tuple[int, str]] = {}
    current_versions = _current_prompt_versions()
    for run_dir in _iter_run_dirs():
        try:
            metrics = _read_metrics(run_dir)
            task = metrics.get("task")
            raw_slug = metrics.get("slug")
            if not isinstance(task, str) or not isinstance(raw_slug, str):
                continue
            contestant = normalize_slug(raw_slug)
            mode = _run_mode(metrics)
            key = (task, contestant, mode)
            current_version, breaking = current_versions.get(task, (None, None))
            cell = groups.setdefault(
                key,
                {
                    "task": task,
                    "contestant": contestant,
                    "mode": mode,
                    "total": 0,
                    "successful": 0,
                    "failed": 0,
                    "current_prompt_version": current_version,
                    "current_total": 0,
                    "current_successful": 0,
                    "current_failed": 0,
                    "latest_run_id": None,
                    "latest_status": None,
                    "latest_prompt_version": None,
                },
            )
            status = metrics.get("status")
            run_version = _run_prompt_version(metrics)
            cell["total"] += 1
            if status == "ok":
                cell["successful"] += 1
            else:
                cell["failed"] += 1
            # Same version, or (task explicitly judged) an older one in the same compatibility epoch.
            if current_version is not None and prompts_compatible(breaking, run_version, current_version):
                cell["current_total"] += 1
                if status == "ok":
                    cell["current_successful"] += 1
                else:
                    cell["current_failed"] += 1
            latest_key = (run_dir.stat().st_mtime_ns, run_dir.name)
            if latest_key > latest_keys.get(key, (-1, "")):
                latest_keys[key] = latest_key
                cell["latest_run_id"] = run_dir.name
                cell["latest_status"] = status
                cell["latest_prompt_version"] = run_version
        except Exception:
            continue
    return [groups[key] for key in sorted(groups)]


def _successful_pairs() -> set[tuple[str, str, str]]:
    return {
        (cell["task"], cell["contestant"], cell["mode"])
        for cell in _run_matrix_cells()
        if cell["current_successful"] > 0
    }


def _live_rep_from_id(run_id: str) -> int:
    import re as _re

    match = _re.search(r"__r(\d+)__", run_id)
    return int(match.group(1)) if match else 1


def _run_rep(metrics: dict, run_id: str) -> int:
    """Return explicit rep, deriving it from legacy run ids when absent."""
    rep = metrics.get("rep")
    return rep if isinstance(rep, int) and not isinstance(rep, bool) else _live_rep_from_id(run_id)


def _next_rep(task: str, contestant: str, mode: str) -> int:
    """Return the next unrecorded and unreserved rep for a run triple."""
    contestant = normalize_slug(contestant)
    best = 0
    for run_dir in _iter_run_dirs():
        try:
            metrics = _read_metrics(run_dir)
        except Exception:
            continue
        slug = metrics.get("slug")
        if (
            metrics.get("task") != task
            or not isinstance(slug, str)
            or normalize_slug(slug) != contestant
            or _run_mode(metrics) != mode
        ):
            continue
        rep = metrics.get("rep")
        if not isinstance(rep, int):
            rep = _live_rep_from_id(run_dir.name)
        best = max(best, rep)

    active_jobs = [*_PENDING]
    if _CURRENT is not None:
        active_jobs.append(_CURRENT)
    for job in active_jobs:
        if (
            job.task == task
            and job.contestant == contestant
            and job.mode == mode
            and isinstance(job.rep, int)
        ):
            best = max(best, job.rep)
    return best + 1


def _active_pairs() -> set[tuple[str, str, str]]:
    jobs = [*_PENDING]
    if _CURRENT is not None:
        jobs.append(_CURRENT)
    return {(job.task, job.contestant, job.mode) for job in jobs if job.type == "eval"}


def _next_job_id() -> str:
    global _JOB_COUNTER
    _JOB_COUNTER += 1
    return f"j{_JOB_COUNTER}"


def _enqueue(task: str, contestant: str, mode: str = "full",
             after_job: str | None = None, source_run_id: str | None = None) -> Job:
    """Append a new pending job to the queue and return it."""
    job = Job(
        id=_next_job_id(),
        subject={"task": task, "contestant": contestant, "mode": mode},
        task=task,
        contestant=contestant,
        mode=mode,
        rep=_next_rep(task, contestant, mode),
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        after_job=after_job,
        source_run_id=source_run_id,
    )
    _PENDING.append(job)
    return job


# Job types whose live progress is the run's splat work/progress.json (the upgrade writes the same file).
SPLAT_PROGRESS_TYPES = frozenset({"splat", "splat-upgrade"})
FTGS_JOB_TYPES = frozenset({"splat-4d-probe", "splat-4d"})   # jobs that run the opt-in ftgs trainer (install stage first)


def _job_progress(job: Job) -> dict | None:
    """Live progress of a running job: an eval's transcript summary, a splat job's progress.json."""
    if job.status != "running":
        return None
    if _is_eval(job):
        return _live_job_progress(job)
    if job.type in SPLAT_PROGRESS_TYPES:
        run_id = _job_run_id(job)
        return job_progress.splat_progress(_safe_run_dir(run_id) if run_id else None)
    if job.type == "splat-bench":
        run_id = _job_run_id(job)
        return job_progress.splat_bench_progress(_safe_run_dir(run_id) if run_id else None, job.params)
    if job.type in FTGS_JOB_TYPES:
        run_id = _job_run_id(job)
        return job_progress.splat_4d_probe_progress(_safe_run_dir(run_id) if run_id else None, job.params, job.type)
    return None


def _job_dict(job: Job) -> dict:
    progress = _job_progress(job)
    data = asdict(job)
    data["progress"] = progress
    data["lane"] = _lane(job)
    data["class"] = job.job_class
    variant = parse_variant_id(job.task) if job.task else None
    data["variant"] = variant[1] if variant else None  # "animate" for "<task>~animate"; the queue labels it "animated"
    data["base_task"] = variant[0] if variant else None
    if job.status == "pending":
        state, blocker = _dep_state(job)
        data["blocked_on"] = blocker if state == "waiting" else None
        data["blocked_reason"] = _blocked_reason(job, blocker if state == "waiting" else None)
    control = _control_of(job) if job.status == "running" else None
    if control is not None:
        data["cancellable"] = bool(control.cancellable)
    return data


def _blocked_reason(job: Job, blocker: str | None) -> str | None:
    """Why a pending job is not running now, for the queue UI (None: it is next in line)."""
    if _is_eval(job) and _PAUSED_REASON is not None:
        return "evals are paused"
    held = _spend_hold(job, _spend_ui_ctx())
    if held is not None:
        return (held["reason"] + "; it starts by itself when the month rolls over or the allowance is raised or cleared")
    if blocker is not None:
        dep = _find_job(blocker)
        if dep is not None and _is_eval(dep) and dep.status == "pending" \
                and _PAUSED_REASON is not None:
            return f"waits for {blocker}, an eval, and evals are paused"
        return f"waits for {blocker}"
    run_id = _job_run_id(job)
    if run_id and any(_job_run_id(j) == run_id for j in _running_jobs()):
        return "another job on this run is running"
    if _is_eval(job) and _install_in_progress():
        return "waits for the 4D trainer install on this runner (not interrupted; about 15-45 min)"
    if job.job_class == "maintenance" and _lane(job) == "blender" and _eval_waiting(ctx=_spend_ui_ctx()):
        return "maintenance yields to queued evals"
    quiet = quiet_hours.blocks(job.type)
    if quiet is not None:
        return f"quiet hours until {quiet:%H:%M} (runner local time)"
    return None


def _live_run_dir(job: Job) -> Path | None:
    """Find the in-progress run directory created by run_once for this job."""
    root = runs_root()
    if job.run_id:
        candidate = _safe_run_dir(job.run_id)
        return candidate if candidate and candidate.is_dir() else None
    prefix = f"{job.task}__{job.contestant.replace('/', '-')}__"
    try:
        candidates = [path for path in root.glob(f"{prefix}*") if path.is_dir()]
        if isinstance(job.rep, int):
            rep_marker = f"__r{job.rep}__"
            candidates = [path for path in candidates if rep_marker in path.name]
        if job.started_iso:
            started_ts = datetime.fromisoformat(job.started_iso).timestamp()
            candidates = [path for path in candidates if path.stat().st_mtime >= started_ts - 2]
        candidate = max(candidates, key=lambda path: path.stat().st_mtime_ns, default=None)
    except (OSError, ValueError):
        return None
    if candidate is not None:
        job.run_id = candidate.name
    return candidate


def _capture_started(run_dir: Path) -> bool:
    """True once a run has left the model-conversation phase and capture is
    underway.

    The bare renders/ directory is created at run START, so its mere existence
    must NOT count as capture progress — treating it as a signal made the panel
    claim "Rendering hero image" during minutes of hidden model reasoning, so a
    slow-thinking run looked hung. scene.blend is saved immediately before the
    agentic capture begins; oneshot renders headlessly and verifies the blend
    last, so a genuine rendered artifact (or the capture sidecar / GLB) also
    counts.
    """
    if (run_dir / "scene.blend").exists() or (run_dir / "scene.glb").exists():
        return True
    renders = run_dir / "renders"
    if not renders.is_dir():
        return False
    if (renders / "capture_result.json").is_file():
        return True
    return any(renders.rglob("*.png"))


def _capture_artifact_progress(run_dir: Path, task) -> dict | None:
    """Derive live capture progress from files Blender has committed.

    The official MCP call is synchronous and can be quiet for minutes. Rendered
    frames are therefore a better heartbeat than transcript events: they keep
    moving after the model has finished talking to the harness.
    """
    if not _capture_started(run_dir):
        return None
    blend_path = run_dir / "scene.blend"
    renders = run_dir / "renders"

    try:
        settings = load_config(harness_config_path()).capture
        turntable_total = max(0, settings.turntable_frames)
        video_max_frames = max(0, settings.video_max_frames)
    except Exception:
        turntable_total = 4
        video_max_frames = 300

    capture_mode = getattr(task, "capture", "stills") if task else "stills"
    is_geonodes = capture_mode == "geonodes"
    has_animation = bool(getattr(task, "has_animation", False)) if task else False
    render_video = capture_mode == "video" or (is_geonodes and has_animation)
    animation_total = (
        min(max(0, int(getattr(task, "anim_frames", 0))), video_max_frames)
        if render_video else 0
    )
    sweep_params = (
        tuple(getattr(task, "geonodes_params", ()))[:MAX_SWEEP_PARAMS]
        if is_geonodes else ()
    )

    def _video_done(video: Path) -> bool:
        # Frames are deleted after a verified encode, so a non-empty webm = all done.
        return video.is_file() and video.stat().st_size > 0

    animation_done = (
        animation_total if animation_total and _video_done(renders / "animation.webm")
        else min(animation_total, count_frames(renders / "anim"))
    )
    hero_done = int((renders / "hero.png").is_file())
    sweep_counts = [
        SWEEP_FRAMES if _video_done(renders / f"sweep_{slug_param(name)}.webm")
        else min(SWEEP_FRAMES, count_frames(renders / f"sweep_{slug_param(name)}"))
        for name in sweep_params
    ]
    turntable_done = (
        min(
            turntable_total,
            sum(1 for path in renders.glob("turn_*.png") if path.is_file()),
        )
        if renders.is_dir() else 0
    )
    glb_total = int(outputs_for(task).glb)  # a scene task exports no GLB, so there is nothing to wait for
    glb_done = int(glb_total and (run_dir / "scene.glb").is_file())
    sidecar_done = int((renders / "capture_result.json").is_file())

    total = (
        animation_total + 1 + len(sweep_params) * SWEEP_FRAMES
        + turntable_total + glb_total + 1
    )
    completed = min(
        total,
        animation_done + hero_done + sum(sweep_counts)
        + turntable_done + glb_done + sidecar_done,
    )

    if animation_done < animation_total:
        activity = f"Rendering animation frame {animation_done + 1}/{animation_total}"
        stage = "animation"
    elif not hero_done:
        activity = "Rendering hero image"
        stage = "hero"
    else:
        incomplete_sweep = next(
            (
                (name, done)
                for name, done in zip(sweep_params, sweep_counts)
                if done < SWEEP_FRAMES
            ),
            None,
        )
        if incomplete_sweep is not None:
            name, done = incomplete_sweep
            activity = f"Rendering {name} sweep {done + 1}/{SWEEP_FRAMES}"
            stage = "geonodes_sweep"
        elif turntable_done < turntable_total:
            activity = f"Rendering turntable {turntable_done + 1}/{turntable_total}"
            stage = "turntable"
        elif glb_total and not glb_done:
            activity = "Exporting scene GLB"
            stage = "export"
        elif not sidecar_done:
            activity = "Writing capture result"
            stage = "capture_result"
        elif render_video and not (renders / "animation.webm").is_file():
            activity = "Encoding animation preview"
            stage = "encoding"
        elif any(
            count > 0
            and not (renders / f"sweep_{slug_param(name)}.webm").is_file()
            for name, count in zip(sweep_params, sweep_counts)
        ):
            activity = "Encoding parameter sweep previews"
            stage = "encoding"
        else:
            activity = "Closing Blender and finalizing metrics"
            stage = "finalizing"

    latest_mtime = blend_path.stat().st_mtime if blend_path.exists() else 0.0
    try:
        file_mtimes = [
            path.stat().st_mtime for path in renders.rglob("*") if path.is_file()
        ]
        if file_mtimes:
            latest_mtime = max(latest_mtime, *file_mtimes)
    except OSError:
        pass
    idle_s = max(0.0, time.time() - latest_mtime) if latest_mtime else None
    return {
        "phase": "finalizing" if stage in {"encoding", "finalizing"} else "capture",
        "capture_stage": stage,
        "capture_completed": completed,
        "capture_total": total,
        "capture_percent": round((completed / total) * 100, 1) if total else 0.0,
        "last_output_iso": (
            datetime.fromtimestamp(latest_mtime, timezone.utc).isoformat()
            if latest_mtime else None
        ),
        "idle_s": round(idle_s, 1) if idle_s is not None else None,
        "activity": activity,
    }


def _live_job_progress(job: Job) -> dict:
    """Summarize the append-only transcript for a running queue job."""
    elapsed_s = 0.0
    if job.started_iso:
        try:
            elapsed_s = max(
                0.0,
                (datetime.now(timezone.utc) - datetime.fromisoformat(job.started_iso)).total_seconds(),
            )
        except ValueError:
            pass
    progress = {
        "elapsed_s": round(elapsed_s, 1),
        "activity": "Starting Blender",
        "phase": "starting",
        "current_tool": None,
        "tool_calls": 0,
        "tool_call_budget": None,
        "llm_calls": 0,
        "tokens_in": None,
        "tokens_out": None,
        "cost_usd": None,
        "cost_unknown": False,
        "capture_stage": None,
        "capture_completed": None,
        "capture_total": None,
        "capture_percent": None,
        "last_output_iso": None,
        "idle_s": None,
        "waiting_on_model_s": None,
        "streaming_tokens_out": None,
        "streaming_tokens_est": None,
    }
    task = _job_task(job)
    if task is not None:
        progress["tool_call_budget"] = task.budget_tool_calls

    run_dir = _live_run_dir(job)
    # Folded incrementally: only the lines appended since the previous poll are parsed.
    folded = job_progress.transcript_fold(run_dir / "transcript.jsonl" if run_dir else None)
    resume_waiting = False
    if job.type == job_types.EVAL_RESUME:
        # The transcript and scene.blend are the run's from before this job: until the resume event
        # is written, Blender is still starting, and a capture only counts once the NEW session ends.
        last_ts = folded["last_event_ts"]
        try:
            began = datetime.fromisoformat(job.started_iso) if job.started_iso else None
        except ValueError:
            began = None
        resume_waiting = last_ts is None or (began is not None and last_ts < began)
        if resume_waiting:
            folded = job_progress.new_transcript_fold()
    for key in ("phase", "activity", "current_tool", "tool_calls", "llm_calls"):
        progress[key] = folded[key]
    tokens_in, tokens_out = folded["tokens_in"], folded["tokens_out"]
    cost_usd, cost_unknown = folded["cost_usd"], folded["cost_unknown"]
    last_event_ts, last_event_type = folded["last_event_ts"], folded["last_event_type"]
    progress["preview"] = job_progress.eval_preview_info(run_dir)
    progress["tokens_in"] = tokens_in
    progress["tokens_out"] = tokens_out
    progress["cost_usd"] = round(cost_usd, 8) if cost_usd is not None else None
    # Distinguishes "no priced call yet" from "cost can't be known".
    progress["cost_unknown"] = cost_unknown
    artifact_progress = (
        _capture_artifact_progress(run_dir, task)
        if run_dir is not None and not resume_waiting
        and (job.type != job_types.EVAL_RESUME or folded["phase"] == "capture")
        else None
    )
    if artifact_progress is not None:
        progress.update(artifact_progress)
    elif last_event_type in _WAITING_ON_MODEL_EVENTS and last_event_ts is not None:
        # An llm_call event is only written when the call COMPLETES, so a model
        # thinking for minutes leaves the transcript frozen on the prior event.
        # Surface that wait honestly instead of a stale tool/idle line.
        waited = max(
            0.0,
            (datetime.now(timezone.utc) - last_event_ts).total_seconds(),
        )
        progress["waiting_on_model_s"] = round(waited, 1)
        if progress["phase"] == "starting":
            progress["phase"] = "modeling"
        stream = (_read_stream_progress(run_dir, last_event_ts)
                  if run_dir is not None else None)
        if stream is not None:
            # A live streaming heartbeat means the model is actively emitting,
            # not just being waited on.
            progress["activity"] = "Streaming model response"
            progress["streaming_tokens_out"] = stream.get("tokens_out")
            progress["streaming_tokens_est"] = stream.get("tokens_estimate")
        else:
            progress["activity"] = "Waiting on model response"
    return progress


def _queue_position(job: Job) -> int:
    """1-based position of a job in the pending queue, or 0 if not pending."""
    try:
        return _PENDING.index(job) + 1
    except ValueError:
        return 0


async def _in_daemon_thread(fn, *args):
    """Await fn(*args) on a daemon thread. asyncio.to_thread uses the default executor, whose
    threads are joined at shutdown, so a long job (node, up to ~600 s) would block console exit.
    Killable work goes through job_exec instead; this only waits."""
    loop = asyncio.get_running_loop()
    future: asyncio.Future = loop.create_future()

    def deliver(setter, value):
        if not future.done():
            setter(value)

    def target():
        try:
            result = fn(*args)
        except BaseException as exc:  # noqa: BLE001 - handed to the awaiting worker
            try:
                loop.call_soon_threadsafe(deliver, future.set_exception, exc)
            except RuntimeError:  # loop already closed at shutdown
                pass
        else:
            try:
                loop.call_soon_threadsafe(deliver, future.set_result, result)
            except RuntimeError:
                pass

    threading.Thread(target=target, name=f"job-{fn.__name__}", daemon=True).start()
    return await future


PREEMPTED = "preempted"  # RunControl stop reason: an eval took the blender lane back


class _JobStopped(Exception):
    """A typed job's process was killed on purpose (operator cancel or preemption)."""

    def __init__(self, reason: str):
        self.reason = reason
        super().__init__(reason)


def _job_files(job: Job) -> tuple[Path, Path]:
    base = runner_state_dir() / "jobs"
    return base / f"{job.id}.result.json", base / f"{job.id}.log"


async def _run_job_process(job: Job, jt, run_dir: Path, control: RunControl) -> dict:
    """Run a registry job in its own process tree (job_exec), killable through `control`."""
    result_path, log_path = _job_files(job)
    result_path.unlink(missing_ok=True)
    argv = jt.command(run_dir, job.params or {}, result_path)
    proc = await asyncio.to_thread(job_exec.JobProcess, argv, log_path, repo_root())
    terminator = proc.kill
    try:
        if control.bind_terminator(terminator):
            await control.terminate()  # a stop arrived while the process was starting
        _wake()  # now cancellable: an eval queued meanwhile can preempt it
        returncode = await _in_daemon_thread(proc.wait)
    finally:
        control.unbind_terminator(terminator)
    try:
        outcome = json.loads(result_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        outcome = None
    finally:
        result_path.unlink(missing_ok=True)
    finished_ok = returncode == 0 and isinstance(outcome, dict) and outcome.get("ok")
    if control.reason is not None and not finished_ok:
        raise _JobStopped(control.reason)  # a job that finished before the kill keeps its result
    if outcome is None:
        tail = job_exec.log_tail(log_path)
        raise RuntimeError(f"job process exited with code {returncode} and no result"
                           + (f": {tail}" if tail else ""))
    if not outcome.get("ok"):
        job_exec.prune_logs(log_path.parent)
        raise RuntimeError(outcome.get("error") or f"job failed (exit {returncode})")
    log_path.unlink(missing_ok=True)  # kept only for failed jobs
    return outcome.get("result") or {}


async def _run_typed_job(job: Job, control: RunControl | None = None) -> None:
    """Run a non-eval job type from the job_types registry: out of process when the type
    has a command (killable), else on a daemon thread."""
    control = control or RunControl()
    jt = job_types.JOB_TYPES.get(job.type)
    if jt is None:
        raise RuntimeError(f"unknown job type: {job.type}")
    run_dir = _safe_run_dir((job.subject or {}).get("run_id", ""))
    if run_dir is None or not run_dir.is_dir():
        raise RuntimeError(f"run not found: {(job.subject or {}).get('run_id')}")
    job.run_id = run_dir.name
    try:
        if jt.command is not None:
            job.result = await _run_job_process(job, jt, run_dir, control)
        else:
            job.result = await _in_daemon_thread(jt.run, run_dir, job.params or {})
    finally:
        lan_sync.invalidate_fingerprint(run_dir.name)  # new files: sync must re-fingerprint this run
    job.status = "ok"


def _provider_for_job(job: Job, contestant):
    """The contestant's provider, or None with the job already ended in error (no key)."""
    with _CREDENTIAL_LOCK:
        try:
            # Routed by model prefix; no fallback to another provider's key.
            provider = build_provider(contestant)
        except MissingApiKeyError as exc:
            job.status = "error"
            job.error = str(exc)
            return None
        # Which named key this run bills (slot id + name, never the key), read
        # under the same lock as the key itself so a switch can't split them.
        _tag_key_slot(provider)
    return provider


def _task_by_id(task_id: str):
    """A task by id: its own file first (the usual layout), else a scan of every task file. A variant id
    ("<task>~animate") is resolved by task_variants (_find_task), never by file name."""
    if VARIANT_SEP in task_id:
        return _find_task(task_id)
    try:
        task = load_task(tasks_dir() / f"{task_id}.md")
        if task.id == task_id:
            return task
    except Exception:
        pass
    return _find_task(task_id)


async def _run_resume_job(job: Job, control: RunControl) -> None:
    """Continue a budget-exhausted run (harness resume): same conversation, same scene, the rest of
    its budget. The outcome is folded from the run's merged metrics.json like an eval's."""
    run_dir = _safe_run_dir((job.subject or {}).get("run_id", ""))
    if run_dir is None or not (run_dir / "metrics.json").is_file():
        raise RuntimeError(f"run not found: {(job.subject or {}).get('run_id')}")
    job.run_id = run_dir.name
    config = load_config(harness_config_path())
    metrics = _read_metrics(run_dir)
    task = _task_by_id(str(metrics.get("task")))
    contestant = load_contestants(contestants_path()).get(normalize_slug(str(metrics.get("slug") or "")))
    if contestant is None or task is None:
        raise RuntimeError(
            f"task or contestant no longer available: {metrics.get('task')} / {metrics.get('slug')}")
    provider = _provider_for_job(job, contestant)
    if provider is None:
        return
    try:
        await resume_run(run_dir, task, contestant, config, provider, runner=socket.gethostname(),
                         control=control, defer_post_steps=True)
    except ResumeError as exc:
        job.status = "error"
        job.error = f"cannot resume: {exc}"
        return
    except ResumeAttemptFailed as exc:
        # The loop started and was cut short (cancel, hang, crash): rolled back, so the run is as before
        # (only its spend is recorded) and can be finished again. No post-steps: nothing changed.
        job.status = "cancelled" if exc.status == "cancelled" else "error"
        job.error = str(exc)
        return
    except ResumeNotStarted as exc:
        # Nothing ran and the run is untouched (still resumable); the job says why.
        job.status = "cancelled" if exc.status == "cancelled" else "error"
        job.error = str(exc)
        return
    finally:
        lan_sync.invalidate_fingerprint(run_dir.name)  # the run's files changed: sync must re-fingerprint it
    job.result = {**(job.result or {}), "resumed": True}  # post-steps follow (see _run_slot)
    merged = _read_metrics(run_dir)
    _status_from_metrics(job, merged)
    last = (_resume_records(merged) or [{}])[-1]
    if last.get("outcome") == "model_error":
        # The session's work was kept, but the provider failed it: the job says so, so a usage-limit
        # error pauses the queue like any eval's (FINISH SELECTED must not burn on at a spend cap).
        job.status = "error"
        job.error = "; ".join(last.get("errors") or []) or "provider error during FINISH"


async def _run_job(job: Job, control: RunControl) -> None:
    """Resolve config/contestant/task/provider fresh and run a single job,
    folding the resulting run dir name + metrics status back into the job."""
    config = load_config(harness_config_path())
    contestant = load_contestants(contestants_path()).get(job.contestant)
    task = _find_task(job.task)
    if contestant is None or task is None:
        raise RuntimeError(
            f"task or contestant no longer available: {job.task} / {job.contestant}"
        )
    provider = _provider_for_job(job, contestant)
    if provider is None:
        return
    upstream_run_id = job.source_run_id
    if job.after_job is not None:
        upstream = _EVAL_OUTCOMES.get(job.after_job)
        if upstream is None:
            done = _done_job(job.after_job)
            upstream = ({"status": done.status, "run_id": done.run_id, "task": done.task}
                        if done is not None else None)
        if upstream is None or upstream.get("status") != "ok" or not upstream.get("run_id"):
            # Never fall back to an older upstream result: the batch asked
            # for this contestant's new one.
            what = (f"{upstream.get('task')}, {upstream.get('status')}" if upstream else "not found")
            job.status = "error"
            job.error = (f"upstream job {job.after_job} ({what}) did not finish "
                         "ok; not starting from an older scene")
            return
        upstream_run_id = upstream["run_id"]
    rep = (
        job.rep if isinstance(job.rep, int)
        else _next_rep(job.task, job.contestant, job.mode)
    )
    # Bake, orbit and GLB optimization run as child jobs after the eval (scheduler), so
    # the eval releases the blender lane at capture end and its metrics are written first.
    if job.mode == "oneshot":
        run_path = await run_once_oneshot(
            task, contestant, config, provider, rep=rep, control=control,
            defer_post_steps=True)
    else:
        run_path = await run_once(
            task, contestant, config, provider, rep=rep, mode=job.mode,
            control=control, defer_post_steps=True,
            **({"upstream_run_id": upstream_run_id} if upstream_run_id else {}))
    job.run_id = run_path.name
    metrics_path = run_path / "metrics.json"
    if not metrics_path.exists():
        job.status = "error"
        job.error = "run produced no metrics.json"
        return
    metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
    _status_from_metrics(job, metrics)


def _tag_key_slot(provider) -> None:
    try:
        provider.key_slot = key_slots.active_key_slot(getattr(provider, "route", None) or "")
    except (AttributeError, TypeError):
        pass


def _status_from_metrics(job: Job, metrics: dict) -> None:
    """Fold a finished run's metrics.json status into its eval job."""
    errs = metrics.get("errors") or []
    cleanup_failed = any("blender cleanup failed" in str(e).lower() for e in errs)
    if cleanup_failed:
        # Cleanup failure is queue-stopping even when the benchmark itself
        # completed: the next job cannot safely reuse an occupied process/port.
        job.status = "error"
        job.error = "; ".join(str(e) for e in errs)
    elif metrics.get("status") == "ok":
        job.status = "ok"
    elif metrics.get("status") == "cancelled":
        job.status = "cancelled"
        job.error = "; ".join(str(e) for e in errs) or "cancelled"
    elif metrics.get("status") == "setup_failed":
        # The runner could not start its MCP server: every later eval would fail
        # the same way, so this pauses the queue (_is_queue_stopping_error). The
        # error is the one actionable line; the server's stderr stays in metrics.
        job.status = "error"
        job.error = str(errs[0]) if errs else "Blender MCP server failed to start on this runner"
    elif metrics.get("status") == "refused":
        # The model declined: a result, not a runner fault. Its own job status
        # (never "ok", never queue-stopping); the salvaged scene is browsable.
        job.status = "refused"
        job.error = "; ".join(str(e) for e in errs) or "model declined the request"
    else:
        job.status = "error"
        job.error = "; ".join(str(e) for e in errs) or metrics.get("status")


def _is_queue_stopping_error(error: str | None) -> bool:
    """Return whether retrying the same account/key on every job is futile."""
    if not error:
        return False
    message = error.lower()
    explicit_quota = any(
        marker in message
        for marker in (
            "key limit exceeded",
            "monthly limit",
            "quota exceeded",
            "credit limit",
            "insufficient credits",
            # Anthropic: an exhausted/blocked billing account or a key that
            # lacks access fails identically on every job.
            "http 402",
            "billing_error",
            "permission_error",
            # Anthropic's console spend limit ("You have reached your specified
            # API usage limits ... regain access on <date>") is an HTTP 400.
            "specified api usage limits",
            # OpenAI: billing-state 429s (the provider never retries these).
            "insufficient_quota",
            "credit_balance_exhausted",
            "spend_limit_exceeded",
            "usage_limit_exceeded",
            # Google: quota gone, or a key/project that cannot be used.
            "exceeded your current quota",
            "api key not valid",
            "api_key_invalid",
            "permission_denied",
            "google credentials error",
        )
    )
    credential_failure = (
        ("http 401" in message or "http 403" in message)
        and any(marker in message for marker in ("api key", "auth", "credential", "key "))
    )
    cleanup_failure = "blender cleanup failed" in message
    transport_failure = "mcp transport was cancelled unexpectedly" in message
    # The runner's MCP server cannot start: not retryable by the next job.
    setup_failure = "blender mcp server failed to start" in message
    return (explicit_quota or credential_failure or cleanup_failure
            or transport_failure or setup_failure)


def _pause_queue(job: Job | None = None, *, reason: str | None = None,
                 kind: str = "error") -> None:
    global _PAUSED_REASON, _PAUSED_JOB_ID, _PAUSED_ISO, _PAUSED_KIND
    _PAUSED_REASON = reason or (job.error if job else None) or "Queue paused"
    _PAUSED_JOB_ID = job.id if job else None
    _PAUSED_ISO = datetime.now(timezone.utc).isoformat()
    _PAUSED_KIND = kind


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _lane(job: Job) -> str:
    """blender (serial: evals and every Blender/GPU job) or cpu (parallel)."""
    if _is_eval(job):
        return "blender"
    jt = job_types.JOB_TYPES.get(job.type)
    return jt.lane if jt is not None else "blender"


def _running_jobs() -> list[Job]:
    return [*([_CURRENT] if _CURRENT is not None else []),
            *(job for job, _ in list(_CPU_RUNNING.values()))]


def _control_of(job: Job) -> RunControl | None:
    if job is _CURRENT:
        return _CURRENT_CONTROL
    entry = _CPU_RUNNING.get(job.id)
    return entry[1] if entry and entry[0] is job else None


def _done_job(job_id: str) -> Job | None:
    return next((j for j in reversed(_DONE) if j.id == job_id), None)


def _live_ids() -> set[str]:
    return {j.id for j in list(_PENDING)} | {j.id for j in _running_jobs()}


def _dep_state(job: Job, live: set[str] | None = None) -> tuple[str, str | None]:
    """("ready"|"waiting"|"failed", the blocking job id). A dependency that is nowhere any more
    finished long ago (failures cascade when they happen), so it counts as satisfied."""
    if not job.depends_on and not job.after:
        return "ready", None
    live = _live_ids() if live is None else live
    for dep in job.depends_on or []:
        if dep == job.id:
            continue
        if dep in live:
            return "waiting", dep
        done = _done_job(dep)
        if done is not None and done.status != "ok":
            return "failed", dep
    for dep in job.after or []:
        if dep != job.id and dep in live:
            return "waiting", dep
    return "ready", None


def _rank(job: Job) -> int:
    """Lower runs first. An eval's own post-steps go right after it, before the next eval,
    so a run settles quickly; then evals > post > maintenance (design §2.3)."""
    if job.parent:
        return 0
    if _is_backfill(job):
        return 4  # passive splatting: below every job a person (or an eval) queued, maintenance included
    return {"eval": 1, "post": 2}.get(job.job_class, 3)


def _is_backfill(job: Job) -> bool:
    """A splat job the passive-splatting loop queued (splat_backfill.py): idle-time work that gives way to everything."""
    return job.type == splat_backfill.JOB_TYPE and job.origin == splat_backfill.ORIGIN


def _person_waiting(live: set[str] | None = None, ctx: _SpendCtx | None = None) -> bool:
    """Something other than passive splatting could take the blender lane now: a running backfill splat gives it
    up (like a maintenance job does for an eval; its stages resume when it runs again)."""
    live = _live_ids() if live is None else live
    for job in list(_PENDING):
        if _is_backfill(job) or _lane(job) != "blender" or _dep_state(job, live)[0] != "ready":
            continue
        if _is_eval(job):
            if _PAUSED_REASON is not None or _spend_hold(job, ctx := ctx or _SpendCtx()) is not None:
                continue
        elif quiet_hours.blocks(job.type) is not None:
            continue
        return True
    return False


def _eval_waiting(live: set[str] | None = None, ctx: _SpendCtx | None = None) -> bool:
    """An eval could start now if the blender lane were free (the pause and a key over its allowance hold evals)."""
    if _PAUSED_REASON is not None:
        return False
    live = _live_ids() if live is None else live
    ctx = ctx or _SpendCtx()
    return any(_is_eval(j) and _dep_state(j, live)[0] == "ready" and _spend_hold(j, ctx) is None
               for j in list(_PENDING))


def _job_run_id(job: Job) -> str | None:
    return job.run_id or (job.subject or {}).get("run_id")


def _eligible(job: Job, lane: str, live: set[str], eval_waiting: bool,
              busy_runs: set[str], ctx: _SpendCtx | None = None) -> bool:
    if _lane(job) != lane or _dep_state(job, live)[0] != "ready":
        return False
    if _job_run_id(job) in busy_runs:
        # One job per run at a time, across lanes: jobs rewrite the same run dir and
        # read-modify-write its metrics.json (a bake also drops the GLB companions).
        return False
    if _is_eval(job):
        return _PAUSED_REASON is None and _spend_hold(job, ctx) is None
    if quiet_hours.blocks(job.type) is not None:
        return False  # quiet hours: GPU job classes do not start (a running one finishes)
    if job.job_class == "maintenance" and lane == "blender":
        return not eval_waiting  # idle-only: never ahead of an eval
    return True


def _pick(lane: str) -> Job | None:
    live = _live_ids()
    ctx = _SpendCtx()
    eval_waiting = _eval_waiting(live, ctx)
    busy_runs = {r for j in _running_jobs() if (r := _job_run_id(j))}
    best = None
    for index, job in enumerate(list(_PENDING)):
        if _eligible(job, lane, live, eval_waiting, busy_runs, ctx):
            key = (_rank(job), index)
            if best is None or key < best[0]:
                best = (key, job)
    return best[1] if best else None


def _skip_failed_dependents() -> bool:
    """Pending jobs whose depends_on ended badly end "skipped" (cascades). True if any."""
    changed = False
    while True:
        live = _live_ids()
        doomed = [(job, dep) for job in list(_PENDING)
                  for state, dep in [_dep_state(job, live)] if state == "failed"]
        if not doomed:
            return changed
        for job, dep in doomed:
            upstream = _done_job(dep) if dep else None
            _PENDING.remove(job)
            job.status = "skipped"
            job.error = (f"dependency {dep} ended {upstream.status if upstream else 'badly'}; "
                         "not run")
            job.finished_iso = _now_iso()
            _finish(job)
            changed = True


def _record_eval_outcome(job: Job) -> None:
    _EVAL_OUTCOMES[job.id] = {"status": job.status, "run_id": job.run_id, "task": job.task}
    while len(_EVAL_OUTCOMES) > _EVAL_OUTCOMES_CAP:
        _EVAL_OUTCOMES.pop(next(iter(_EVAL_OUTCOMES)))


def _finish(job: Job) -> None:
    if _is_eval(job):
        _record_eval_outcome(job)
    _DONE.append(job)
    if len(_DONE) > _DONE_CAP:
        del _DONE[: len(_DONE) - _DONE_CAP]


JOURNAL_PAUSE = "job journal not writable"


def _start(job: Job, lane: str) -> bool:
    """Move a job onto its lane. An eval holds the lane but does not run until the journal
    says it is running (_run_slot): otherwise a crash would leave it "pending" on disk and
    recovery would run it again."""
    global _CURRENT, _CURRENT_CONTROL
    index = _PENDING.index(job)
    _PENDING.pop(index)
    control = RunControl()
    job.status = "running"
    job.started_iso = _now_iso()
    if lane == "blender":
        _CURRENT, _CURRENT_CONTROL = job, control
    else:
        _CPU_RUNNING[job.id] = (job, control)
    gen = _persist_queue() if _is_eval(job) else None
    task = asyncio.create_task(_run_slot(job, control, lane, journal_gen=gen, index=index),
                               name=f"job-{job.id}")
    _SLOT_TASKS.add(task)
    task.add_done_callback(_SLOT_TASKS.discard)
    return True


_INSTALL_RECHECK_S = 15.0   # how often the scheduler looks again while a probe installs (so a waiting eval gets the lane when it ends)


def _install_in_progress() -> bool:
    """The running 4D job (probe or full) is installing its trainer (CUDA PyTorch, the gsplat build). Killing that part
    leaves a half install a person must repair on the runner, so a queued eval waits for it (it is the only stage evals
    wait for)."""
    job = _CURRENT
    if job is None or job.type not in FTGS_JOB_TYPES:
        return False
    run_id = _job_run_id(job)
    return job_progress.splat_4d_probe_installing(_safe_run_dir(run_id) if run_id else None, job.type)


def _schedule_pass() -> None:
    """Start what may start, preempt what must yield. Runs on the event loop only."""
    changed = _skip_failed_dependents()
    # Preemption: a runnable eval takes the blender lane back from a maintenance job within
    # seconds; the job is killed (its whole process tree) and requeued from scratch.
    if (_CURRENT is not None
            and ((_CURRENT.job_class == "maintenance" and _eval_waiting())
                 or (_is_backfill(_CURRENT) and _person_waiting()))
            and _CURRENT_CONTROL is not None and _CURRENT_CONTROL.cancellable
            and not _install_in_progress()):
        print(f"[console] preempting {'passive-splatting' if _is_backfill(_CURRENT) else 'maintenance'} job "
              f"{_CURRENT.id} ({_CURRENT.type}) for a queued job")
        task = asyncio.create_task(_CURRENT_CONTROL.stop(PREEMPTED))
        _SLOT_TASKS.add(task)
        task.add_done_callback(_SLOT_TASKS.discard)
    if _CURRENT is None:
        job = _pick("blender")
        if job is not None:
            changed = True
            _start(job, "blender")
    while len(_CPU_RUNNING) < _CPU_CAPACITY:
        job = _pick("cpu")
        if job is None:
            break
        _start(job, "cpu")
        changed = True
    if changed:
        _persist_queue()


def _wake() -> None:
    """Ask the scheduler to look again; safe from any thread."""
    event, loop = _WAKE, _WAKE_LOOP
    if event is None or loop is None or loop.is_closed():
        return
    try:
        if asyncio.get_running_loop() is loop:
            event.set()
            return
    except RuntimeError:
        pass
    try:
        loop.call_soon_threadsafe(event.set)
    except RuntimeError:
        pass


def _splat_wanted(eval_job: Job, run_dir: Path) -> bool:
    """A splat job follows this eval: its task gets a splat (outputs.outputs_for: every task with a scene,
    deliverable: glb ones too), the run qualifies (protocol.splat_chain_wanted) and no splat job for the
    run is already queued or running."""
    task = _find_task(eval_job.task or "")
    if task is None:
        return False  # task unknown: its outputs are unknown
    if any(j.type == "splat" and (j.run_id or (j.subject or {}).get("run_id")) == run_dir.name
           for j in [*_PENDING, *_running_jobs()]):
        return False
    return splat_chain_wanted(run_dir, outputs_for(task))


async def _queue_post_children(job: Job) -> None:
    """Queue the eval's post-steps (orbit, GLB optimize: the GLB one only for a task that asks for a GLB; never the legacy material-preview bake)
    as child jobs on its run, then a splat job for every task with a scene (protocol.splat_chain_wanted;
    maintenance class, so evals pre-empt it).

    Same conditions as the inline path (protocol.deferred_post_jobs). A type whose tools are
    missing here is not queued and is named in the eval's result instead."""
    run_dir = _safe_run_dir(job.run_id or "")
    if run_dir is None or not (run_dir / "metrics.json").is_file():
        return
    try:
        orbit_enabled = load_config(harness_config_path()).capture.orbit_enabled
    except Exception:
        orbit_enabled = True
    task = _find_task(job.task or "")
    names = [n for n in deferred_post_jobs(run_dir, orbit_enabled, outputs_for(task) if task else None)
             if n in job_types.JOB_TYPES]
    if "splat" in job_types.JOB_TYPES and _splat_wanted(job, run_dir):
        names.append("splat")
    if not names:
        return
    missing = await asyncio.to_thread(
        lambda: {n: job_types.missing_tools(job_types.JOB_TYPES[n]) for n in names})
    created: dict[str, Job] = {}
    skipped: dict[str, str] = {}
    for name in names:
        jt = job_types.JOB_TYPES[name]
        if missing.get(name):
            skipped[name] = "missing " + "; ".join(missing[name])
            key = POST_STEP_METRICS_KEY.get(name)
            if key:  # the run is this runner's own (the eval ran here), so record it
                await asyncio.to_thread(patch_capture_metrics, run_dir, key,
                                        {"status": "skipped", "error": skipped[name]})
            continue
        params = job_types.normalize_params(
            jt, {"record_metrics": True} if "record_metrics" in jt.params else {})
        child = Job(
            id=_next_job_id(), type=name, subject={"run_id": run_dir.name}, params=params,
            job_class=jt.job_class, key=_job_key(name, run_dir.name, params), run_id=run_dir.name,
            enqueued_iso=_now_iso(), origin=f"eval {job.id}", parent=job.id)
        _PENDING.append(child)
        created[name] = child
    job.result = {**(job.result or {}), "post_jobs": [c.id for c in created.values()],
                  **({"post_skipped": skipped} if skipped else {})}


async def _journal_or_hold_eval(job: Job, lane: str, gen: int, index: int) -> bool:
    """Wait until the eval's "running" snapshot is on disk. If it cannot be written, put the
    eval back where it was and pause evals: without that record a crash would re-run it."""
    global _CURRENT, _CURRENT_CONTROL
    ok, error = await asyncio.to_thread(job_store.WRITER.wait, gen)
    if ok:
        return True
    job.status = "pending"
    job.started_iso = None
    if lane == "blender":
        if _CURRENT is job:
            _CURRENT, _CURRENT_CONTROL = None, None
    else:
        _CPU_RUNNING.pop(job.id, None)
    _PENDING.insert(min(index, len(_PENDING)), job)
    _pause_queue(reason=(
        f"{JOURNAL_PAUSE} ({error}); evals are held so a crash can never re-run a paid "
        "eval. Free the disk or the lock on .runner/jobs.jsonl, then resume."), kind="error")
    print(f"[console] eval {job.id} not started: {JOURNAL_PAUSE} ({error})")
    _persist_queue()
    _wake()
    return False


async def _run_slot(job: Job, control: RunControl, lane: str,
                    journal_gen: int | None = None, index: int = 0) -> None:
    """Run one job on its lane, then record the outcome and wake the scheduler."""
    global _CURRENT, _CURRENT_CONTROL
    if journal_gen is not None and not await _journal_or_hold_eval(job, lane, journal_gen, index):
        return
    requeue = False
    try:
        try:
            if job.type == "eval":
                await _run_job(job, control)
            elif job.type == job_types.EVAL_RESUME:
                await _run_resume_job(job, control)
            else:
                await _run_typed_job(job, control)
        except _JobStopped as stop:
            if stop.reason == PREEMPTED:
                requeue = True
            else:
                job.status = "cancelled"
                job.error = ("cancelled by operator" if stop.reason == OPERATOR_CANCEL
                             else f"stopped: {stop.reason}")
        except asyncio.CancelledError as exc:
            # A cancelled child MCP request can surface as CancelledError
            # without the slot itself having been cancelled.  Do not let that
            # leave a "running" job in _DONE and strand the queue.
            if _SHUTTING_DOWN:
                raise
            current = asyncio.current_task()
            if current is not None:
                while current.cancelling():
                    current.uncancel()
            cleanup_ok = await control.stop(TOOL_TIMEOUT)
            job.status = "error"
            job.error = (
                "Blender MCP transport was cancelled unexpectedly"
                + (f": {exc}" if str(exc) else "")
            )
            if cleanup_ok is False:
                detail = control.cleanup_error
                job.error += (
                    f"; Blender cleanup failed: {detail}"
                    if detail else
                    "; Blender cleanup failed: process or MCP port still active"
                )
        except Exception as exc:  # run_once (or resolution) blew up
            job.status = "error"
            job.error = f"{type(exc).__name__}: {exc}"
        if _is_eval(job) and job.run_id and (
                job.type == "eval" or (job.result or {}).get("resumed")):
            # (A resume that never started changed nothing, so it queues no post-steps.)
            # Before the eval leaves the running set, so its run never shows 0 pending jobs
            # between the eval and its children (the run-sync gate).
            try:
                await _queue_post_children(job)
            except Exception as exc:  # noqa: BLE001 - never lose the eval's own outcome
                print(f"[console] could not queue post-steps for {job.run_id}: {exc}")
    finally:
        if requeue:
            job.status = "pending"
            job.started_iso = None
            job.result = None
            job.preemptions += 1
            job.requeued_iso = _now_iso()
            if _is_backfill(job):
                _PENDING.append(job)  # never back ahead of what a person queued meanwhile
            else:
                _PENDING.insert(0, job)
        else:
            job.finished_iso = _now_iso()
            _finish(job)
        if lane == "blender":
            if _CURRENT is job:
                _CURRENT, _CURRENT_CONTROL = None, None
        else:
            _CPU_RUNNING.pop(job.id, None)
        if not _SHUTTING_DOWN:  # at shutdown the journal keeps it "running" -> recovered
            _persist_queue()
    if (_is_eval(job) and job.status == "error"
            and _is_queue_stopping_error(job.error)):
        _pause_queue(job)  # holds evals only; post and maintenance jobs keep flowing
        _persist_queue()
    _wake()


def _quiet_wake_seconds() -> float | None:
    """Seconds until the quiet period ends when it is holding pending GPU jobs, else None, so the
    scheduler wakes by itself when the window closes instead of exiting with the jobs stranded."""
    ends = [e for j in list(_PENDING) if (e := quiet_hours.blocks(j.type)) is not None]
    if not ends:
        return None
    return max(1.0, (min(ends) - quiet_hours.local_now()).total_seconds() + 1)


def _next_wake_seconds() -> float | None:
    """When the scheduler should look again by itself (quiet period ends, or evals held for a key's allowance).
    These reads touch disk; a failure here must never end the worker loop, so it falls back to a recheck while
    anything is still pending."""
    wake_in = None
    for name, probe in (("quiet hours", _quiet_wake_seconds), ("spend allowance", _spend_wake_seconds)):
        try:
            found = probe()
        except Exception as exc:  # noqa: BLE001 - one failed look must not stop the queue
            print(f"[console] {name} wake check failed: {type(exc).__name__}: {exc}")
            found = _SPEND_RECHECK_S if _PENDING else None
        if found is not None:
            wake_in = found if wake_in is None else min(wake_in, found)
    return wake_in


async def _worker_loop() -> None:
    """The scheduler: blender lane serial, cpu lane parallel (design §2.3). Exits when
    nothing runs and nothing can start (e.g. only paused evals left)."""
    global _WORKER
    try:
        while True:
            _WAKE.clear()
            try:
                _schedule_pass()
            except Exception as exc:  # noqa: BLE001 - one bad pass must not stop the queue
                print(f"[console] scheduler pass failed: {type(exc).__name__}: {exc}")
            wake_in = _next_wake_seconds()
            if _install_in_progress():
                wake_in = min(wake_in or _INSTALL_RECHECK_S, _INSTALL_RECHECK_S)  # look again when the install ends
            if not _running_jobs() and wake_in is None:
                break
            try:
                await asyncio.wait_for(_WAKE.wait(), timeout=wake_in)
            except asyncio.TimeoutError:
                pass
    finally:
        _WORKER = None


def _ensure_worker() -> None:
    """Start the scheduler if it isn't running, else wake it."""
    global _WORKER, _WAKE, _WAKE_LOOP
    if _WORKER is None or _WORKER.done():
        _WAKE = asyncio.Event()
        _WAKE_LOOP = asyncio.get_running_loop()
        _WORKER = asyncio.create_task(_worker_loop())
    else:
        _wake()


# --- Passive splatting (splat_backfill.py): when idle, make the missing splats one by one -------------
_BACKFILL: splat_backfill.Backfill | None = None
_BACKFILL_LOOP: asyncio.Task | None = None
_BACKFILL_WAKE: asyncio.Event | None = None


def _backfill_view(job: Job) -> splat_backfill.JobView:
    return splat_backfill.JobView(id=job.id, type=job.type, state=job.status, run_id=_job_run_id(job), error=job.error)


def _backfill_candidates() -> list[splat_backfill.Candidate]:
    """Blocking scan (run off the event loop): the runs that lack a splat and could get one on this console."""
    queued = {r for j in [*list(_PENDING), *_running_jobs()] if j.type == "splat" and (r := _job_run_id(j))}
    outputs: dict[str, object | None] = {}
    tasks_root = tasks_dir()

    def outputs_of(run_dir: Path, task_id: str):
        if task_id not in outputs:  # one task file read per task, not per run
            outputs[task_id] = outputs_for_run(run_dir, tasks_root)
        return outputs[task_id]

    # A run with a sync record belongs to the runner it names, also a run this PC seeded onto it: that runner
    # backfills it, this console skips it, so exactly one side makes the splat.
    return splat_backfill.scan_candidates(runs_root(), outputs_of, splat_chain_wanted,
                                          lambda d: _synced_from(d, include_seeded=True), queued)


async def _backfill_queue_splat(run_id: str) -> str:
    """Queue one splat job through the same endpoint a person's MAKE SPLAT uses (validation, dedupe, journal)."""
    answer = await create_jobs(JobIn(type="splat", subject={"runs": [run_id]}, origin=splat_backfill.ORIGIN))
    if isinstance(answer, JSONResponse):
        try:
            detail = json.loads(answer.body).get("error")
        except (ValueError, AttributeError):
            detail = None
        raise splat_backfill.BackfillError(str(detail or f"HTTP {answer.status_code}"))
    return answer["jobs"][0]["id"]


def _backfill_missing_tools() -> list[str]:
    jt = job_types.JOB_TYPES.get("splat")
    return ["the splat job type"] if jt is None else job_types.missing_tools(jt)


def _backfill_env() -> splat_backfill.Env:
    return splat_backfill.Env(
        candidates=_backfill_candidates,
        live_jobs=lambda: [_backfill_view(j) for j in [*list(_PENDING), *_running_jobs()]],
        find_job=lambda job_id: (_backfill_view(j) if (j := _find_job(job_id)) is not None else None),
        queue_splat=_backfill_queue_splat,
        missing_tools=_backfill_missing_tools,
        quiet_until=lambda: quiet_hours.blocks("splat"),
        paused=lambda: _PAUSED_REASON is not None,
        cancel_pending=_backfill_cancel_pending,
    )


def _backfill_cancel_pending(job_id: str) -> bool:
    """Take a not-yet-started backfill splat job out of the queue (switched off). Runs on the event loop."""
    for index, job in enumerate(_PENDING):
        if job.id == job_id and _is_backfill(job):
            _PENDING.pop(index)
            _persist_queue()
            return True
    return False


def _backfill_adopt_restored(bf: splat_backfill.Backfill) -> None:
    """A backfill splat job the journal restored (queued, or interrupted and requeued) is the loop's own again."""
    job = next((j for j in [*_running_jobs(), *list(_PENDING)] if _is_backfill(j)), None)
    if job is not None:
        bf.adopt(job.id, _job_run_id(job))


def _backfill() -> splat_backfill.Backfill:
    global _BACKFILL
    if _BACKFILL is None:
        _BACKFILL = splat_backfill.Backfill.load(_backfill_env())
    return _BACKFILL


async def _backfill_loop() -> None:
    while True:
        try:
            await _backfill().tick()
        except Exception as exc:  # noqa: BLE001 - one bad look must not end passive splatting
            print(f"[console] splat backfill pass failed: {type(exc).__name__}: {exc}")
        delay = splat_backfill.TRACK_TICK_S if _backfill().job_id else splat_backfill.TICK_S
        try:
            await asyncio.wait_for(_BACKFILL_WAKE.wait(), timeout=delay)
        except asyncio.TimeoutError:
            pass
        _BACKFILL_WAKE.clear()


@app.on_event("startup")
async def _backfill_startup() -> None:
    global _BACKFILL, _BACKFILL_LOOP, _BACKFILL_WAKE
    _BACKFILL = splat_backfill.Backfill.load(_backfill_env())
    _backfill_adopt_restored(_BACKFILL)
    _BACKFILL_WAKE = asyncio.Event()
    _BACKFILL_LOOP = asyncio.create_task(_backfill_loop(), name="splat-backfill")


@app.on_event("shutdown")
async def _backfill_shutdown() -> None:
    global _BACKFILL_LOOP
    if _BACKFILL_LOOP is not None:
        _BACKFILL_LOOP.cancel()
        _BACKFILL_LOOP = None


class SplatBackfillIn(BaseModel):
    enabled: bool | None = None
    clear_skipped: bool = False  # forget this session's skipped runs so they are tried again


@app.get("/api/splat-backfill")
async def get_splat_backfill(refresh: bool = False):
    """Passive splatting: on/off plus what it is doing (making X / waiting, why / N left / skipped runs)."""
    return await _backfill().status(refresh=refresh)


@app.post("/api/splat-backfill")
async def post_splat_backfill(body: SplatBackfillIn):
    """Switch passive splatting on or off (persisted in .runner/splat-backfill.json). Off stops queuing new splat
    jobs; one already queued or running finishes. Switching on looks for the first run at once."""
    bf = _backfill()
    if body.clear_skipped:
        bf.clear_skipped()
    if body.enabled is not None:
        bf.set_enabled(body.enabled)
    if bf.enabled:
        await bf.tick()
    if _BACKFILL_WAKE is not None:
        _BACKFILL_WAKE.set()
    return await bf.status(refresh=True)


# --- Endpoints --------------------------------------------------------------
@app.get("/api/contestants")
def list_contestants():
    registry = load_contestants(contestants_path())
    return [
        {
            "slug": c.slug,
            "model": c.model,
            "vision": c.vision,
            "reasoning": c.reasoning,
            # The harness's routing answer, so no client re-derives it.
            "provider_route": provider_route(c.model),
        }
        for c in registry.values()
    ]


@app.post("/api/contestants")
def add_contestant(body: ContestantIn):
    path = contestants_path()
    existing = load_contestants(path)
    # Canonical identity is model + reasoning. Normalizing before the dedup
    # check means typing a legacy slug such as
    # `sonnet-5/raw` resolves to an existing `sonnet-5` instead of a dupe.
    slug = normalize_slug(body.slug)
    if slug in existing:
        return JSONResponse(
            status_code=409,
            content={"error": f"contestant slug already exists: {slug}"},
        )

    # Append a new list item as text to preserve existing content/comments/order.
    lines = [
        f"  - slug: {slug}",
        f"    model: {body.model}",
        f"    vision: {'true' if body.vision else 'false'}",
    ]
    if body.reasoning is not None:
        inline = yaml.safe_dump(body.reasoning, default_flow_style=True).strip()
        lines.append(f"    reasoning: {inline}")
    entry = "\n".join(lines) + "\n"

    current = path.read_text(encoding="utf-8")
    if current and not current.endswith("\n"):
        current += "\n"
    path.write_text(current + entry, encoding="utf-8")

    return {
        "slug": slug,
        "model": body.model,
        "vision": body.vision,
        "reasoning": body.reasoning,
    }


_REASONING_PARAMS = {"reasoning", "reasoning_effort", "include_reasoning"}

# Full gateway effort ladder (richest → leanest). Used when a reasoning-capable
# model reports ``supported_efforts: null`` (all gateway values allowed) or when
# reasoning support is inferred only from ``supported_parameters``.
_GATEWAY_EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal"]


def _supports_vision(arch: dict) -> bool:
    """True if the model accepts image input.

    Prefer ``architecture.input_modalities`` (a list); fall back to the
    ``architecture.modality`` string. Default False when unknown.
    """
    modalities = arch.get("input_modalities")
    if isinstance(modalities, list):
        return "image" in modalities
    modality = arch.get("modality")
    return isinstance(modality, str) and "image" in modality


def _has_reasoning_param(raw: dict) -> bool:
    """True if the model exposes any reasoning/thinking parameter."""
    params = raw.get("supported_parameters")
    if not isinstance(params, list):
        return False
    return any(p in _REASONING_PARAMS for p in params)


def _reasoning_meta(raw: dict) -> dict | None:
    """Normalize a model's reasoning capability, or None if it has none.

    OpenRouter marks reasoning-capable models with a ``reasoning`` object; the
    presence of that object (or, as a fallback, a reasoning entry in
    ``supported_parameters``) is the capability flag. We surface the effort
    ladder the add-model selector should offer:

    - ``supported_efforts`` present  -> use it verbatim (descending order).
    - ``supported_efforts`` null/absent -> the full gateway ladder.
    - ``mandatory`` true             -> reasoning cannot be disabled (no "none").
    """
    obj = raw.get("reasoning")
    has_obj = isinstance(obj, dict)
    if not has_obj and not _has_reasoning_param(raw):
        return None
    efforts = obj.get("supported_efforts") if has_obj else None
    if not isinstance(efforts, list) or not efforts:
        efforts = list(_GATEWAY_EFFORTS)
    return {
        "supported_efforts": efforts,
        "default_effort": obj.get("default_effort") if has_obj else None,
        "default_enabled": obj.get("default_enabled") if has_obj else None,
        "supports_max_tokens": obj.get("supports_max_tokens") if has_obj else None,
        "mandatory": bool(obj.get("mandatory")) if has_obj else False,
    }


@app.delete("/api/contestants/{slug:path}")
def delete_contestant(slug: str):
    """Remove a contestant by slug, rewriting contestants.yaml in place.

    The ``{slug:path}`` converter is required — slugs contain slashes
    (e.g. ``sonnet-5/raw/think-high``). We delete just that entry's YAML
    list-item block by text (from its ``- slug: <slug>`` line through the line
    before the next list item or EOF) so surrounding comments/blank lines and
    sibling entries survive. 404 if the slug isn't present.
    """
    path = contestants_path()
    existing = load_contestants(path)
    slug = normalize_slug(slug)
    if slug not in existing:
        return JSONResponse(
            status_code=404, content={"error": f"unknown contestant: {slug}"}
        )

    lines = path.read_text(encoding="utf-8").splitlines(keepends=True)

    start = None
    item_indent = 0
    for i, line in enumerate(lines):
        stripped = line.strip()
        if not stripped.startswith("- "):
            continue
        after = stripped[2:].strip()  # content after the "- " list marker
        if not after.startswith("slug:"):
            continue
        # Compare normalized so a legacy `sonnet-5/raw` line matches `sonnet-5`.
        if normalize_slug(after[len("slug:"):].strip()) == slug:
            start = i
            item_indent = len(line) - len(line.lstrip())
            break

    if start is None:  # registry knew it but the text scan didn't — be safe
        return JSONResponse(
            status_code=404, content={"error": f"unknown contestant: {slug}"}
        )

    end = len(lines)
    for j in range(start + 1, len(lines)):
        line = lines[j]
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        is_item = line.lstrip().startswith("- ")
        if (is_item and indent <= item_indent) or indent < item_indent:
            end = j
            break

    del lines[start:end]
    path.write_text("".join(lines), encoding="utf-8")
    return {"deleted": slug}


def _lab_from_id(model_id: str | None) -> str | None:
    """The provider/lab prefix of an OpenRouter id (``anthropic/claude-…`` -> ``anthropic``)."""
    if not model_id:
        return None
    return model_id.split("/", 1)[0] or None


def _per_token(value: Decimal) -> str:
    """USD per MTok as an OpenRouter-style per-token string."""
    return format(value / Decimal(1_000_000), "f")


def _direct_catalog_pricing(model_id: str) -> dict:
    """A direct-route model's own API rates (the harness price table, the
    rates its runs are billed at) as OpenRouter-style per-token strings;
    empty when the harness has no price for it (shown as unknown)."""
    price = direct_list_price(model_id)
    if price is None:
        return {}
    per_token = _per_token

    out = {"prompt": per_token(price.input), "completion": per_token(price.output)}
    if price.cache_read is not None:
        out["input_cache_read"] = per_token(price.cache_read)
    if price.cache_write is not None:
        out["input_cache_write"] = per_token(price.cache_write)
    return out


def _slim_model(raw: dict) -> dict:
    """Reduce an OpenRouter catalog entry to the fields the console/web need.

    Beyond the picker basics this now forwards enough per-model metadata to drive
    a capability-based reasoning selector and a model-inspect surface: cache
    pricing, max completion tokens, input/output modalities, the reasoning
    capability object, and the knowledge cutoff.
    """
    pricing = raw.get("pricing") or {}
    arch = raw.get("architecture") or {}
    top = raw.get("top_provider") or {}
    reasoning = _reasoning_meta(raw)
    route = provider_route(raw.get("id") or "")
    if is_direct_route(route):
        # anthropic/*, openai/* and google/* runs bill on the vendor API, not
        # OpenRouter: show the vendor's own rates (per token, like
        # OpenRouter's strings), or none.
        pricing = _direct_catalog_pricing(raw.get("id") or "")
    # The second rate card a direct-route model switches to on long prompts
    # (whole request, strictly over the threshold); None when it has none.
    long_card = direct_long_context_price(raw.get("id") or "")
    long_context = None if long_card is None else {
        "threshold_tokens": long_card[0],
        "prompt_price": _per_token(long_card[1].input),
        "completion_price": _per_token(long_card[1].output),
    }
    return {
        "id": raw.get("id"),
        "provider_route": route,
        "name": raw.get("name"),
        "lab": _lab_from_id(raw.get("id")),
        "context_length": raw.get("context_length"),
        "max_completion_tokens": top.get("max_completion_tokens"),
        "prompt_price": pricing.get("prompt"),
        "completion_price": pricing.get("completion"),
        "cache_read_price": pricing.get("input_cache_read"),
        "cache_write_price": pricing.get("input_cache_write"),
        "input_modalities": arch.get("input_modalities"),
        "output_modalities": arch.get("output_modalities"),
        "supports_vision": _supports_vision(arch),
        "supports_reasoning": reasoning is not None,
        "reasoning": reasoning,
        "knowledge_cutoff": raw.get("knowledge_cutoff"),
        "long_context": long_context,
    }


def _fetch_openrouter_catalog() -> list[dict]:
    """Fetch + slim the public OpenRouter model catalog, sorted by id.

    Raises on network/non-200 so the caller can fall back to any cache.
    """
    resp = httpx.get(OPENROUTER_MODELS_URL, timeout=15.0)
    resp.raise_for_status()
    data = resp.json().get("data") or []
    slim = [_slim_model(m) for m in data if m.get("id")]
    slim.sort(key=lambda m: m["id"])
    return slim


def _get_catalog() -> list[dict] | None:
    """Return the cached catalog, refetching if empty or older than the TTL.

    On upstream failure, returns the stale cache if present, else None.
    """
    global _MODELS_CACHE, _MODELS_FETCHED_AT
    now = time.monotonic()
    fresh = (
        _MODELS_CACHE is not None
        and _MODELS_FETCHED_AT is not None
        and (now - _MODELS_FETCHED_AT) < _MODELS_TTL_S
    )
    if fresh:
        return _MODELS_CACHE
    try:
        catalog = _fetch_openrouter_catalog()
    except Exception:
        return _MODELS_CACHE  # stale cache if any, else None
    _MODELS_CACHE = catalog
    _MODELS_FETCHED_AT = now
    return _MODELS_CACHE


@app.get("/api/models")
def list_models(search: str | None = None, limit: int = 50):
    """Search the (cached) OpenRouter model catalog and return a slim list."""
    catalog = _get_catalog()
    if catalog is None:
        return JSONResponse(
            status_code=502,
            content={"error": "could not reach the OpenRouter catalog"},
        )
    results = catalog
    if search:
        q = search.lower()
        results = [
            m
            for m in catalog
            if q in (m["id"] or "").lower() or q in (m["name"] or "").lower()
        ]
    if limit is not None and limit >= 0:
        results = results[:limit]
    return results


def _looks_like_task(path: Path) -> bool:
    """A task file opens with frontmatter (`---` or an `id:` line); anything
    else in tasks/ is documentation. Broken task files still list (as invalid)."""
    try:
        with open(path, encoding="utf-8") as fh:
            first = fh.readline().lstrip("﻿").strip()
    except OSError:
        return False
    return first == "---" or first.startswith("id:")


# --- Benchmark content sync (dev PC -> runner) -------------------------------
# One upload at a time: two overlapping applies could interleave deletes/writes.
_CONTENT_LOCK = threading.Lock()


@app.get("/api/content")
def get_content(entries: bool = False):
    """Hash of this runner's content set (tasks/ minus _fetched, contestants.yaml),
    plus the package revision this runner runs; ``?entries=1`` adds per-file sha256s."""
    root = repo_root()
    per_file = content_sync.content_entries(root)
    info = content_sync.package_info(root)
    out = {
        "hash": content_sync.hash_entries(per_file),
        "files": len(per_file),
        "package_revision": info["source_revision"],
        "package_dirty": info["source_dirty"],
    }
    if entries:
        out["entries"] = per_file
    return out


@app.put("/api/content")
async def put_content(request: Request):
    """Replace this runner's content set with the uploaded zip (body = raw zip).

    The upload is hostile until proven otherwise: it is streamed to disk under a
    size cap, every entry is validated (no absolute/drive/backslash/``..``
    paths, symlinks, duplicates, ``_fetched`` or out-of-set entries; per-entry
    and total size bounded while inflating), and it is extracted to a staging
    dir before anything in the repo changes. Then new/changed files are written
    and content-set files the upload no longer has are deleted; ``_fetched/``
    and everything outside the set are never touched.

    Applying while an eval is running is allowed: the harness reads its task
    file and contestant entry once at run start. No console cache holds task or
    contestant data (every endpoint re-reads the files), so the next request
    sees the new content without a cache drop.
    """
    root = repo_root()
    state = root / ".runner"
    state.mkdir(parents=True, exist_ok=True)
    upload = state / f"content-upload-{os.getpid()}-{threading.get_ident()}-{time.time_ns()}.zip"
    try:
        size = 0
        with open(upload, "wb") as fh:
            async for chunk in request.stream():
                size += len(chunk)
                if size > content_sync.MAX_UPLOAD_BYTES:
                    return JSONResponse(status_code=413, content={"error": "upload too large"})
                fh.write(chunk)

        def apply():
            with _CONTENT_LOCK:
                return content_sync.apply_content_zip(root, upload)

        try:
            result = await asyncio.to_thread(apply)
        except content_sync.ContentError as exc:
            return JSONResponse(status_code=400, content={"error": str(exc)})
        return {
            "hash": result.hash,
            "files": result.files,
            "written": result.written,
            "deleted": result.deleted,
        }
    finally:
        upload.unlink(missing_ok=True)


def _task_entry(task) -> dict:
    return {
        "id": task.id,
        "title": task.title,
        "category": task.category,
        "suite": task.suite,
        # active | calibration | archived; pickers hide non-active by default.
        "status": task.status,
        "difficulty": task.difficulty,
        "rigidity": task.rigidity,
        "prompt_version": task.prompt_version,
        "modes": list(task.modes),
        "has_references": bool(image_refs(task)),
        "has_start_blend": bool(task.start_blend),
        # Tool-call budget scales the web spend estimator's field-mean tier.
        "budget_tool_calls": task.budget_tool_calls,
        # Chained step: a distributed launch keeps it on its upstream's runner.
        "depends_on": getattr(task, "depends_on", None),
        # scene | glb: what the task hands in (the web picks a run's opening GLB source from it).
        # scene | glb, or "video" for an animate variant (its output is the film, not the scene it starts from).
        "deliverable": "video" if getattr(task, "variant", None) else getattr(task, "deliverable", "scene"),
        # Animate variant (task_variants): "animate" on a generated "<base>~animate", else null; base_task is the
        # task whose finished run it animates. A launch pins one with source_run (POST /api/runs).
        "variant": getattr(task, "variant", None),
        "base_task": getattr(task, "base_task", None),
        # Variant only: wording changed without a new prompt version (variant_drift), else null.
        "drift": _drift_warning(task) if getattr(task, "variant", None) else None,
        "animate_hint": getattr(task, "animate_hint", None),
        "prompt_blocks": [
            {"id": block_id, "version": version}
            for block_id, version in task.prompt_blocks
        ],
    }


@app.get("/api/tasks")
def list_tasks():
    out = []
    template = views = None
    for path in sorted(tasks_dir().glob("*.md")):
        if not _looks_like_task(path):
            continue  # docs such as CONVENTIONS.md; listing them made row-select launches 404
        try:
            task = load_task(path)
        except Exception as exc:
            # Surface the failure instead of silently dropping the task.
            out.append({"id": path.stem, "title": path.stem, "category": "",
                        "suite": "", "status": "invalid", "difficulty": 0,
                        "rigidity": 0, "prompt_version": "", "modes": [],
                        "budget_tool_calls": 0, "prompt_blocks": [],
                        "has_references": False, "has_start_blend": False,
                        "load_error": str(exc)})
            continue
        out.append(_task_entry(task))
        if has_variant(task) and template_path(tasks_dir()).is_file():
            # Every non-animated task also offers its generated animated version (rulings U1, U9).
            try:
                if template is None:
                    template, views = load_template(tasks_dir()), load_default_views_table(tasks_dir())
                out.append(_task_entry(make_variant(task, template, default_views=views)))
            except Exception as exc:
                out.append({"id": f"{task.id}{VARIANT_SEP}animate", "title": task.title, "category": "",
                            "suite": "", "status": "invalid", "difficulty": 0, "rigidity": 0,
                            "prompt_version": "", "modes": [], "budget_tool_calls": 0, "prompt_blocks": [],
                            "has_references": False, "has_start_blend": False, "load_error": str(exc)})
    return out


def _missing_key_error(contestants: list) -> JSONResponse | None:
    """400 naming every route key the requested contestants need but lack.

    Each contestant needs only its own route's key (``anthropic/*`` ->
    BLENDERBENCH_ANTHROPIC_API_KEY or ANTHROPIC_API_KEY, ``openai/*`` ->
    BLENDERBENCH_OPENAI_API_KEY or OPENAI_API_KEY, ``google/*`` -> a Gemini
    API key or a Vertex AI project, everything else -> OPENROUTER_API_KEY);
    there is no fallback, so a missing key rejects the
    launch instead of re-routing it.
    """
    missing: dict[str, dict] = {}
    for contestant in contestants:
        route = provider_route(contestant.model)
        if route_configured(route):
            continue
        env_vars = list(missing_credential_envs(route))
        entry = missing.setdefault(route, {
            "route": route,
            "env_var": " or ".join(env_vars),
            "env_vars": env_vars,
            "contestants": [],
        })
        if contestant.slug not in entry["contestants"]:
            entry["contestants"].append(contestant.slug)
    if not missing:
        return None
    parts = [
        f"{ROUTE_LABELS.get(entry['route'], entry['route'])} API key "
        f"({entry['env_var']}) needed by {', '.join(entry['contestants'])}"
        for entry in missing.values()
    ]
    return JSONResponse(
        status_code=400,
        content={
            "error": "API key not configured on the runner: " + "; ".join(parts),
            "missing_keys": list(missing.values()),
        },
    )


_JOB_REQUESTS_CAP = 300  # oldest keys drop first (insertion order)
_JOB_REQUESTS: dict[str, list[str]] = {}  # idempotency_key -> ids of the jobs it created


def _find_job(job_id: str) -> Job | None:
    for job in [*_PENDING, *_running_jobs(), *_DONE]:
        if job.id == job_id:
            return job
    return None


def _job_key(type_name: str, run_id: str, params: dict) -> str:
    return f"{type_name}:{run_id}:{json.dumps(params, sort_keys=True)}"


# Job types that do not hold the run-sync gate: a splat job writes only splat/, every file atomically
# (os.replace), and sync pulls just the contract files from there, so a 45-minute splat job must not
# stall the run's other files. Maintenance types such as optimize-glb rewrite synced files in place and
# keep the gate. splat-4d-probe keeps it too: it writes splat4d/probe/, which sync does pull, and appends to
# its logs while it runs, so a sync mid-job would fail its checksum and run again afterwards.
GATE_EXEMPT_JOB_TYPES = frozenset({"splat", "splat-upgrade"})

# Types that refuse subject {"runs": "all"}: one job per run is hours of GPU time, so a person picks the runs.
NO_ALL_RUNS_JOB_TYPES = frozenset({"splat-4d-probe", "splat-4d"})


def _pending_jobs_by_run() -> dict[str, int]:
    """Queued or running jobs per run id. Run sync must not take a run while this is above 0
    (it would sync twice, the second time for the post-steps): the pending_jobs gate.
    Types in GATE_EXEMPT_JOB_TYPES are not counted."""
    out: dict[str, int] = {}
    for job in [*list(_PENDING), *_running_jobs()]:
        if job.type in GATE_EXEMPT_JOB_TYPES:
            continue
        run_id = job.run_id or (job.subject or {}).get("run_id")
        if not run_id and _is_eval(job) and job.status == "running":
            live = _live_run_dir(job)  # metrics.json may already be on disk before run_once returns
            run_id = live.name if live is not None else None
        if run_id:
            out[run_id] = out.get(run_id, 0) + 1
    return out


@app.post("/api/jobs")
async def create_jobs(body: JobIn):
    """Queue generic jobs (one per run). The scheduler places them on their lane (blender
    or cpu) by class; depends_on names job ids that must end ok first."""
    supported = job_types.supported_types()
    if body.type == "eval":
        return JSONResponse(status_code=400, content={
            "error": "queue evals via POST /api/runs or /api/batch",
            "supported_types": supported})
    if body.type == job_types.EVAL_RESUME:
        return JSONResponse(status_code=400, content={
            "error": "queue a resume via POST /api/runs/<run id>/resume",
            "supported_types": supported})
    jt = job_types.JOB_TYPES.get(body.type)
    if jt is None:
        return JSONResponse(status_code=400, content={
            "error": f"unknown job type '{body.type}'; supported: " + ", ".join(supported),
            "supported_types": supported})
    try:
        params = job_types.normalize_params(jt, body.params or {})
        if "record_metrics" in jt.params:
            params["record_metrics"] = True  # queued jobs run on the run's home runner: record there
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"error": str(exc)})
    if body.idempotency_key:
        prior = [j for j in (_find_job(i) for i in _JOB_REQUESTS.get(body.idempotency_key, [])) if j]
        if prior:
            return {"jobs": [_job_dict(j) for j in prior], "deduped": True}
    runs = (body.subject or {}).get("runs")
    if runs == "all" and jt.name in NO_ALL_RUNS_JOB_TYPES:
        return JSONResponse(status_code=400, content={
            "error": f"{jt.name} does not take runs \"all\": each probe is hours of GPU time; name the runs"})
    if runs == "all":
        root = runs_root().resolve()
        run_ids = [p.name for p in glb_optimize.discover_runs(root)
                   if p.parent == root and (p / "metrics.json").is_file()
                   and (not jt.only_ok_runs or _metrics_status(p) == "ok")]
    elif isinstance(runs, list) and runs and all(isinstance(r, str) for r in runs):
        run_ids = list(dict.fromkeys(runs))
        if jt.only_ok_runs:
            # Same rule as runs == "all": a job type that only works on status:ok runs refuses the rest by name.
            not_ok = [r for r in run_ids
                      if (d := _safe_run_dir(r)) is not None and (d / "metrics.json").is_file()
                      and _metrics_status(d) != "ok"]
            if not_ok:
                return JSONResponse(status_code=409, content={
                    "error": f"{jt.name} only runs on status:ok runs; not ok: " + ", ".join(not_ok),
                    "not_ok_runs": not_ok})
    else:
        return JSONResponse(status_code=400, content={
            "error": 'subject must be {"runs": [run ids]} or {"runs": "all"}'})
    job_class = body.job_class or jt.job_class
    if job_class not in ("post", "maintenance"):
        return JSONResponse(status_code=400, content={
            "error": "class must be post or maintenance (evals go through /api/runs)"})
    depends_on = list(dict.fromkeys(body.depends_on or []))
    unknown_deps = [d for d in depends_on if _find_job(d) is None]
    if unknown_deps:
        return JSONResponse(status_code=404, content={
            "error": "unknown job(s) in depends_on: " + ", ".join(unknown_deps),
            "unknown_jobs": unknown_deps})
    missing = await run_in_threadpool(job_types.missing_tools, jt)
    if missing:
        return JSONResponse(status_code=409, content={
            "error": f"runner cannot run {jt.name}: missing " + "; ".join(missing),
            "missing": missing})
    # Only finished runs (metrics.json), like run sync: never mutate an in-progress dir.
    unknown_runs = [r for r in run_ids
                    if (d := _safe_run_dir(r)) is None or not (d / "metrics.json").is_file()]
    if unknown_runs:
        return JSONResponse(status_code=404, content={
            "error": "unknown run(s): " + ", ".join(unknown_runs),
            "unknown_runs": unknown_runs})
    live = {j.key: j for j in [*_PENDING, *_running_jobs()] if j.key}
    created: list[Job] = []
    deduped = False
    for run_id in run_ids:
        key = _job_key(jt.name, run_id, params)
        if key in live:
            created.append(live[key])
            deduped = True
            continue
        job = Job(
            id=_next_job_id(), type=jt.name, subject={"run_id": run_id},
            params=params, job_class=job_class, key=key, run_id=run_id,
            enqueued_iso=datetime.now(timezone.utc).isoformat(),
            origin=(body.origin or "")[:64] or None, depends_on=depends_on or None)
        _PENDING.append(job)
        live[key] = job
        created.append(job)
    if body.idempotency_key:
        _JOB_REQUESTS[body.idempotency_key] = [j.id for j in created]
        while len(_JOB_REQUESTS) > _JOB_REQUESTS_CAP:
            _JOB_REQUESTS.pop(next(iter(_JOB_REQUESTS)))
    _persist_queue()
    _ensure_worker()
    return {"jobs": [{**_job_dict(j), "position": _queue_position(j)} for j in created],
            "deduped": deduped}


@app.get("/api/jobs")
def list_jobs(run_id: str | None = None, type: str | None = None,
              status: str | None = None):
    jobs = [*_running_jobs(), *_PENDING, *reversed(_DONE)]
    return [_job_dict(j) for j in jobs
            if (run_id is None or j.run_id == run_id)
            and (type is None or j.type == type)
            and (status is None or j.status == status)]


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = _find_job(job_id)
    if job is None:
        return JSONResponse(status_code=404, content={"error": f"unknown job: {job_id}"})
    return _job_dict(job)


@app.get("/api/splat-upgrade/{run_id}")
def get_splat_upgrade_plan(run_id: str, views: int | None = None, steps: int | None = None,
                           resolution: int | None = None, samples: int | None = None):
    """The "Increase fidelity" panel's read of one run on this runner: the finished splat's levers, the choices, the
    prefilled target (or the one asked for), what it would render and cost, and the last attempt. Queue it with
    POST /api/jobs type splat-upgrade."""
    from blenderbench.splat_upgrade import plan_upgrade
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not run_dir.is_dir():
        return JSONResponse(status_code=404, content={"error": f"unknown run: {run_id}"})
    params = {"views": views, "steps": steps, "resolution": resolution, "samples": samples}
    return plan_upgrade(run_dir, params, load_config(harness_config_path()))


@app.get("/api/splat-anchors/{run_id}")
def get_splat_anchors(run_id: str):
    """The views marked weak in the splat viewer (runs/<id>/splat/anchors.json), Blender world coordinates; the
    next Increase fidelity plans extra cameras around them."""
    from blenderbench import splat_anchors
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not run_dir.is_dir():
        return JSONResponse(status_code=404, content={"error": f"unknown run: {run_id}"})
    return {"run_id": run_id, "anchors": splat_anchors.load(run_dir), "max": splat_anchors.MAX_ANCHORS}


@app.post("/api/splat-anchors/{run_id}")
async def add_splat_anchor(run_id: str, request: Request):
    """Mark one view weak: {position, target, fov_deg, note?, id?} in Blender world coordinates."""
    from blenderbench import splat_anchors
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not run_dir.is_dir():
        return JSONResponse(status_code=404, content={"error": f"unknown run: {run_id}"})
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse(status_code=400, content={"error": "body must be JSON"})
    try:
        anchors = splat_anchors.add(run_dir, body)
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"error": str(exc)})
    except TimeoutError as exc:
        return JSONResponse(status_code=503, content={"error": str(exc)})
    return {"run_id": run_id, "anchors": anchors, "max": splat_anchors.MAX_ANCHORS}


@app.delete("/api/splat-anchors/{run_id}/{anchor_id}")
def delete_splat_anchor(run_id: str, anchor_id: str):
    from blenderbench import splat_anchors
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not run_dir.is_dir():
        return JSONResponse(status_code=404, content={"error": f"unknown run: {run_id}"})
    try:
        left = splat_anchors.remove(run_dir, anchor_id)
    except TimeoutError as exc:
        return JSONResponse(status_code=503, content={"error": str(exc)})
    if left is None:
        return JSONResponse(status_code=404, content={"error": f"unknown anchor: {anchor_id}"})
    return {"run_id": run_id, "anchors": left, "max": splat_anchors.MAX_ANCHORS}


@app.post("/api/splat-anchors/{run_id}/{anchor_id}/rearm")
def rearm_splat_anchor(run_id: str, anchor_id: str):
    """An upgrade marks the anchors it planned for as applied (kept, not planned again); this plans one again."""
    from blenderbench import splat_anchors
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not run_dir.is_dir():
        return JSONResponse(status_code=404, content={"error": f"unknown run: {run_id}"})
    out = splat_anchors.rearm(run_dir, anchor_id)
    if out is None:
        return JSONResponse(status_code=404, content={"error": f"unknown anchor: {anchor_id}"})
    return {"run_id": run_id, "anchors": out, "max": splat_anchors.MAX_ANCHORS}


_SHARE_PACKS = splat_share_pack.SharePacks()


def _share_run_dir(run_id: str) -> Path:
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not run_dir.is_dir():
        raise splat_share_pack.Refusal(404, f"unknown run: {run_id}")
    return run_dir


def _share_refusal(exc: "splat_share_pack.Refusal") -> JSONResponse:
    body = {"error": exc.message}
    if exc.code:
        body["code"] = exc.code
    return JSONResponse(status_code=exc.status, content=body, headers={"cache-control": "no-store"})


@app.get("/api/runs/{run_id}/splat-html")
def get_splat_html(run_id: str, max_mb: float | None = None):
    """The download button's read: ready (cached, with size/level), packing (with progress lines), failed, none, or
    unavailable (the run is here but has no finished splat). 404 = this runner does not hold the run."""
    try:
        run_dir = _share_run_dir(run_id)
    except splat_share_pack.Refusal as exc:
        return _share_refusal(exc)
    return JSONResponse(_SHARE_PACKS.status(run_dir, load_config(harness_config_path()), max_mb), headers={"cache-control": "no-store"})


@app.post("/api/runs/{run_id}/splat-html")
def post_splat_html(run_id: str, max_mb: float | None = None):
    """Pack the run's standalone splat HTML (CPU only) in the background, or answer ready when it is already cached.
    404 without a finished splat, 503 when splat-transform is not installed here."""
    try:
        view = _SHARE_PACKS.start(_share_run_dir(run_id), load_config(harness_config_path()), max_mb)
    except splat_share_pack.Refusal as exc:
        return _share_refusal(exc)
    return JSONResponse(view, status_code=200 if view["state"] == "ready" else 202, headers={"cache-control": "no-store"})


@app.get("/api/runs/{run_id}/splat-html/file")
def get_splat_html_file(run_id: str, max_mb: float | None = None):
    """The packed standalone HTML as a download named <task>__<model>__rN.html."""
    try:
        path, name = _SHARE_PACKS.file(_share_run_dir(run_id), load_config(harness_config_path()), max_mb)
    except splat_share_pack.Refusal as exc:
        return _share_refusal(exc)
    return FileResponse(str(path), media_type="text/html", filename=name, headers={"cache-control": "no-store"})


def _read_json_file(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _ftgs_job_info(run_id: str, job_type: str, out_rel) -> dict | JSONResponse:
    """What the run view's 4D blocks share: can this runner run the job on the run, what the on-demand ftgs tool would
    install, the queued / running job, and status.json + summary.json from its output folder."""
    from blenderbench import ftgs_tool
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not run_dir.is_dir() or not (run_dir / "metrics.json").is_file():
        return JSONResponse(status_code=404, content={"error": f"unknown run: {run_id}"})
    reason = None
    if not (run_dir / "scene.blend").is_file():
        reason = "this runner has no scene.blend for the run"
    elif _metrics_status(run_dir) != "ok":
        reason = "only status:ok runs can be used"
    jt = job_types.JOB_TYPES[job_type]
    out_dir = run_dir / out_rel
    tool = capabilities.tools_status().get("ftgs")
    prereqs = None   # the administrator-only part (CUDA toolkit, MSVC build tools); only while the venv is not installed
    if not (tool or {}).get("ok") and ftgs_tool.installed_info() is None:
        status_ = ftgs_tool.prereq_status()
        prereqs = {"ok": status_["ok"], "missing": status_["missing"], "command": status_["command"]}
    jobs_for_run = [j for j in [*_running_jobs(), *_PENDING, *reversed(_DONE)]
                    if j.type == job_type and (j.run_id or (j.subject or {}).get("run_id")) == run_id]
    manifest = capabilities.load_manifest(repo_root()).get("ftgs", {})
    return {
        "run_id": run_id,
        "eligible": reason is None,
        "reason": reason,
        "missing": job_types.missing_tools(jt),   # what would refuse a queued job (409): [] on a runner that can start it
        "tool": tool,
        "tool_note": manifest.get("install_estimate"),
        "prereqs": prereqs,
        "prereqs_note": manifest.get("prereqs_estimate"),
        "job": _job_dict(jobs_for_run[0]) if jobs_for_run else None,
        "status": _read_json_file(out_dir / "status.json"),
        "summary": _read_json_file(out_dir / "summary.json"),
        "defaults": {name: ps.default for name, ps in jt.params.items() if ps.default is not None},
    }


@app.get("/api/splat4d-probe/{run_id}")
def get_splat4d_probe(run_id: str):
    """The run view's "4D probe" block: can this runner probe the run, what the on-demand ftgs tool would install, the
    queued / running probe job, and the last result (runs/<id>/splat4d/probe/summary.json). Queue it with
    POST /api/jobs type splat-4d-probe."""
    from blenderbench import splat4d_probe as sp
    return _ftgs_job_info(run_id, "splat-4d-probe", sp.PROBE_REL)


@app.get("/api/splat4d/{run_id}")
def get_splat4d(run_id: str):
    """The run view's "4D splat" block: the probe's block plus the full job's own results (runs/<id>/splat4d/): the
    side-by-side videos and posters to watch, per-frame PSNR, the web export and the background splat, the probe's
    verdict on this run (S0), and the GPU-hour budget of the defaults. Queue it with POST /api/jobs type splat-4d."""
    from blenderbench import splat4d as s4, splat4d_probe as sp
    from blenderbench.capture import run_motion_verdict
    info = _ftgs_job_info(run_id, "splat-4d", s4.FULL_REL)
    if isinstance(info, JSONResponse):
        return info
    run_dir = _safe_run_dir(run_id)
    motion = run_motion_verdict(run_dir)
    if info["eligible"] and motion:
        info.update(eligible=False, reason=f"the capture found {motion.replace('-', ' ')}: nothing in the scene moves")
    out = run_dir / s4.FULL_REL
    base = f"runs/{run_id}/{s4.FULL_REL.as_posix()}/"
    files = {}
    for key, rel in (("orbit_video", "video/orbit_compare.mp4"), ("orbit_poster", "video/orbit_compare.poster.png"),
                     ("hero_video", "video/hero_compare.mp4"), ("hero_poster", "video/hero_compare.poster.png"),
                     ("sog", "fg.sog"), ("sog_meta", "fg.json")):
        if (out / rel).is_file():
            files[key] = base + rel
    frames = _read_json_file(out / "frames.json") or {}
    probe = _read_json_file(run_dir / sp.PROBE_REL / "summary.json") or {}
    defaults = s4.Splat4dParams.from_params(info["defaults"])
    capture = _read_json_file(run_dir / "renders" / "capture_result.json") or {}
    n_frames = capture.get("anim_frames_expected") if isinstance(capture.get("anim_frames_expected"), int) else None
    info.update(files=files, frames=frames.get("frames"), kinds=frames.get("kinds"), n_frames=n_frames,
                probe={k: probe.get(k) for k in ("verdict", "ms_per_step", "vram_peak_mb", "psnr_test", "psnr_blank",
                                                  "finished_at")} if probe else None,
                budget=s4.default_budget(defaults, n_frames or 72))
    return info


@app.get("/api/jobs/{job_id}/progress")
def get_job_progress(job_id: str):
    """What a running job is doing now (the same dict as the job's "progress"); null while it is not running
    or has not reported yet."""
    job = _find_job(job_id)
    if job is None:
        return JSONResponse(status_code=404, content={"error": f"unknown job: {job_id}"})
    return {"id": job.id, "type": job.type, "status": job.status, "progress": _job_progress(job)}


@app.get("/api/jobs/{job_id}/preview")
def get_job_preview(job_id: str, full: bool = False):
    """A small JPEG (longest side <= 480 px, or <= 2048 with ?full=1) of the running job's latest picture: a splat job's newest view or
    held-out render beside its ground truth, an eval's newest screenshot or render. 404 when there is none."""
    job = _find_job(job_id)
    if job is None or job.status != "running":
        return JSONResponse(status_code=404, content={"error": f"no preview for job: {job_id}"})
    if job.type in SPLAT_PROGRESS_TYPES:
        run_id = _job_run_id(job)
        paths = job_progress.splat_preview_paths(_safe_run_dir(run_id) if run_id else None)
    elif _is_eval(job):
        newest = job_progress.eval_preview_file(_live_run_dir(job))
        paths = [newest] if newest is not None else []
    else:
        paths = []
    side = job_progress.FULL_MAX_SIDE if full else job_progress.PREVIEW_MAX_SIDE
    jpeg = job_progress.render_preview(paths, side) if paths else None
    if jpeg is None:
        return JSONResponse(status_code=404, content={"error": f"no preview for job: {job_id}"})
    return Response(content=jpeg, media_type="image/jpeg", headers={"Cache-Control": "no-cache"})


@app.post("/api/runs/{run_id}/resume")
async def resume_run_job(run_id: str):
    """Queue the continuation of a budget-exhausted run (job type eval-resume): same conversation, same
    saved scene, the rest of the task's budget. It spends model money and uses the Blender lane, so it is
    queued, paused and key-checked like an eval. Only the runner holding the run can do it."""
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not (run_dir / "metrics.json").is_file():
        return JSONResponse(status_code=404, content={"error": f"unknown run: {run_id}"})
    origin = _synced_from(run_dir)
    if origin:
        return JSONResponse(status_code=409, content={
            "error": f"run {run_id} was made on runner '{origin}', so this console only holds a synced copy; "
                     "resume it on that runner", "runner": origin})
    live = [j for j in [*_PENDING, *_running_jobs()] if _job_run_id(j) == run_id]
    queued = next((j for j in live if j.type == job_types.EVAL_RESUME), None)
    if queued is not None:
        return {**_job_dict(queued), "position": _queue_position(queued), "deduped": True}
    if live:
        return JSONResponse(status_code=409, content={
            "error": f"run {run_id} has a job queued or running ({live[0].type}); resume it after that finishes"})
    try:
        metrics = _read_metrics(run_dir)
    except (OSError, ValueError):
        return JSONResponse(status_code=409, content={"error": "metrics.json unreadable"})
    task = _task_by_id(str(metrics.get("task")))
    if task is None:
        return JSONResponse(status_code=404, content={"error": f"unknown task: {metrics.get('task')}"})
    slug = normalize_slug(str(metrics.get("slug") or ""))
    contestant = load_contestants(contestants_path()).get(slug)
    if contestant is None:
        return JSONResponse(status_code=404, content={"error": f"unknown contestant: {metrics.get('slug')}"})
    key_error = _missing_key_error([contestant])
    if key_error is not None:
        return key_error
    spend_error = _spend_refusal([contestant])
    if spend_error is not None:
        return spend_error
    reason, _metrics, _remaining = resume_refusal(run_dir, task)
    if reason is not None:
        return JSONResponse(status_code=409, content={"error": reason, "resumable": False})
    job = Job(
        id=_next_job_id(), type=job_types.EVAL_RESUME, subject={"run_id": run_id},
        task=task.id, contestant=slug, mode=_run_mode(metrics), rep=_run_rep(metrics, run_id),
        job_class="eval", key=_job_key(job_types.EVAL_RESUME, run_id, {}), run_id=run_id,
        enqueued_iso=datetime.now(timezone.utc).isoformat())
    _PENDING.append(job)
    _persist_queue()
    _ensure_worker()
    return {**_job_dict(job), "position": _queue_position(job)}


@app.post("/api/runs")
async def launch_run(body: RunIn):
    """Enqueue a single (task x contestant) job and ensure the worker runs."""
    contestant_slug = normalize_slug(body.contestant)
    contestant = load_contestants(contestants_path()).get(contestant_slug)
    if contestant is None:
        return JSONResponse(
            status_code=404, content={"error": f"unknown contestant: {body.contestant}"}
        )
    key_error = _missing_key_error([contestant])
    if key_error is not None:
        return key_error
    spend_error = _spend_refusal([contestant])
    if spend_error is not None:
        return spend_error
    task_obj, task_error = _resolve_task_response(body.task)
    if task_error is not None:
        return task_error
    source_run = (body.source_run or "").strip() or None  # "" from a form means "newest finished run", not a pin
    if body.mode not in ("full", "oneshot", "3d"):
        return JSONResponse(
            status_code=400, content={"error": f"unknown mode: {body.mode}"}
        )
    if body.mode not in task_obj.modes:
        return JSONResponse(
            status_code=400,
            content={
                "error": f"task '{body.task}' does not support mode "
                         f"'{body.mode}' (supported: {', '.join(task_obj.modes)})"
            },
        )

    if source_run and not getattr(task_obj, "depends_on", None):
        return JSONResponse(status_code=400, content={
            "error": f"task '{body.task}' starts from nothing, so source_run does not apply"})
    refusal = run_refusal(task_obj, contestant, body.mode, tasks_dir(),
                          runs_root(), source_run_id=source_run)
    if refusal:
        return JSONResponse(status_code=400, content={"error": refusal})

    if body.dry_run:
        return _launch_plan(task_obj, contestant, body.mode, source_run)
    job = _enqueue(body.task, contestant_slug, body.mode, source_run_id=source_run)
    _persist_queue()
    _ensure_worker()
    drift = _drift_warning(task_obj)
    return {**_job_dict(job), "position": _queue_position(job), **({"warnings": [drift["message"]]} if drift else {})}


def _launch_plan(task, contestant, mode: str, source_run: str | None) -> dict:
    """What POST /api/runs would queue (dry_run): the prompt, the source run it would start from, the outputs."""
    outputs = outputs_for(task)
    source = None
    if getattr(task, "depends_on", None):
        up = find_upstream_run(runs_root(), task.depends_on, contestant.slug, source_run)
        source = None if up is None else {
            "run_id": up.run_id, "pinned": bool(source_run), "finished_at": up.finished_at or None,
            "mode": up.mode, "prompt_version": up.prompt_version}
    return {
        "dry_run": True, "queued": False,
        "task": task.id, "title": task.title, "contestant": contestant.slug, "mode": mode,
        "variant": getattr(task, "variant", None), "base_task": getattr(task, "base_task", None),
        "prompt": task.prompt_for_mode(mode), "prompt_version": task.prompt_version,
        "hint": getattr(task, "animate_hint", None),
        "source_run": source,
        "outputs": {"video": outputs.video, "glb": outputs.glb, "splat": outputs.splat, "splat4d": outputs.splat4d},
        "frames": task.anim_frames if task.has_animation else None, "fps": task.anim_fps if task.has_animation else None,
        "budget": {"tool_calls": task.budget_tool_calls, "wall_clock_min": task.budget_wall_clock_min},
        # A variant whose wording changed without a new prompt version (variant_drift); absent when all is well.
        **({"drift": drift} if (drift := _drift_warning(task)) else {}),
    }


def _upstream_first(task_ids: list[str]) -> list[str]:
    """Batch order with each chained task moved after its upstream task.

    Otherwise the requested order is kept; the serial queue then runs the
    upstream (e.g. robotic-arm) before the task that builds on its result.
    """
    ordered: list[str] = []
    seen: set[str] = set()

    def visit(task_id: str, chain: tuple[str, ...] = ()) -> None:
        if task_id in seen or task_id in chain:
            return
        task_obj = _find_task(task_id)
        upstream = getattr(task_obj, "depends_on", None)
        if upstream and upstream in task_ids:
            visit(upstream, chain + (task_id,))
        seen.add(task_id)
        ordered.append(task_id)

    for task_id in dict.fromkeys(task_ids):
        visit(task_id)
    return ordered


@app.post("/api/batch")
async def launch_batch(body: BatchIn):
    """Enqueue the cross product of contestants x tasks (contestant-major)."""
    if not body.tasks or not body.contestants:
        return JSONResponse(
            status_code=400,
            content={"error": "both tasks and contestants must be non-empty"},
        )
    registry = load_contestants(contestants_path())
    contestant_slugs = [normalize_slug(c) for c in body.contestants]
    unknown_contestants = [
        raw for raw, slug in zip(body.contestants, contestant_slugs)
        if slug not in registry
    ]
    task_errors = {t: err for t in body.tasks for err in [_resolve_task_response(t)[1]] if err is not None}
    unknown_tasks = list(task_errors)
    if unknown_tasks or unknown_contestants:
        reasons = {t: json.loads(err.body)["error"] for t, err in task_errors.items()}
        return JSONResponse(
            status_code=404 if all(e.status_code == 404 for e in task_errors.values()) else 400,
            content={
                "error": "unknown task(s) or contestant(s)",
                "unknown_tasks": unknown_tasks,
                "unknown_contestants": unknown_contestants,
                **({"task_errors": reasons} if reasons else {}),
            },
        )
    key_error = _missing_key_error(
        [registry[slug] for slug in dict.fromkeys(contestant_slugs)]
    )
    if key_error is not None:
        return key_error
    spend_error = _spend_refusal([registry[slug] for slug in dict.fromkeys(contestant_slugs)])
    if spend_error is not None:
        return spend_error
    if body.mode not in ("full", "oneshot", "3d"):
        return JSONResponse(
            status_code=400, content={"error": f"unknown mode: {body.mode}"}
        )

    successful = _successful_pairs() if body.skip_completed else set()
    active = _active_pairs() if body.skip_completed else set()
    # An upstream already pending/running from an earlier launch: not refused.
    queued_pairs = _active_pairs()
    task_ids = _upstream_first(body.tasks)
    jobs = []
    skipped = []
    for contestant in contestant_slugs:
        # Tasks of this batch that will run (or already ran) for this
        # contestant before its chained tasks; a dependent whose upstream is
        # among them is not refused for a missing upstream result yet.
        upstream_ready: set[str] = set()
        upstream_jobs: dict[str, str] = {}  # task -> job id queued in this batch
        for task in task_ids:
            triple = (task, contestant, body.mode)
            task_obj = _find_task(task)
            depends_on = getattr(task_obj, "depends_on", None)
            check_runs = (None if depends_on in upstream_ready or (
                depends_on, contestant, "full") in queued_pairs else runs_root())
            if task_obj is not None and body.mode not in task_obj.modes:
                skipped.append(
                    {"task": task, "contestant": contestant,
                     "reason": "unsupported"}
                )
            elif task_obj is not None and vision_error(
                    task_obj, registry[contestant]):
                # Reference-image task x non-vision model: skipped up front so
                # the queue never fails mid-run on it.
                skipped.append(
                    {"task": task, "contestant": contestant,
                     "reason": "no_vision"}
                )
            elif task_obj is not None and (detail := run_refusal(
                    task_obj, registry[contestant], body.mode, tasks_dir(),
                    check_runs)):
                # Missing / oversized / escaping input files: same up-front skip.
                skipped.append(
                    {"task": task, "contestant": contestant,
                     "reason": "invalid_inputs", "detail": detail}
                )
            elif triple in successful:
                upstream_ready.add(task)
                skipped.append(
                    {"task": task, "contestant": contestant, "reason": "successful"}
                )
            elif triple in active:
                upstream_ready.add(task)
                skipped.append(
                    {"task": task, "contestant": contestant, "reason": "active"}
                )
            else:
                upstream_ready.add(task)
                job = _enqueue(task, contestant, body.mode,
                               after_job=upstream_jobs.get(depends_on))
                upstream_jobs[task] = job.id
                jobs.append(job)
    if jobs:
        _persist_queue()
        _ensure_worker()
    return {
        "enqueued": len(jobs),
        "jobs": [_job_dict(j) for j in jobs],
        "skipped": skipped,
    }


def _done_shown(limit: int | None, since: str | None) -> list[Job]:
    """Finished jobs a queue read carries: all of them (no filter), else the newest `limit` plus every job
    enqueued at or after `since`. A poll used to carry all 50 (~2 KB each, ~97% of the answer)."""
    if limit is None and since is None:
        return list(_DONE)
    cutoff = None
    if since:
        try:
            cutoff = datetime.fromisoformat(since.replace("Z", "+00:00"))
            if cutoff.tzinfo is None:
                cutoff = cutoff.replace(tzinfo=timezone.utc)
        except ValueError:
            cutoff = None
    newest = set(map(id, _DONE[-limit:])) if limit else set()

    def recent(job: Job) -> bool:
        if cutoff is None or not job.enqueued_iso:
            return False
        try:
            enqueued = datetime.fromisoformat(job.enqueued_iso)
            if enqueued.tzinfo is None:
                enqueued = enqueued.replace(tzinfo=timezone.utc)
            return enqueued >= cutoff
        except ValueError:
            return False

    return [job for job in _DONE if id(job) in newest or recent(job)]


@app.get("/api/queue")
async def get_queue(done: int | None = Query(default=None, ge=0),
              done_since: str | None = None):
    # done / done_since trim the finished-jobs list (counts.done still counts all of them);
    # without either the answer is unchanged, so older callers (the runner agent) see no difference.
    # The scheduler thread frees the lane (_CURRENT) and only then pauses the queue, so the
    # pause is read FIRST: a snapshot that shows "paused" can never also show the job that
    # caused it as still running.
    paused = (
        {
            "reason": _PAUSED_REASON,
            "job_id": _PAUSED_JOB_ID,
            "paused_iso": _PAUSED_ISO,
            "kind": _PAUSED_KIND or "error",
            "after_current": _CURRENT is not None and _is_eval(_CURRENT),
            "scope": "eval",  # post and maintenance jobs keep running while paused
        }
        if _PAUSED_REASON is not None
        else None
    )
    # Snapshot membership and mutable job fields on the scheduler event loop, before
    # awaiting any progress or settings I/O. Otherwise an entire post job can move
    # pending -> running -> done between reading the lists and reading their counts.
    current_id = _CURRENT.id if _CURRENT else None
    running = _running_jobs()
    controls = {job.id: _control_of(job) for job in running}
    running_jobs = [replace(job) for job in running]
    pending_jobs = [replace(job) for job in _PENDING]
    done_jobs = [replace(job) for job in _done_shown(done, done_since)]
    counts = {
        "pending": len(pending_jobs),
        "done": len(_DONE),
        "running": len(running_jobs),
        "total": len(pending_jobs) + len(_DONE) + len(running_jobs),
        "by_class": _class_counts(),
    }

    def render():
        rows = []
        for job in running_jobs:
            row = _job_dict(job)
            # Controls are attached by identity to the original jobs, not their copies.
            control = controls[job.id]
            if control is not None and job.status == "running":
                row["cancellable"] = bool(control.cancellable)
            rows.append(row)
        return {
            "running": next((row for row in rows if row["id"] == current_id), None),
            "running_jobs": rows,
            "pending": [_job_dict(job) for job in pending_jobs],
            "done": [_job_dict(job) for job in done_jobs],
            "paused": paused,
            "quiet_hours": quiet_hours.status(),
            "counts": counts,
        }

    return await run_in_threadpool(render)


def _class_counts() -> dict:
    out = {c: {"pending": 0, "running": 0} for c in ("eval", "post", "maintenance")}
    for job in _PENDING:
        out.setdefault(job.job_class, {"pending": 0, "running": 0})["pending"] += 1
    for job in _running_jobs():
        out.setdefault(job.job_class, {"pending": 0, "running": 0})["running"] += 1
    return out


@app.post("/api/queue/clear")
async def clear_queue():  # async: _PENDING is only ever mutated on the event loop
    """Remove all PENDING jobs; never touches the running job."""
    removed = len(_PENDING)
    _PENDING.clear()
    _persist_queue()
    return {"removed": removed}


@app.delete("/api/queue/pending/{job_id}")
async def remove_pending_job(job_id: str):  # async: mutates _PENDING on the event loop
    """Remove one pending job without changing the active run or FIFO order."""
    if _CURRENT is not None and _CURRENT.id == job_id:
        return JSONResponse(
            status_code=409,
            content={"error": "the active job must be stopped, not removed"},
        )
    for index, job in enumerate(_PENDING):
        if job.id == job_id:
            removed = _PENDING.pop(index)
            for other in list(_PENDING):  # a removed prerequisite means: do not run these
                if job_id in (other.depends_on or []):
                    _PENDING.remove(other)
                    other.status = "skipped"
                    other.error = f"dependency {job_id} was removed from the queue; not run"
                    other.finished_iso = _now_iso()
                    _finish(other)
            _persist_queue()
            return {"removed": _job_dict(removed), "pending": len(_PENDING)}
    return JSONResponse(
        status_code=404,
        content={"error": f"pending job not found: {job_id}"},
    )


@app.post("/api/queue/cancel")
async def cancel_current_job(job_id: str | None = None):
    """Stop a running job's process tree without touching the pending queue.

    ?job_id= picks any running job (either lane); without it, the blender-lane job, which
    is what /api/queue reports as `running`."""
    if job_id is not None:
        job = next((j for j in _running_jobs() if j.id == job_id), None)
    else:
        job = _CURRENT
    control = _control_of(job) if job is not None else None
    if job is None or control is None or job.status != "running":
        return JSONResponse(
            status_code=409,
            content={"error": "no cancellable active job"},
        )
    if control.reason == OPERATOR_CANCEL:
        return {
            "job_id": job.id,
            "accepted": False,
            "reason": OPERATOR_CANCEL,
        }
    if not control.cancellable:
        return JSONResponse(
            status_code=409,
            content={"error": "no cancellable active job"},
        )

    accepted = await control.stop(OPERATOR_CANCEL)
    return {
        "job_id": job.id,
        "accepted": accepted,
        "reason": OPERATOR_CANCEL,
    }


class QuietHoursIn(BaseModel):
    windows: list[dict]


@app.get("/api/quiet-hours")
def get_quiet_hours():
    """Runner-local quiet windows for GPU jobs and whether one is active now."""
    return quiet_hours.status()


@app.put("/api/quiet-hours")
async def put_quiet_hours(body: QuietHoursIn):
    """Replace the windows. Takes effect at once for jobs not yet started; a running job finishes."""
    try:
        quiet_hours.save(body.windows)
    except quiet_hours.QuietHoursError as exc:
        return JSONResponse(status_code=400, content={"error": str(exc)})
    if _PENDING:
        _ensure_worker()
    return quiet_hours.status()


@app.post("/api/queue/resume")
async def resume_queue():
    """Clear a terminal pause and continue draining the preserved FIFO queue."""
    global _PAUSED_REASON, _PAUSED_JOB_ID, _PAUSED_ISO, _PAUSED_KIND
    was_paused = _PAUSED_REASON is not None
    _PAUSED_REASON = None
    _PAUSED_JOB_ID = None
    _PAUSED_ISO = None
    _PAUSED_KIND = None
    _persist_queue()
    if _PENDING:
        _ensure_worker()
    return {"resumed": was_paused, "pending": len(_PENDING)}


@app.post("/api/queue/pause")
async def pause_queue():
    """Pause eval dispatch; an active eval finishes normally. Post and maintenance jobs
    keep running (the pause only protects API spend)."""
    eval_running = _CURRENT is not None and _is_eval(_CURRENT)
    if _PAUSED_REASON is not None:
        return {
            "paused": False,
            "pending": len(_PENDING),
            "after_current": eval_running,
        }
    _pause_queue(
        reason=(
            "Paused by operator. The active run will finish before the queue stops."
            if eval_running else
            "Paused by operator."
        ),
        kind="manual",
    )
    _persist_queue()
    return {
        "paused": True,
        "pending": len(_PENDING),
        "after_current": eval_running,
    }


@app.get("/api/runs/current")
def current_run():
    """Backward-compatible single-run view mapping to the current job."""
    if _CURRENT is None:
        return {"status": "idle", "pending_count": len(_PENDING)}
    return {
        "status": _CURRENT.status,
        "run_id": _CURRENT.run_id,
        "task": _CURRENT.task,
        "contestant": _CURRENT.contestant,
        "error": _CURRENT.error,
        "pending_count": len(_PENDING),
    }


@app.get("/api/runs")
def list_runs():
    dirs = _iter_run_dirs()
    dirs.sort(key=lambda d: d.stat().st_mtime, reverse=True)
    published = _read_published_runs()
    pending = _pending_jobs_by_run()
    out = []
    for d in dirs:
        try:
            out.append(_run_summary(d, published, pending))
        except Exception:
            continue
    return out


@app.get("/api/system-prompt")
def get_system_prompt():
    try:
        prompt = load_system_prompt(tasks_dir())
    except Exception as exc:
        return JSONResponse(
            status_code=422,
            content={"error": f"invalid system prompt: {exc}"},
        )
    categories = [
        {"category": category, "id": item.id, "title": item.title,
         "version": item.version}
        for category, item in list_category_system_prompts(tasks_dir())
    ]
    return {"id": prompt.id, "title": prompt.title, "version": prompt.version,
            "categories": categories}


@app.get("/api/run-matrix")
def get_run_matrix():
    return {"cells": _run_matrix_cells()}


@app.get("/api/runs/{run_id}/files")
def list_run_files(run_id: str):
    """Full file manifest of one completed run, for controller pull sync.

    Only runs with metrics.json are pullable: an in-progress or torn run
    directory must never sync as if it were a finished result.
    """
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not (run_dir / "metrics.json").exists():
        return JSONResponse(
            status_code=404, content={"error": f"unknown run: {run_id}"}
        )
    pending = _pending_jobs_by_run().get(run_id, 0)
    if pending:
        # Not settled yet: a sync now would be redone after the post-steps finish.
        return JSONResponse(status_code=409, content={
            "error": f"run has {pending} pending job(s); sync it when they finish",
            "pending_jobs": pending})
    files = []
    total_bytes = 0
    for path in sorted(run_dir.rglob("*")):
        if not path.is_file():
            continue
        rel_parts = path.relative_to(run_dir).parts
        if (len(rel_parts) == 3 and rel_parts[0] == "renders"
                and (rel_parts[1] == "anim" or rel_parts[1].startswith("sweep_"))
                and rel_parts[2].startswith("frame_")):
            continue  # encode intermediates; the .webm is the artifact
        if not is_syncable("/".join(rel_parts)):
            continue  # splat/model.ply and training datasets stay on the runner
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
        size = path.stat().st_size
        total_bytes += size
        files.append({
            "path": path.relative_to(run_dir).as_posix(),
            "bytes": size,
            "sha256": digest.hexdigest(),
        })
    return {"run_id": run_id, "files": files, "total_bytes": total_bytes}


def _seed_refusal(request: Request) -> JSONResponse | None:
    """Seeding writes into runs/: only on a token-protected runner and only over its LAN TLS listener
    (the dev PC authenticates there with a seed ticket, or the runner token on the runner itself)."""
    if not _runner_token():
        return JSONResponse(status_code=403, content={"error": "seeding needs a token-protected runner"})
    if request.scope.get(lan_sync.LAN_TLS_SCOPE_KEY) is not True:
        return JSONResponse(status_code=403, content={"error": "seeding is only served on the LAN TLS listener"})
    return None


@app.get("/api/runs/{run_id}/seed-state")
def run_seed_state(run_id: str, request: Request, path: list[str] | None = Query(default=None)):
    """Which of the given files (?path=a&path=b) a seeded run already holds, with sizes and sha256."""
    refused = _seed_refusal(request)
    if refused is not None:
        return refused
    try:
        return run_seed.seed_state(runs_root(), run_id, path or [])
    except run_seed.SeedError as exc:
        return JSONResponse(status_code=exc.status, content={"error": exc.message})


@app.put("/api/runs/{run_id}/files/{file_path:path}")
async def seed_run_file(run_id: str, file_path: str, request: Request):
    """Seeding upload (runner-workhorse-011): one file of a run made elsewhere, so a post-process
    job (splat) can run here. Needs the runner token (a sync ticket never authorizes a write);
    atomic per file; a finished run is only ever matched, never overwritten."""
    refused = _seed_refusal(request)
    if refused is not None:
        return refused
    try:
        return await run_seed.receive_file(request, runs_root(), run_id, file_path)
    except run_seed.SeedError as exc:
        return JSONResponse(status_code=exc.status, content={"error": exc.message})


@app.put("/api/runs/{run_id}/publication")
def set_run_publication(run_id: str, body: PublicationIn):
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not (run_dir / "metrics.json").exists():
        return JSONResponse(
            status_code=404, content={"error": f"unknown run: {run_id}"}
        )
    try:
        metrics = _read_metrics(run_dir)
    except Exception:
        return JSONResponse(status_code=422, content={"error": "invalid metrics"})
    if body.published and metrics.get("status") != "ok":
        return JSONResponse(
            status_code=409,
            content={"error": "only successful runs can be published"},
        )
    with _PUBLICATION_LOCK:
        published = _read_published_runs()
        if body.published:
            published.add(run_id)
        else:
            published.discard(run_id)
        _write_published_runs(published)
    return {"run_id": run_id, "published": body.published}


class FleetSpendEntry(BaseModel):
    route: str = Field(min_length=1, max_length=40)
    key: str = Field(min_length=1, max_length=200)  # "default" | "name:<lowercased key name>"
    usd: float = Field(ge=0, allow_inf_nan=False)


class FleetSpendIn(BaseModel):
    month: str = Field(pattern=r"^\d{4}-\d{2}$")  # UTC calendar month the totals are for
    totals: list[FleetSpendEntry] = Field(max_length=200)


@app.post("/api/spend/fleet")
def post_spend_fleet(body: FleetSpendIn):
    """The Eval Lab's fleet-wide month spend per (route, key). A key is shared by every runner but this console
    only sees its own runs, so it enforces max(its own, these) while they are from the current month and under 24 h
    old. Same token rule as every other /api route; a push for another month is refused, not stored."""
    now = datetime.now(timezone.utc)
    if body.month != spend_cap.month_key(now):
        return JSONResponse(status_code=400, content={"error": f"fleet totals are for {body.month}, this month is {spend_cap.month_key(now)}"})
    spend_cap.save_fleet(_spend_fleet_path(), body.month, [e.model_dump() for e in body.totals], now)
    _spend_changed()
    return {"stored": len(body.totals), "month": body.month}


@app.get("/api/spend/fleet")
def get_spend_fleet():
    """What the last push said and whether it still counts (current month, under 24 h)."""
    data = spend_cap.read_fleet(_spend_fleet_path())
    active = spend_cap.load_fleet(_spend_fleet_path(), datetime.now(timezone.utc)) is not None
    return {"active": active, "pushed_at": (data or {}).get("pushed_at"), "month": (data or {}).get("month"),
            "totals": (data or {}).get("totals") or []}


@app.get("/api/spend/extra")
def spend_extra():
    """Spend that no longer shows in the run listing but was billed: archived runs and deleted ones (the ledger).
    Each run once, and none that this console still lists live. The Eval Lab adds these to its fleet spend, so
    the panel and the allowance count what the provider billed."""
    live = {row["run_id"] for row in _SPEND_INDEX.rows(_iter_run_dirs)}
    archived = [row for row in _ARCHIVE_SPEND_INDEX.rows(_iter_archived_run_dirs)
                if row["run_id"] not in live and spend_cap._finite(row.get("cost_usd"))]
    held = live | {row["run_id"] for row in archived}
    deleted = [row for row in spend_cap.read_ledger(_spend_ledger_path()) if row["run_id"] not in held]
    return {"archived": archived, "deleted": deleted}


@app.delete("/api/runs/{run_id}")
def delete_run(run_id: str):
    """Permanently remove one completed run and its publication entry."""
    run_dir = _safe_run_dir(run_id)
    if run_dir is None or not (run_dir / "metrics.json").exists():
        return JSONResponse(
            status_code=404, content={"error": f"unknown run: {run_id}"}
        )
    if any(j.run_id == run_id for j in _running_jobs()):
        return JSONResponse(
            status_code=409, content={"error": "cannot delete the running run"}
        )

    ledger_error = _record_deleted_spend({run_id: run_dir})
    if ledger_error:
        return JSONResponse(status_code=500, content={"error": ledger_error})
    try:
        shutil.rmtree(run_dir)
    except FileNotFoundError:
        return JSONResponse(
            status_code=404, content={"error": f"unknown run: {run_id}"}
        )
    except OSError as exc:
        return JSONResponse(
            status_code=500, content={"error": f"could not delete run: {exc}"}
        )

    with _PUBLICATION_LOCK:
        published = _read_published_runs()
        if run_id in published:
            published.discard(run_id)
            _write_published_runs(published)
    return {"run_id": run_id, "deleted": True}


@app.post("/api/runs/delete-batch")
def delete_runs_batch(body: BatchDeleteIn):
    """Delete up to 200 completed runs, reporting per-run failures."""
    run_ids = list(dict.fromkeys(body.run_ids))
    if not run_ids:
        return JSONResponse(status_code=400, content={"error": "run_ids must be non-empty"})
    if len(run_ids) > 200:
        return JSONResponse(status_code=400, content={"error": "at most 200 runs may be deleted at once"})

    deleted: list[str] = []
    errors: dict[str, str] = {}
    for run_id in run_ids:
        run_dir = _safe_run_dir(run_id)
        if run_dir is None or not (run_dir / "metrics.json").exists():
            errors[run_id] = "unknown run"
            continue
        if any(j.run_id == run_id for j in _running_jobs()):
            errors[run_id] = "cannot delete the running run"
            continue
        ledger_error = _record_deleted_spend({run_id: run_dir})
        if ledger_error:
            errors[run_id] = ledger_error
            continue
        try:
            shutil.rmtree(run_dir)
            deleted.append(run_id)
        except FileNotFoundError:
            errors[run_id] = "unknown run"
        except OSError as exc:
            errors[run_id] = f"could not delete run: {exc}"

    if deleted:
        with _PUBLICATION_LOCK:
            published = _read_published_runs()
            next_published = published.difference(deleted)
            if next_published != published:
                _write_published_runs(next_published)
    return {"deleted": deleted, "errors": errors}


@app.get("/api/runs/{run_id}")
def get_run(run_id: str):
    run_dir = _safe_run_dir(run_id)
    if run_dir is None:
        return JSONResponse(
            status_code=404, content={"error": f"unknown run: {run_id}"}
        )
    metrics_path = run_dir / "metrics.json"
    if not metrics_path.exists():
        return JSONResponse(
            status_code=404, content={"error": f"unknown run: {run_id}"}
        )
    metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
    metrics.setdefault("mode", _run_mode(metrics))
    metrics.setdefault("rep", _run_rep(metrics, run_id))
    stop = _run_stop(run_dir, metrics)
    for key in ("stop_reason", "model_time_s", "time_limit_s", "tool_call_limit"):
        if metrics.get(key) is None and stop[key] is not None:  # runs recorded before these existed
            metrics[key] = stop[key]
    if stop["resume_blocker"]:
        metrics["resume_blocker"] = stop["resume_blocker"]
    renders = run_dir / "renders"
    hero = None
    if (renders / "hero.png").exists():
        hero = f"/runs/{run_id}/renders/hero.png"
    turntable = [
        f"/runs/{run_id}/renders/{p.name}" for p in sorted(renders.glob("turn_*.png"))
    ] if renders.exists() else []
    glb = f"/runs/{run_id}/scene.glb" if (run_dir / "scene.glb").exists() else None
    glb_preview = (
        f"/runs/{run_id}/scene.preview.glb"
        if (run_dir / "scene.preview.glb").exists() else None
    )
    capture = metrics.get("capture") if isinstance(metrics.get("capture"), dict) else {}
    raw_video = capture.get("video")
    video_name = Path(raw_video).name if isinstance(raw_video, str) else ""
    video = (
        f"/runs/{run_id}/renders/{video_name}"
        if video_name and (renders / video_name).is_file()
        else None
    )
    # Orbit lives one level deeper (capture.orbit.video), distinct from the authored
    # animation above; same basename + on-disk gate. Keep `video` reserved for animation.
    orbit_meta = capture.get("orbit") if isinstance(capture.get("orbit"), dict) else {}
    raw_orbit = orbit_meta.get("video")
    orbit_name = Path(raw_orbit).name if isinstance(raw_orbit, str) else ""
    orbit_video = (
        f"/runs/{run_id}/renders/{orbit_name}"
        if orbit_name and (renders / orbit_name).is_file()
        else None
    )
    # The .mp4 twins (harness encode / `bench video-mp4`): listed only when present and non-empty, so the UI can say "not made yet".
    def _mp4_twin(webm_url: str | None) -> str | None:
        if not webm_url or not webm_url.endswith(".webm"):
            return None
        twin = renders / (Path(webm_url).stem + ".mp4")
        return webm_url[:-5] + ".mp4" if twin.is_file() and twin.stat().st_size > 0 else None

    return {
        "run_id": run_id,
        "published": run_id in _read_published_runs(),
        "metrics": metrics,
        "artifacts": {
            "hero": hero,
            "turntable": turntable,
            "glb": glb,
            "glb_preview": glb_preview,
            "video": video,
            "orbit_video": orbit_video,
            "video_mp4": _mp4_twin(video),
            "orbit_video_mp4": _mp4_twin(orbit_video),
        },
    }
