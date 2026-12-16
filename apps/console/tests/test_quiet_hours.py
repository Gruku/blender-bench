"""User intent: prove quiet hours (runner-workhorse-014) hold GPU jobs out of local-time windows, handle
overnight windows and the runner's own timezone, and that the operator API reads/sets them.
"""
import time
from datetime import datetime, timedelta, timezone
from datetime import tzinfo

import pytest

import console.app as appmod
from console import quiet_hours as qh
from test_app import FIXTURE_METRICS, client, repo  # noqa: F401
from test_job_queue import _fake_type, _wait

FIXTURE_RUN = FIXTURE_METRICS["run_id"]


def at(hhmm, offset_h=2):
    h, m = map(int, hhmm.split(":"))
    return datetime(2026, 11, 25, h, m, tzinfo=timezone(timedelta(hours=offset_h)))


DAY = [{"start": "09:00", "end": "17:00"}]
NIGHT = [{"start": "22:00", "end": "07:00"}]


def test_window_edges_start_inclusive_end_exclusive():
    assert qh.active_until(at("08:59"), DAY) is None
    assert qh.active_until(at("09:00"), DAY) == at("17:00")
    assert qh.active_until(at("16:59"), DAY) == at("17:00")
    assert qh.active_until(at("17:00"), DAY) is None


def test_overnight_window_spans_midnight():
    assert qh.active_until(at("21:59"), NIGHT) is None
    assert qh.active_until(at("22:00"), NIGHT) == at("07:00") + timedelta(days=1)
    assert qh.active_until(at("23:30"), NIGHT) == at("07:00") + timedelta(days=1)
    assert qh.active_until(at("03:00"), NIGHT) == at("07:00")
    assert qh.active_until(at("07:00"), NIGHT) is None


def test_back_to_back_windows_report_the_final_end():
    ws = [{"start": "09:00", "end": "12:00"}, {"start": "12:00", "end": "14:00"}]
    assert qh.active_until(at("10:00"), ws) == at("14:00")


def test_uses_the_runner_local_offset_not_utc():
    # 23:00 at UTC+2 is 21:00 UTC: inside an overnight 22:00-07:00 window only by local clock.
    assert qh.active_until(at("23:00", 2), NIGHT) is not None
    assert qh.active_until(at("21:00", 0), NIGHT) is None


@pytest.mark.parametrize("bad", [
    "x", [1], [{"start": "9:00", "end": "10:00"}], [{"start": "24:00", "end": "10:00"}],
    [{"start": "10:00", "end": "10:00"}], [{"start": "10:00"}]])
def test_invalid_windows_rejected(bad):
    with pytest.raises(qh.QuietHoursError):
        qh.normalize(bad)


def test_only_gpu_types_are_gated():
    for t in ("splat", "splat-bench", "rerender", "material-preview", "orbit-video"):
        assert qh.gated(t)
    for t in ("eval", "optimize-glb", "strip-transcript"):
        assert not qh.gated(t)


def test_api_roundtrip_and_validation(client, repo):
    assert client.get("/api/quiet-hours").json()["windows"] == []
    got = client.put("/api/quiet-hours", json={"windows": NIGHT}).json()
    assert got["windows"] == NIGHT and "timezone" in got and "gated_job_types" in got
    assert client.get("/api/quiet-hours").json()["windows"] == NIGHT
    assert (repo / ".runner" / "quiet-hours.json").exists()
    assert client.get("/api/queue").json()["quiet_hours"]["windows"] == NIGHT
    bad = client.put("/api/quiet-hours", json={"windows": [{"start": "1", "end": "2"}]})
    assert bad.status_code == 400
    assert client.get("/api/quiet-hours").json()["windows"] == NIGHT  # unchanged


def test_scheduler_holds_gpu_job_in_window_and_runs_it_after(client, repo, monkeypatch):
    calls = _fake_type(monkeypatch, name="material-preview")
    cpu_calls = _fake_type(monkeypatch, name="optimize-glb")
    clock = {"now": at("23:00")}
    monkeypatch.setattr(qh, "local_now", lambda: clock["now"])
    client.put("/api/quiet-hours", json={"windows": NIGHT})
    gpu = client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}}).json()
    cpu = client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}}).json()
    assert _wait(lambda: bool(cpu_calls))
    pending = {j["id"]: j for j in client.get("/api/queue").json()["pending"]}
    gid = gpu["jobs"][0]["id"]
    assert gid in pending and "quiet hours until 07:00" in pending[gid]["blocked_reason"]
    assert not calls
    # window ends: the scheduler wakes (PUT wakes it) and the job starts.
    clock["now"] = at("07:00") + timedelta(days=1)
    client.put("/api/quiet-hours", json={"windows": NIGHT})
    assert _wait(lambda: bool(calls))


class Berlin2026(tzinfo):
    """CET/CEST for 2026 only (no tzdata on Windows): clocks go forward 02:00 -> 03:00 on 2026-03-29."""

    def utcoffset(self, dt):
        wall = dt.replace(tzinfo=None)
        return timedelta(hours=2 if wall >= datetime(2026, 3, 29, 3) else 1)

    def dst(self, dt):
        return self.utcoffset(dt) - timedelta(hours=1)

    def tzname(self, dt):
        return "CEST" if self.dst(dt) else "CET"


def test_window_end_follows_dst_change_between_now_and_end():
    berlin = Berlin2026()
    now = datetime(2026, 3, 28, 23, 0, tzinfo=berlin)
    end = qh.active_until(now, NIGHT)
    assert (end.hour, end.minute, end.utcoffset()) == (7, 0, timedelta(hours=2))  # now is +1
    assert end.astimezone(timezone.utc) - now.astimezone(timezone.utc) == timedelta(hours=7)  # 8 wall hours minus the skipped one


def test_system_local_end_keeps_the_wall_clock_time():
    now = qh.local_now()
    ws = [{"start": "00:00", "end": "23:59"}]
    end = qh.active_until(now, ws)
    assert (end.hour, end.minute) == (23, 59)  # resolved by the OS zone for that date


def test_timer_alone_wakes_the_scheduler_when_the_window_closes(client, repo, monkeypatch):
    # No PUT, no job finishing, nothing pokes the scheduler: only _quiet_wake_seconds' timeout can.
    calls = _fake_type(monkeypatch, name="material-preview")
    t0 = time.monotonic()
    start = at("06:59") + timedelta(seconds=57)  # window ends 07:00, ~3 s of real time away
    monkeypatch.setattr(qh, "local_now", lambda: start + timedelta(seconds=time.monotonic() - t0))
    client.put("/api/quiet-hours", json={"windows": NIGHT})
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    secs = appmod._quiet_wake_seconds()
    assert secs is not None and 1 < secs < 6
    time.sleep(0.5)
    assert not calls  # still inside the window
    assert _wait(lambda: bool(calls), timeout=10)
