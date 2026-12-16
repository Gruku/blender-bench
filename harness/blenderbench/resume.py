# User intent: resume a run that stopped at its time/tool budget (status budget_exhausted in its
# transcript) instead of paying to redo it: rebuild the conversation from the transcript and continue
# it, with the remaining budget, in the run's own saved scene.
"""Resume a budget-exhausted raw-harness run.

A run that ran out of working time is saved and captured like any other, so metrics.json says
status "ok" with done_declared false; only the transcript's last event ({"type": "status",
"status": "budget_exhausted"}) tells it apart. This module rebuilds what the model saw:

- the last llm_call's request.messages (screenshots re-inflated from their content-addressed
  sidecars) plus that call's assistant turn, with its signed provider_content replayed verbatim;
- the tool results of the calls that did run, and a plain "not executed" answer for the calls
  the budget cut off (every tool call must be answered before the model can continue).

protocol.run_once(resume=...) then runs the normal raw loop on the rest of the budget and merges
the session into the run's metrics.
"""
import base64
import copy
import json
import os
import platform
import re
import shutil
import socket
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from .artifacts import SCREENSHOTS_PREFIX
from .glb_optimize import COMPANIONS, MANIFEST_NAME, invalidate_companions
from .modes import MODE_HARNESS
from .orbit_video import REPORT_NAME as ORBIT_REPORT_NAME
from .orbit_video import WORK_DIRNAME as ORBIT_WORK_DIRNAME
from .providers.base import ModelTurn, ToolCall
from .tasks import DEFAULT_WALL_CLOCK_MIN
from .runners.raw import (
    ResumeState,
    assistant_message,
    image_message,
    malformed_tool_message,
)
from .splat_contract import ATTEMPT_DIR, SPLAT_DIR
from .task_inputs import sniff_image

RESUMABLE_STATUS = "budget_exhausted"
# How the model loop of a FINISH session can end badly. Cancel, hang and crash always undo the attempt. A provider
# error keeps it only if the session already changed the scene (it made a tool call, and the scene was saved
# and captured); the run then keeps its own status and stays finishable.
ROLLBACK_STATUSES = ("cancelled", "hang", "crash")
SOFT_FAILURE_STATUSES = ("model_error",)
# A FINISH attempt is a transaction on the run dir (splat_contract.ATTEMPT_DIR): that directory exists from
# before the session's first event until it commits or is undone. It holds the attempt's record, copies of
# metrics.json and scene.blend, staging/ where the new scene and captured outputs are built, and old/ where
# the replaced outputs wait until the attempt is committed. See ResumeAttempt.
# Below this a resume would pay for the whole replayed history to get a few seconds of work.
MIN_RESUME_WALL_S = 120
TAIL_BYTES = 64 * 1024

_IMAGE_MARKER = re.compile(r"bb-image:(" + re.escape(SCREENSHOTS_PREFIX) + r"[0-9A-Za-z_.-]+)")


class ResumeError(ValueError):
    """The run cannot be resumed; the message says why, plainly."""


# --- reading the transcript ---------------------------------------------------------------

def _parse_ts(value) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value))
    except ValueError:
        return None


