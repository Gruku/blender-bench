"""User intent: let the operator keep a runner's GPU quiet during local-time windows (e.g. while someone
works at that PC): GPU job classes do not START inside a window, a running job finishes. One module owns
the windows, their validation, persistence (.runner/quiet-hours.json) and the scheduler gate (runner-workhorse-014).
"""
from __future__ import annotations

import json
import os
import re
import threading
from datetime import datetime, time, timedelta, tzinfo
from pathlib import Path

from .paths import runner_state_dir

# GPU-bound = Gaussian-splat work and the post jobs that render with Blender. Evals are bound by the model
# API (Blender only draws small viewport renders), so they keep running; cpu-lane and cheap maintenance too.
GPU_JOB_TYPES = frozenset({"splat", "splat-upgrade", "splat-bench", "splat-4d-probe", "splat-4d", "rerender", "material-preview", "orbit-video"})

_HHMM = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
_LOCK = threading.Lock()


class QuietHoursError(ValueError):
    pass


def settings_path() -> Path:
    return runner_state_dir() / "quiet-hours.json"


def gated(job_type: str) -> bool:
    return job_type in GPU_JOB_TYPES


def _t(text: str) -> time:
    m = _HHMM.match(text)
    return time(int(m.group(1)), int(m.group(2)))


def normalize(windows) -> list[dict]:
    """Validate a window list: [{"start": "HH:MM", "end": "HH:MM"}], start != end; end < start is an
    overnight window. Returns clean dicts; QuietHoursError otherwise."""
    if not isinstance(windows, list):
        raise QuietHoursError("windows must be a list")
    if len(windows) > 24:
        raise QuietHoursError("at most 24 windows")
    out = []
    for w in windows:
        if not isinstance(w, dict):
            raise QuietHoursError("each window is {start, end}")
        start, end = w.get("start"), w.get("end")
        if not (isinstance(start, str) and isinstance(end, str) and _HHMM.match(start) and _HHMM.match(end)):
            raise QuietHoursError("start and end must be HH:MM (24 h, runner local time)")
        if start == end:
            raise QuietHoursError("a window cannot start and end at the same time")
        out.append({"start": start, "end": end})
    return out


def load() -> list[dict]:
    try:
        return normalize(json.loads(settings_path().read_text(encoding="utf-8")).get("windows", []))
    except (OSError, ValueError, AttributeError):
        return []  # missing or damaged file: no quiet hours rather than a stuck queue


def save(windows) -> list[dict]:
    clean = normalize(windows)
    path = settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with _LOCK:
        tmp = path.with_name(path.name + f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps({"windows": clean}, indent=2), encoding="utf-8")
        os.replace(tmp, path)
    return clean


class _LocalTz(tzinfo):
    """The machine's own zone, frozen at its current offset. It marks "resolve wall times in the system
    zone": a window end on another date gets that date's offset (DST), not today's."""

    def __init__(self, offset: timedelta, name: str | None):
        self._offset, self._name = offset, name

    def utcoffset(self, dt):
        return self._offset

    def dst(self, dt):
        return timedelta(0)

    def tzname(self, dt):
        return self._name


def local_now() -> datetime:
    """Runner local time (the machine's own zone), tz-aware."""
    n = datetime.now().astimezone()
    return n.replace(tzinfo=_LocalTz(n.utcoffset(), n.tzname()))


def _wall(naive: datetime, like: datetime) -> datetime:
    """A wall-clock time in `like`'s zone, with the offset valid at that moment. A ZoneInfo or fixed
    zone attaches directly; the system zone (local_now) is resolved by the OS so a DST change
    between now and the window end is honoured."""
    if isinstance(like.tzinfo, _LocalTz):
        return naive.astimezone()  # naive = system local time
    return naive.replace(tzinfo=like.tzinfo)


def _contains(w: dict, at: time) -> bool:
    s, e = _t(w["start"]), _t(w["end"])
    return s <= at < e if s < e else (at >= s or at < e)


def active_until(now: datetime | None = None, windows: list[dict] | None = None) -> datetime | None:
    """End (local, tz-aware) of the quiet period containing `now`, following back-to-back windows;
    None when not in one. Works in wall-clock time and converts once at the end (DST-safe)."""
    now = now or local_now()
    windows = load() if windows is None else windows
    cur = now.replace(tzinfo=None)
    moved = False
    for _ in range(len(windows) + 1):
        hit = [w for w in windows if _contains(w, cur.time())]
        if not hit:
            break
        ends = []
        for w in hit:
            e = _t(w["end"])
            end = cur.replace(hour=e.hour, minute=e.minute, second=0, microsecond=0)
            if end <= cur:
                end += timedelta(days=1)
            ends.append(end)
        cur, moved = max(ends), True
    return _wall(cur, now) if moved else None


def blocks(job_type: str, now: datetime | None = None) -> datetime | None:
    """When a job of this type may not start now: the end of the quiet period, else None."""
    return active_until(now) if gated(job_type) else None


def status(now: datetime | None = None) -> dict:
    now = now or local_now()
    windows = load()
    until = active_until(now, windows)
    return {"windows": windows, "active": until is not None,
            "active_until": until.isoformat(timespec="minutes") if until else None,
            "now": now.isoformat(timespec="seconds"), "timezone": now.tzname(),
            "utc_offset_minutes": int(now.utcoffset().total_seconds() // 60),
            "gated_job_types": sorted(GPU_JOB_TYPES)}