def _last_line(path: Path) -> bytes | None:
    """The last non-empty line of a file, read from its end (transcripts reach hundreds of MB
    and a status event is ~100 bytes). None when the last line is longer than TAIL_BYTES."""
    try:
        with path.open("rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - TAIL_BYTES))
            chunk = fh.read().rstrip(b"\r\n \t")
            newline = chunk.rfind(b"\n")
            if newline == -1 and size > TAIL_BYTES:
                return None
            return chunk[newline + 1:].strip() or None
    except OSError:
        return None


def last_transcript_event(run_path: Path) -> dict | None:
    line = _last_line(run_path / "transcript.jsonl")
    if line is None:
        return None
    try:
        event = json.loads(line)
    except ValueError:
        return None
    return event if isinstance(event, dict) else None


def last_transcript_status(run_path: Path) -> str | None:
    event = last_transcript_event(run_path)
    return event.get("status") if event and event.get("type") == "status" else None


def _first_event(run_path: Path) -> dict | None:
    try:
        with (run_path / "transcript.jsonl").open("r", encoding="utf-8") as fh:
            return json.loads(fh.readline())
    except (OSError, ValueError):
        return None


def model_time_seconds(run_path: Path, metrics: dict) -> float | None:
    """Working time the run has used: the model/tool loop only, which is what the task's
    wall-clock budget bounds (setup, capture and post-steps are not). metrics model_time_s
    when recorded, else the transcript's first-to-last timestamps (right for a run that was
    never resumed)."""
    recorded = metrics.get("model_time_s")
    if isinstance(recorded, (int, float)) and not isinstance(recorded, bool):
        return float(recorded)
    first, last = _first_event(run_path), last_transcript_event(run_path)
    start, end = _parse_ts((first or {}).get("ts")), _parse_ts((last or {}).get("ts"))
    return (end - start).total_seconds() if start and end else None


def has_model_calls(run_path: Path, max_lines: int = 40, max_bytes: int = 16 * 1024 * 1024) -> bool:
    """True when the transcript records full model calls (llm_call events), which a resume replays.
    The first call is written within the first few events, so only the head is read."""
    seen = 0
    try:
        with (run_path / "transcript.jsonl").open("rb") as fh:
            for _ in range(max_lines):
                line = fh.readline(max_bytes - seen + 1)
                seen += len(line)
                if not line or seen > max_bytes:
                    return False
                if b'"llm_call"' in line[:200]:
                    return True
    except OSError:
        return False
    return False


@dataclass
class TranscriptTail:
    last_call: dict          # the last llm_call event that has a response
    after: list[dict]        # the events written after it, in order


def scan_transcript(run_path: Path) -> TranscriptTail:
    """Stream the transcript keeping only the last answered model call and what followed it."""
    last_call: dict | None = None
    after: list[dict] = []
    try:
        with (run_path / "transcript.jsonl").open("r", encoding="utf-8") as fh:
            for line in fh:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue  # a torn final line from a killed writer
                if not isinstance(event, dict):
                    continue
                if event.get("type") == "llm_call":
                    if event.get("response") is not None:
                        last_call, after = event, []
                elif last_call is not None:
                    after.append(event)
    except OSError as exc:
        raise ResumeError(f"transcript unreadable: {exc}") from exc
    if last_call is None:
        raise ResumeError("the transcript holds no answered model call to continue from")
    return TranscriptTail(last_call, after)


# --- can this run be resumed, and with how much budget ------------------------------------

@dataclass(frozen=True)
class Remaining:
    wall_clock_s: float
    tool_calls: int
    loop_s_before: float
    tool_calls_before: int


def remaining_budget(task, loop_s: float | None, tool_calls: int | None) -> Remaining:
    used_s = float(loop_s or 0.0)
    used_calls = int(tool_calls or 0)
    return Remaining(
        wall_clock_s=task.budget_wall_clock_min * 60 - used_s,
        tool_calls=task.budget_tool_calls - used_calls,
        loop_s_before=used_s, tool_calls_before=used_calls)


# A run recorded before metrics carried its budget ran under this wall-clock default (the default
# became DEFAULT_WALL_CLOCK_MIN on 2026-11-30), unless its task set one explicitly.
LEGACY_WALL_CLOCK_MIN = 30
STOP_REASONS = ("done", "time", "tool_calls", "no_tool_calls", "error")


def recorded_limits(metrics: dict, task=None) -> tuple[int | None, int | None]:
    """(wall-clock minutes, tool calls) the run was held to: its own metrics when recorded, else
    the task's, with the legacy default for tasks that never set a time (an estimate)."""
    budget = metrics.get("budget")
    if isinstance(budget, dict) and isinstance(budget.get("wall_clock_min"), (int, float)):
        calls = budget.get("tool_calls")
        return int(budget["wall_clock_min"]), int(calls) if isinstance(calls, (int, float)) else None
    if task is None:
        return None, None
    minutes = task.budget_wall_clock_min
    return (LEGACY_WALL_CLOCK_MIN if minutes == DEFAULT_WALL_CLOCK_MIN else minutes), task.budget_tool_calls


def stop_info(run_path: Path, metrics: dict, task=None) -> dict:
    """Why the run's model loop ended and how much working time it used against its limit.

    Reads metrics stop_reason when recorded; for older runs derives it from the transcript's final
    status and the tool-call count (tool_calls at or over the limit, else time). Cheap: the transcript's
    last line only. All values are None for runs with no model loop (one-shot)."""
    empty = {"stop_reason": None, "model_time_s": None, "time_limit_s": None, "tool_call_limit": None}
    if _run_mode(metrics) == "oneshot":
        return empty
    minutes, calls = recorded_limits(metrics, task)
    reason = metrics.get("stop_reason")
    if reason not in STOP_REASONS:
        status = last_transcript_status(run_path)
        if status == RESUMABLE_STATUS:
            used = metrics.get("tool_calls")
            reason = "tool_calls" if calls and isinstance(used, int) and used >= calls else "time"
        elif metrics.get("done_declared"):
            reason = "done"
        elif metrics.get("status") not in (None, "ok") or status not in (None, "ok"):
            reason = "error"
        elif status == "ok":
            reason = "no_tool_calls"
        else:
            reason = None
    return {"stop_reason": reason, "model_time_s": model_time_seconds(run_path, metrics),
            "time_limit_s": minutes * 60 if minutes else None, "tool_call_limit": calls}


def _run_mode(metrics: dict) -> str:
    mode = metrics.get("mode")
    if mode in MODE_HARNESS:
        return mode
    return "oneshot" if metrics.get("harness") == "oneshot" else "full"


def resume_refusal(run_path: Path, task=None) -> tuple[str | None, dict | None, Remaining | None]:
    """(reason it cannot be resumed | None, its metrics, the remaining budget when a task is given).

    Cheap enough for a run listing: reads metrics.json and the transcript's last line only."""
    try:
        metrics = json.loads((run_path / "metrics.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "metrics.json missing or unreadable", None, None
    if not isinstance(metrics, dict):
        return "metrics.json is not a JSON object", None, None
    if isinstance(metrics.get("resume_blocked"), str) and metrics["resume_blocked"]:
        return metrics["resume_blocked"], metrics, None
    if has_open_attempt(run_path):
        return ("a FINISH attempt is in progress on this run (or was interrupted and is not undone yet); "
                "it is undone when the console restarts"), metrics, None
    if metrics.get("status") != "ok":
        return f"its status is {metrics.get('status')!r}, only a run that ended ok at its budget can be finished", metrics, None
    mode = _run_mode(metrics)
    if MODE_HARNESS[mode] != "raw" or metrics.get("harness") not in (None, "raw"):
        return f"only agentic raw-harness runs can be resumed, not harness {metrics.get('harness')!r}", metrics, None
    status = last_transcript_status(run_path)
    if status != RESUMABLE_STATUS:
        if metrics.get("done_declared"):
            why = "the model declared DONE"
        else:
            why = f"it ended {status!r}" if status else "its transcript has no final status"
        return f"not resumable: only a run that stopped at its budget can be resumed ({why})", metrics, None
    if not (run_path / "scene.blend").is_file():
        return "scene.blend is missing, so there is no scene to reopen", metrics, None
    if not has_model_calls(run_path):
        return ("its transcript predates model-call records, so the conversation cannot be replayed"
                " (the run can only be redone)"), metrics, None
    if task is None:
        return None, metrics, None
    remaining = remaining_budget(task, model_time_seconds(run_path, metrics), metrics.get("tool_calls"))
    if remaining.wall_clock_s < MIN_RESUME_WALL_S:
        return (f"no working time left: {remaining.loop_s_before / 60:.0f} of the task's "
                f"{task.budget_wall_clock_min} minutes are used"), metrics, remaining
    if remaining.tool_calls <= 0:
        return (f"no tool calls left: {remaining.tool_calls_before} of the task's "
                f"{task.budget_tool_calls} are used"), metrics, remaining
    return None, metrics, remaining


def is_resumable(run_path: Path, task=None) -> bool:
    return resume_refusal(run_path, task)[0] is None


# --- rebuilding the conversation ----------------------------------------------------------

def _sidecar_data_url(run_path: Path, ref: str, cache: dict[str, str]) -> str:
    if ref not in cache:
        try:
            data = (run_path / ref).read_bytes()
        except OSError as exc:
            raise ResumeError(f"screenshot sidecar missing: {ref} ({exc})") from exc
        info = sniff_image(data[:1 << 20])
        cache[ref] = f"data:{info[0] if info else 'image/png'};base64," + base64.b64encode(data).decode("ascii")
    return cache[ref]


def inflate_images(node, run_path: Path, cache: dict[str, str] | None = None):
    """Undo the transcript writer's extraction: put every bb-image:screenshots/<hash>.png marker
    back as the data URL the provider was sent."""
    cache = {} if cache is None else cache
    if isinstance(node, dict):
        return {k: inflate_images(v, run_path, cache) for k, v in node.items()}
    if isinstance(node, list):
        return [inflate_images(v, run_path, cache) for v in node]
    if isinstance(node, str) and "bb-image:" in node:
        return _IMAGE_MARKER.sub(lambda m: _sidecar_data_url(run_path, m.group(1), cache), node)
    return node


def _event_image_b64(event: dict, run_path: Path) -> str | None:
    if event.get("image_b64"):
        return event["image_b64"]
    ref = event.get("image_ref")
    if not ref:
        return None
    try:
        return base64.b64encode((run_path / ref).read_bytes()).decode("ascii")
    except OSError as exc:
        raise ResumeError(f"screenshot sidecar missing: {ref} ({exc})") from exc


def _minutes(seconds: float) -> str:
    return f"{max(seconds, 0) / 60:.0f}"


def resume_notice(remaining: Remaining) -> str:
    return (
        "The run reached its time limit and has been resumed with more time. Blender was "
        "restarted and the saved scene reopened, so Python state from earlier calls (imported "
        "modules, globals, open handles) is gone; files written to disk may still be there. "
        f"{_minutes(remaining.wall_clock_s)} minutes and {remaining.tool_calls} tool calls remain.")


def unexecuted_result(remaining: Remaining) -> str:
    return "This tool call was not executed. " + resume_notice(remaining) + (
        " Re-issue the call if you still want it.")


def _turn_from_record(response: dict) -> ModelTurn:
    return ModelTurn(
        text=response.get("text"),
        tool_calls=[ToolCall(id=tc["id"], name=tc["name"], arguments=tc.get("arguments"),
                             raw_arguments=tc.get("raw_arguments"), parse_error=tc.get("parse_error"))
                    for tc in response.get("tool_calls") or []],
        provider_content=response.get("provider_content"),
        finish_reason=response.get("finish_reason"))


def rebuild_history(run_path: Path, tail: TranscriptTail, remaining: Remaining,
                    vision: bool) -> tuple[list[dict], list[dict]]:
    """(messages ready for the next model call, the tool calls answered as not executed)."""
    cache: dict[str, str] = {}
    request = tail.last_call.get("request") or {}
    messages = inflate_images(copy.deepcopy(request.get("messages") or []), run_path, cache)
    if not messages:
        raise ResumeError("the last model call recorded no request messages")
    turn = _turn_from_record(tail.last_call["response"])
    results = {e.get("tool_call_id"): e for e in tail.after if e.get("type") == "tool_result"}
    malformed = {e.get("id"): e for e in tail.after if e.get("type") == "tool_call_malformed"}
    unexecuted: list[dict] = []
    if turn.tool_calls:
        messages.append(assistant_message(turn))
    for tc in turn.tool_calls:
        if tc.id in results:
            event = results[tc.id]
            messages.append({"role": "tool", "tool_call_id": tc.id, "content": event.get("text") or ""})
            image = _event_image_b64(event, run_path) if event.get("has_image", True) else None
            if image and vision:
                messages.append(image_message(image))
        elif tc.id in malformed:
            messages.append(malformed_tool_message(tc.id, malformed[tc.id].get("error")))
        else:
            messages.append({"role": "tool", "tool_call_id": tc.id,
                             "content": unexecuted_result(remaining)})
            unexecuted.append({"id": tc.id, "name": tc.name})
    if not unexecuted:
        # Nothing to carry the notice, so it is a message of its own (merged into the user turn).
        messages.append({"role": "user", "content": resume_notice(remaining)})
    return messages, unexecuted


# --- the resume context run_once consumes -------------------------------------------------

@dataclass
class ResumeContext:
    run_id: str
    run_path: Path
    mode: str
    rep: int
    previous: dict                       # the run's metrics.json before the resume
    state: ResumeState
    remaining: Remaining
    start_blend: Path | None             # the run's original start scene (crash recovery replays onto it)
    runner: str
    unexecuted: list[dict] = field(default_factory=list)
    # transcript.jsonl size before this session wrote anything: where a rolled-back attempt is cut off.
    transcript_size_before: int = 0
    attempt: "ResumeAttempt | None" = None      # the open transaction (resume_run sets it)

    @property
    def scene(self) -> Path:
        return self.run_path / "scene.blend"


def _file_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _cut_transcript(run_path: Path, size_before: int) -> Path | None:
    """Cut the transcript back to `size_before` bytes, keeping the removed events next to it as
    transcript.attempt-<time>.jsonl. Raises ResumeError if it is shorter than it was."""
    path = run_path / "transcript.jsonl"
    size = _file_size(path)
    if size < size_before:
        raise ResumeError("the transcript shrank during the attempt; it cannot be restored")
    kept = None
    if size > size_before:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S")
        kept = run_path / f"transcript.attempt-{stamp}.jsonl"
        with path.open("rb") as src, kept.open("wb") as dst:
            src.seek(size_before)
            shutil.copyfileobj(src, dst)
        with path.open("r+b") as fh:
            fh.truncate(size_before)
    return kept


def mark_finishable_again(run_path: Path, failed_status: str) -> None:
    """After a provider error ended a FINISH session (its scene was saved), the conversation is
    resumable from its last call again: the transcript's last status says so."""
    from .artifacts import TranscriptWriter
    writer = TranscriptWriter(run_path / "transcript.jsonl")
    try:
        writer.event("status", status=RESUMABLE_STATUS, done_declared=False,
                     after_failed_attempt=failed_status)
    finally:
        writer.close()


# --- the attempt transaction ------------------------------------------------------------

def attempt_dir(run_path: Path) -> Path:
    return Path(run_path) / ATTEMPT_DIR


def has_open_attempt(run_path: Path) -> bool:
    return attempt_dir(run_path).exists()


def restored_metrics(previous: dict, outcome: str, errors: list, stats: dict | None,
                     runner: str | None, provider_key: dict | None) -> dict:
    """The run's metrics after a FINISH attempt that was undone: exactly as before, plus what the attempt
    cost (the money is spent) and a resumed[] record of how it ended. Its tool calls, turns, tokens and time
    stay in that record only: the transcript no longer holds that work, so the run's budget does not pay for it."""
    metrics = dict(previous)
    recorded = stats is not None or outcome == "interrupted"
    stats = stats or {}
    if stats.get("turns"):  # no model call, nothing billed
        prior, new = previous.get("cost_usd"), stats.get("cost_usd")
        metrics["cost_usd"] = None if prior is None or new is None else prior + new
    if recorded:
        metrics["resumed"] = [*(previous.get("resumed") or []), {
            "at": datetime.now(timezone.utc).isoformat(),
            "previous_status": RESUMABLE_STATUS,
            "previous_duration_s": previous.get("duration_s"),
            "previous_cost_usd": previous.get("cost_usd"),
            "runner": runner,
            "provider_key": provider_key,
            "outcome": outcome,
            "rolled_back": True,
            "scene_changed": False,
            "cost_usd": stats.get("cost_usd"),
            "tool_calls": stats.get("tool_calls"),
            "turns": stats.get("turns"),
            "tokens_in": stats.get("tokens_in"),
            "tokens_out": stats.get("tokens_out"),
            "model_time_s": stats.get("loop_s"),
            "errors": [str(e)[:300] for e in errors[:3]],
        }]
    return metrics


def _write_json_atomic(path: Path, data: dict) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def process_start_time(pid: int) -> int | None:
    """When the process started (an opaque, comparable number), so a recycled pid is not mistaken for the
    owner. None when it cannot be read or the process is gone."""
    if pid <= 0:
        return None
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.restype = wintypes.HANDLE
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return None
        try:
            code = wintypes.DWORD()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)) or code.value != 259:  # STILL_ACTIVE
                return None
            created, exited, kernel, user = (wintypes.FILETIME() for _ in range(4))
            if not kernel32.GetProcessTimes(handle, ctypes.byref(created), ctypes.byref(exited),
                                            ctypes.byref(kernel), ctypes.byref(user)):
                return None
            return (created.dwHighDateTime << 32) | created.dwLowDateTime
        finally:
            kernel32.CloseHandle(handle)
    try:
        stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
        return int(stat.rsplit(")", 1)[1].split()[19])  # field 22: start time in clock ticks since boot
    except (OSError, ValueError, IndexError):
        try:
            os.kill(pid, 0)  # no /proc (macOS): liveness only
            return 0
        except OSError:
            return None


def owner_identity() -> dict:
    """Who is running this attempt: recorded in attempt.json so recovery never undoes a live one."""
    return {"pid": os.getpid(), "host": socket.gethostname(), "process_started": process_start_time(os.getpid())}


def owner_state(info: dict) -> str:
    """"alive" (its process still runs), "foreign" (another machine's: this one cannot tell) or "dead"."""
    host = info.get("host")
    if host and host != socket.gethostname():
        return "foreign"
    pid = info.get("pid")
    if not isinstance(pid, int):
        return "dead"
    started = process_start_time(pid)
    if started is None:
        return "dead"
    recorded = info.get("process_started")
    return "alive" if recorded in (None, started) else "dead"  # a different start time = a recycled pid


def derived_names() -> tuple[str, ...]:
    """Everything in a run dir that is derived from its scene (renders, exports, bakes, videos, splat)."""
    return (*_DERIVED_NAMES, *COMPANIONS, MANIFEST_NAME, MANIFEST_NAME + ".tmp")


def _remove(path: Path) -> None:
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path, ignore_errors=True)
    else:
        path.unlink(missing_ok=True)


def _move(src: Path, dst: Path) -> None:
    if dst.exists() and dst.is_dir():
        _remove(dst)  # os.replace cannot overwrite a directory
    os.replace(src, dst)


def _set_phase(directory: Path, phase: str) -> None:
    info_path = directory / "attempt.json"
    info = json.loads(info_path.read_text(encoding="utf-8"))
    info["phase"] = phase
    _write_json_atomic(info_path, info)


def _read_attempt(directory: Path) -> tuple[dict, dict] | None:
    try:
        return (json.loads((directory / "attempt.json").read_text(encoding="utf-8")),
                json.loads((directory / "metrics.json").read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return None


def finish_committed_attempt(run_path: Path) -> None:
    """The attempt was committed (its new metrics.json is on disk): drop what only an undo needed — the
    replaced outputs, the splat work dir of the old scene, the record."""
    directory = attempt_dir(run_path)
    if (directory / "old").exists():
        try:
            from .splat import work_dir  # the data-disk work root, when the runner has one
            shutil.rmtree(work_dir(run_path), ignore_errors=True)
        except Exception:  # noqa: BLE001 - housekeeping; the splat job re-derives from its signatures
            pass
    shutil.rmtree(directory, ignore_errors=True)


def restore_attempt(run_path: Path, outcome: str, errors: list | None = None, stats: dict | None = None,
                    runner: str | None = None, provider_key: dict | None = None) -> bool:
    """Undo an open FINISH attempt so the run is exactly as before it: transcript cut back, scene.blend put
    back (the model may have saved over it), the replaced outputs moved back from old/, metrics.json
    restored with the attempt recorded in resumed[]. Idempotent, so an interrupted restore can be run again.
    A committed attempt is finished instead (its new state stands). Returns False when nothing was undone."""
    run_path = Path(run_path)
    directory = attempt_dir(run_path)
    read = _read_attempt(directory)
    if read is None:
        # Died while the attempt was being set up: nothing of the run had been touched yet.
        shutil.rmtree(directory, ignore_errors=True)
        return False
    info, previous = read
    phase = info.get("phase")
    if phase == "committed":
        finish_committed_attempt(run_path)
        return False
    blocked = None
    try:
        _cut_transcript(run_path, int(info.get("transcript_size_before") or 0))
    except ResumeError as exc:
        blocked = f"a failed FINISH attempt could not be rolled back ({exc})"
    old = directory / "old"
    if phase in ("moving_old", "installing_new", "restoring_old") and old.is_dir():
        if phase == "installing_new":
            for name in derived_names():  # the new (or half-installed) outputs go; the old ones are in old/
                _remove(run_path / name)
        if phase != "restoring_old":
            # From here nothing is removed from the run dir any more: an interrupted move-back is finished
            # by moving whatever is still in old/, never by deleting what was already put back.
            _set_phase(directory, "restoring_old")
        for item in sorted(old.iterdir()):
            if (run_path / item.name).exists():
                continue
            _move(item, run_path / item.name)
    backup = directory / "scene.blend"
    if backup.is_file():
        os.replace(backup, run_path / "scene.blend")
    metrics = restored_metrics(previous, outcome, list(errors or []), stats,
                               runner or info.get("runner"), provider_key)
    if blocked:
        metrics["resume_blocked"] = blocked
    (run_path / "metrics.json").write_text(json.dumps(metrics, indent=2, ensure_ascii=False), encoding="utf-8")
    shutil.rmtree(directory, ignore_errors=True)
    return True


def recover_interrupted_attempts(runs_root: Path) -> list[str]:
    """Settle every FINISH attempt a dead process left behind (console startup): a committed one is cleaned
    up, any other is undone. An attempt whose process is still running, or that belongs to another machine,
    is left alone. Returns the ids of the runs whose attempt was undone."""
    restored = []
    try:
        candidates = [p for p in Path(runs_root).iterdir() if p.is_dir() and (p / ATTEMPT_DIR).exists()]
    except OSError:
        return restored
    for run_path in sorted(candidates):
        try:
            read = _read_attempt(attempt_dir(run_path))
            state = owner_state(read[0]) if read else "dead"
            if state != "dead":
                print(f"[resume] leaving the FINISH attempt on {run_path.name}: its owner is {state}")
                continue
            if restore_attempt(run_path, "interrupted"):
                restored.append(run_path.name)
        except Exception as exc:  # noqa: BLE001 - one broken run must not stop the others
            print(f"[resume] could not settle the interrupted FINISH attempt on {run_path.name}: {exc}")
    return restored


_DERIVED_NAMES = ("renders", "scene.glb", "lighting.json", "scene.preview.glb", "material-preview.json",
                  ORBIT_REPORT_NAME, ORBIT_WORK_DIRNAME, SPLAT_DIR)


class ResumeAttempt:
    """One FINISH session as a transaction on the run dir.

    begin() writes ATTEMPT_DIR (a second attempt on the same run, or an unrestored one, is refused), then the
    session builds its new scene and captured outputs in staging/ and leaves the run's own files alone.
    swap_in() moves the old outputs into old/ and the staged ones into place, recording its phase; commit()
    marks the attempt committed (call it right after the new metrics.json is written) and cleans up;
    abort() undoes it exactly (restore_attempt), from any phase. A crash anywhere leaves the run either as
    it was or as it became, never a mix: recovery undoes an attempt that is not committed and finishes one
    that is."""

    def __init__(self, ctx: "ResumeContext"):
        self.ctx = ctx
        self.dir = attempt_dir(ctx.run_path)
        self.open = False

    @property
    def staging(self):
        """Where the session saves the scene and captures into: has .path and .blend_path like a RunDir."""
        from types import SimpleNamespace
        root = self.dir / "staging"
        return SimpleNamespace(path=root, blend_path=root / "scene.blend")

    def begin(self) -> None:
        run_path = self.ctx.run_path
        try:
            self.dir.mkdir()
        except FileExistsError:
            raise ResumeError("a FINISH attempt is already running on this run, or an interrupted one has not "
                              "been restored yet (restart the console to undo an interrupted one)")
        try:
            (self.dir / "staging" / "renders").mkdir(parents=True)
            shutil.copy2(run_path / "metrics.json", self.dir / "metrics.json")
            if (run_path / "scene.blend").is_file():
                shutil.copy2(run_path / "scene.blend", self.dir / "scene.blend")
            self.ctx.transcript_size_before = _file_size(run_path / "transcript.jsonl")
            _write_json_atomic(self.dir / "attempt.json", {
                "started_at": datetime.now(timezone.utc).isoformat(),
                "transcript_size_before": self.ctx.transcript_size_before,
                "runner": self.ctx.runner,
                "phase": "running",
                **owner_identity(),
            })
        except BaseException:
            shutil.rmtree(self.dir, ignore_errors=True)
            raise
        self.open = True

    def _phase(self, phase: str) -> None:
        _set_phase(self.dir, phase)

    def swap_in(self) -> None:
        """The attempt changed the scene: move everything derived from the old scene into old/ (so an undo can
        put it back), then the staged scene and outputs into place. The post-steps and a new splat are made
        from scratch for the new scene."""
        run_path = self.ctx.run_path
        old = self.dir / "old"
        old.mkdir(exist_ok=True)
        self._phase("moving_old")
        for name in derived_names():
            if (run_path / name).exists():
                _move(run_path / name, old / name)
        self._phase("installing_new")
        for item in sorted((self.dir / "staging").iterdir()):
            _move(item, run_path / item.name)
        (run_path / "renders").mkdir(exist_ok=True)

    def commit(self) -> None:
        """The attempt is the run's new state and its metrics.json is written: mark it committed (atomically)
        and drop the transaction."""
        self._phase("committed")
        self.open = False
        finish_committed_attempt(self.ctx.run_path)

    def abort(self, outcome: str, errors: list | None = None, stats: dict | None = None,
              provider_key: dict | None = None) -> None:
        """Undo the attempt (restore_attempt) and record how it ended; stats None = it never ran a model call."""
        if not self.open:
            return
        self.open = False
        restore_attempt(self.ctx.run_path, outcome, errors, stats, self.ctx.runner, provider_key)


def prepare_resume(run_path: Path, task, contestant, runner: str | None = None) -> ResumeContext:
    """Validate the run and rebuild its conversation. Raises ResumeError with the reason."""
    run_path = Path(run_path)
    reason, metrics, remaining = resume_refusal(run_path, task)
    if reason is not None:
        raise ResumeError(reason)
    if metrics.get("task") != task.id:
        raise ResumeError(f"run is for task {metrics.get('task')!r}, not {task.id!r}")
    tail = scan_transcript(run_path)
    messages, unexecuted = rebuild_history(run_path, tail, remaining, contestant.vision)
    last_index = tail.last_call.get("call_index")
    event = {
        "previous_status": RESUMABLE_STATUS,
        "remaining_wall_clock_s": round(remaining.wall_clock_s, 1),
        "remaining_tool_calls": remaining.tool_calls,
        "model_time_s_before": round(remaining.loop_s_before, 1),
        "tool_calls_before": remaining.tool_calls_before,
        "unexecuted_tool_calls": unexecuted,
        "runner": runner or platform.node(),
    }
    start_blends = sorted((run_path / "start").glob("*.blend")) if (run_path / "start").is_dir() else []
    return ResumeContext(
        run_id=run_path.name, run_path=run_path, mode=_run_mode(metrics),
        rep=metrics.get("rep") if isinstance(metrics.get("rep"), int) else 1,
        previous=metrics, remaining=remaining, unexecuted=unexecuted,
        state=ResumeState(messages=messages,
                          last_call_index=last_index if isinstance(last_index, int) else 0,
                          event=event),
        start_blend=start_blends[0] if start_blends else None,
        runner=event["runner"], transcript_size_before=_file_size(run_path / "transcript.jsonl"))


# --- stale outputs and metrics ------------------------------------------------------------

def invalidate_derived_outputs(run_path: Path) -> None:
    """Drop everything derived from the scene as it was before the resume, so no stale render,
    GLB, bake, orbit video or splat is served for the new scene and the post-steps (and a new
    splat, see protocol.splat_chain_wanted) are made from scratch. The capture then writes the
    new renders, scene.glb and lighting.json."""
    for name in ("scene.glb", "lighting.json", "scene.preview.glb", "material-preview.json",
                 ORBIT_REPORT_NAME):
        (run_path / name).unlink(missing_ok=True)
    invalidate_companions(run_path)
    for name in ("renders", ORBIT_WORK_DIRNAME, SPLAT_DIR):
        shutil.rmtree(run_path / name, ignore_errors=True)
    (run_path / "renders").mkdir(exist_ok=True)
    try:
        from .splat import work_dir  # the data-disk work root, when the runner has one
        shutil.rmtree(work_dir(run_path), ignore_errors=True)
    except Exception:  # noqa: BLE001 - housekeeping; the splat job re-derives from its signatures
        pass


def _sum(prev, new):
    if new is None:
        return prev
    return new if prev is None else prev + new


def merge_resume_metrics(ctx: ResumeContext, session: dict, *, loop_s: float | None,
                         resumed_at: str | None = None, soft_failure: str | None = None,
                         scene_changed: bool = True) -> dict:
    """The run's metrics after a FINISH attempt that changed the scene: totals summed across both
    sessions, the outcome of the resumed one, and a "resumed" record so it is visible the run was continued.
    `soft_failure` (a provider error after the session's work was saved and captured) leaves the run's own
    outcome as it was, so it stays in voting and finishable; the error is in the record."""
    previous = ctx.previous
    merged = dict(previous)
    for key in ("turns", "tool_calls", "tokens_in", "tokens_out", "cached_tokens", "images_delivered",
                "failed_attempts_cost_usd"):
        merged[key] = _sum(previous.get(key), session.get(key))
    merged["duration_s"] = round(_sum(previous.get("duration_s"), session.get("duration_s")) or 0.0, 1)
    # A model call that reported no cost makes the total unknown for good (accumulate_cost).
    prior, new = previous.get("cost_usd"), session.get("cost_usd")
    merged["cost_usd"] = None if prior is None or new is None else prior + new
    if soft_failure is None:
        for key in ("status", "done_declared", "finished_at", "setup_failure", "stop_reason", "budget"):
            merged[key] = session.get(key)
    else:
        merged["finished_at"] = session.get("finished_at") or previous.get("finished_at")
    for key in ("blender_version", "mcp_addon_version", "mcp_server_version", "caching_enabled"):
        if session.get(key) is not None:
            merged[key] = session[key]
    merged["errors"] = [*(previous.get("errors") or []), *(session.get("errors") or [])]
    if session.get("capture") and scene_changed:
        merged["capture"] = session["capture"]
    merged["model_time_s"] = round(ctx.remaining.loop_s_before + (loop_s or 0.0), 1)
    merged["resumed"] = [*(previous.get("resumed") or []), {
        "at": resumed_at or datetime.now(timezone.utc).isoformat(),
        "previous_status": RESUMABLE_STATUS,
        "previous_duration_s": previous.get("duration_s"),
        "previous_cost_usd": previous.get("cost_usd"),
        "runner": ctx.runner,
        "provider_key": session.get("provider_key"),
        "outcome": soft_failure or session.get("status"),
        "rolled_back": False,
        "scene_changed": scene_changed,
        "cost_usd": session.get("cost_usd"),
        "tool_calls": session.get("tool_calls"),
        "turns": session.get("turns"),
        "model_time_s": round(loop_s, 1) if loop_s is not None else None,
        "errors": [str(e)[:300] for e in (session.get("errors") or [])[:3]],
    }]
    return merged
