"""User intent: prove passive splatting (splat_backfill) only ever works when the console is idle, one splat at a
time, yields to anything a person queued, honours quiet hours / pause / missing tools, never loops on a failed run,
and that switching it off stops new jobs while a running one finishes.
"""
import asyncio
import json
import threading
from datetime import datetime, timedelta, timezone

import pytest

import console.app as appmod
from console import splat_backfill as sb
from test_app import FIXTURE_METRICS, client, repo  # noqa: F401
from test_job_queue import _fake_type, _pids, _process_type, _reset_memory, _wait
from test_app import _drain

FIXTURE_RUN = FIXTURE_METRICS["run_id"]


class Outputs:
    def __init__(self, gated=True):
        self.gates_vote_on_splat = gated


class World:
    """A fake queue and fake splat runner behind the Env seam."""

    def __init__(self, candidates):
        self.todo = list(candidates)  # run ids without a splat, in backfill order
        self.jobs = {}  # job id -> JobView
        self.other = []  # jobs a person queued (JobView)
        self.queued = []  # run ids queue_splat was called for
        self.quiet = None
        self.paused = False
        self.missing = []
        self.refuse = {}  # run id -> BackfillError text
        self.n = 0
        self.now = 0.0
        self.cancelled = []

    def env(self):
        return sb.Env(
            candidates=lambda: [sb.Candidate(r, True, 0) for r in self.todo],
            live_jobs=lambda: [j for j in [*self.jobs.values(), *self.other] if j.state in ("pending", "running")],
            find_job=lambda i: self.jobs.get(i),
            queue_splat=self.queue_splat, missing_tools=lambda: list(self.missing),
            quiet_until=lambda: self.quiet, paused=lambda: self.paused, clock=lambda: self.now,
            cancel_pending=self.cancel_pending)

    def cancel_pending(self, job_id):
        job = self.jobs.get(job_id)
        if job is None or job.state != "pending":
            return False
        del self.jobs[job_id]
        self.cancelled.append(job_id)
        return True

    async def queue_splat(self, run_id):
        if run_id in self.refuse:
            raise sb.BackfillError(self.refuse[run_id])
        self.n += 1
        job = sb.JobView(id=f"j{self.n}", type="splat", state="pending", run_id=run_id)
        self.jobs[job.id] = job
        self.queued.append(run_id)
        return job.id

    def finish(self, job_id, state="ok", error=None, splat_made=True):
        job = self.jobs[job_id]
        job.state, job.error = state, error
        if state == "ok" and splat_made:
            self.todo.remove(job.run_id)


@pytest.fixture(autouse=True)
def _state_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))


def make(world, enabled=True):
    return sb.Backfill(world.env(), enabled=enabled)


def test_off_by_default_and_queues_nothing():
    w = World(["a", "b"])
    bf = make(w, enabled=sb.load_enabled())
    asyncio.run(bf.tick())
    assert not bf.enabled and w.queued == []


def test_setting_is_persisted(tmp_path):
    assert sb.load_enabled() is False
    sb.save_enabled(True)
    assert sb.load_enabled() is True
    assert json.loads((tmp_path / ".runner" / "splat-backfill.json").read_text())["enabled"] is True
    (tmp_path / ".runner" / "splat-backfill.json").write_text("{broken", encoding="utf-8")
    assert sb.load_enabled() is False  # a damaged file means off


def test_one_at_a_time_then_the_next_after_it_finishes():
    async def go():
        w = World(["a", "b", "c"])
        bf = make(w)
        await bf.tick()
        await bf.tick()
        await bf.tick()
        assert w.queued == ["a"]  # a is still queued: nothing else is queued behind it
        w.jobs["j1"].state = "running"
        await bf.tick()
        assert w.queued == ["a"]
        w.finish("j1")
        await bf.tick()
        assert w.queued == ["a", "b"] and bf.done == ["a"]
        w.finish("j2")
        await bf.tick()
        w.finish("j3")
        await bf.tick()
        assert w.queued == ["a", "b", "c"] and bf.reason.startswith("nothing left")
        st = await bf.status()
        assert st["state"] == "done" and st["done_this_session"] == 3 and st["remaining"] == 0
    asyncio.run(go())


def test_waits_while_anything_else_is_queued_or_running():
    async def go():
        w = World(["a"])
        bf = make(w)
        w.other = [sb.JobView(id="e1", type="eval", state="pending")]
        await bf.tick()
        assert w.queued == [] and "1 other job" in bf.reason
        w.other = [sb.JobView(id="e1", type="eval", state="running"), sb.JobView(id="p", type="optimize-glb", state="pending")]
        await bf.tick()
        assert w.queued == [] and "2 other jobs" in bf.reason
        w.other = []
        await bf.tick()
        assert w.queued == ["a"]
    asyncio.run(go())


def test_a_job_a_person_queues_during_the_scan_goes_first():
    async def go():
        w = World(["a"])
        bf = make(w)
        real = w.env().candidates

        def scan():
            found = real()
            w.other = [sb.JobView(id="e1", type="eval", state="pending")]  # arrives while we scan
            return found
        bf.env.candidates = scan
        await bf.tick()
        assert w.queued == []
    asyncio.run(go())


def test_quiet_hours_pause_and_missing_tools_hold_it():
    async def go():
        w = World(["a"])
        bf = make(w)
        w.quiet = datetime(2026, 11, 30, 7, 0, tzinfo=timezone.utc)
        await bf.tick()
        assert w.queued == [] and bf.reason == "quiet hours until 07:00"
        w.quiet = None
        w.paused = True
        await bf.tick()
        assert w.queued == [] and "paused" in bf.reason
        w.paused = False
        w.missing = ["brush"]
        await bf.tick()
        assert w.queued == [] and "cannot make splats" in bf.reason and "brush" in bf.reason
        w.missing = []
        await bf.tick()
        assert w.queued == ["a"]
    asyncio.run(go())


def test_failed_run_is_skipped_for_the_session_and_listed():
    async def go():
        w = World(["bad", "good"])
        bf = make(w)
        await bf.tick()
        w.finish("j1", state="error", error="brush crashed", splat_made=False)
        await bf.tick()
        assert w.queued == ["bad", "good"]  # moved on to the next run
        w.finish("j2")
        await bf.tick()
        assert w.queued == ["bad", "good"]  # bad is not retried
        st = await bf.status()
        assert [(s["run_id"], s["reason"]) for s in st["skipped"]] == [("bad", "brush crashed")] and st["remaining"] == 0
        assert bf.clear_skipped() == 1
        await bf.tick()
        assert w.queued == ["bad", "good", "bad"]  # an explicit reset tries it again
    asyncio.run(go())


def test_job_ok_but_no_splat_appeared_does_not_loop():
    async def go():
        w = World(["a"])
        bf = make(w)
        await bf.tick()
        w.finish("j1", splat_made=False)
        await bf.tick()
        await bf.tick()
        assert w.queued == ["a"] and "no splat appeared" in bf.skipped["a"]
    asyncio.run(go())


def test_removed_job_and_refused_queue_are_skipped():
    async def go():
        w = World(["a", "b"])
        w.refuse = {"b": "runner cannot run splat"}
        bf = make(w)
        await bf.tick()
        del w.jobs["j1"]  # a person removed it from the pending list
        await bf.tick()
        assert "a" in bf.skipped and "removed" in bf.skipped["a"]
        assert w.queued == ["a"] and "b" in bf.skipped  # b was refused, not retried
    asyncio.run(go())


def test_switching_off_stops_new_jobs_but_the_running_one_finishes():
    async def go():
        w = World(["a", "b"])
        bf = make(w)
        await bf.tick()
        w.jobs["j1"].state = "running"
        bf.set_enabled(False)
        st = await bf.status()
        assert st["state"] == "making" and st["finishing_after_off"] is True
        w.finish("j1")
        await bf.tick()
        assert w.queued == ["a"] and bf.done == ["a"]
        st = await bf.status()
        assert st["state"] == "off" and st["making"] is None and st["remaining"] == 1
    asyncio.run(go())


def test_concurrent_ticks_queue_one_job():
    async def go():
        w = World(["a", "b"])
        bf = make(w)
        await asyncio.gather(bf.tick(), bf.tick(), bf.tick())
        assert w.queued == ["a"]
    asyncio.run(go())


# --- the scan: what counts as a candidate, and the order ---------------------------------------------


def _run(root, name, status="ok", scene=True, task="t"):
    d = root / name
    d.mkdir(parents=True)
    (d / "metrics.json").write_text(json.dumps({"status": status, "task": task}), encoding="utf-8")
    if scene:
        (d / "scene.blend").write_bytes(b"x")
    return d


def test_scan_filters_and_orders(tmp_path):
    root = tmp_path / "runs"
    _run(root, "scene-old__m__r1__20260101-000000", task="scene")
    _run(root, "scene-new__m__r1__20260301-000000", task="scene")
    _run(root, "glb-new__m__r1__20260401-000000", task="glb")
    _run(root, "failed__m__r1__20260501-000000", status="error", task="scene")
    _run(root, "noscene__m__r1__20260502-000000", scene=False, task="scene")
    _run(root, "unknown-task__m__r1__20260503-000000", task="gone")
    _run(root, "elsewhere__m__r1__20260504-000000", task="scene")
    _run(root, "variant__m__r1__20260507-000000", task="scene~animate")
    _run(root, "queued__m__r1__20260505-000000", task="scene")
    _run(root, "has-splat__m__r1__20260506-000000", task="scene")
    (root / "_archive").mkdir()
    outputs = {"scene": Outputs(True), "glb": Outputs(False), "scene~animate": Outputs(True)}  # a resolver may know a variant
    found = sb.scan_candidates(
        root, lambda d, task: outputs.get(task),
        lambda d, o: d.name != "has-splat__m__r1__20260506-000000",
        lambda d: "renderbox" if d.name.startswith("elsewhere") else None,
        {"queued__m__r1__20260505-000000"})
    assert [c.run_id for c in found] == [
        "scene-new__m__r1__20260301-000000",  # vote-gated first, newest first
        "scene-old__m__r1__20260101-000000",
        "glb-new__m__r1__20260401-000000",  # then the glb task (not vote-gated)
    ]


# --- inside the console ----------------------------------------------------------------------------


def _splat_run_dir(repo):
    d = repo / "runs" / FIXTURE_RUN
    (d / "scene.blend").write_bytes(b"blend")
    return d


def test_api_switch_on_queues_a_backfill_splat_and_off_persists(client, repo, monkeypatch):
    run_dir = _splat_run_dir(repo)

    def make_splat(d, params):
        (d / "splat").mkdir(exist_ok=True)
        (d / "splat" / "status.json").write_text(json.dumps({"stage": "done"}), encoding="utf-8")
        return {"status": "ok"}

    calls = _fake_type(monkeypatch, name="splat", run=make_splat)
    st = client.get("/api/splat-backfill").json()
    assert st["enabled"] is False and st["state"] == "off" and st["remaining"] == 1 and st["next_run"] == FIXTURE_RUN
    assert calls == []
    on = client.post("/api/splat-backfill", json={"enabled": True}).json()
    assert on["enabled"] is True
    assert (repo / ".runner" / "splat-backfill.json").exists() and sb.load_enabled() is True
    assert _wait(lambda: calls == [FIXTURE_RUN])
    jobs = client.get("/api/jobs", params={"type": "splat"}).json()
    assert len(jobs) == 1 and jobs[0]["origin"] == "backfill" and jobs[0]["class"] == "maintenance"
    assert _wait(lambda: (run_dir / "splat" / "status.json").exists())
    assert _wait(lambda: client.get("/api/jobs", params={"type": "splat"}).json()[0]["status"] == "ok")
    client.post("/api/splat-backfill", json={})  # a look: the loop would do it within seconds
    final = client.get("/api/splat-backfill").json()
    assert final["done_this_session"] == 1 and final["remaining"] == 0 and final["state"] == "done"
    assert calls == [FIXTURE_RUN]  # nothing queued twice
    off = client.post("/api/splat-backfill", json={"enabled": False}).json()
    assert off["enabled"] is False and sb.load_enabled() is False


def test_api_waits_while_a_person_job_is_queued(client, repo, monkeypatch):
    _splat_run_dir(repo)
    import threading
    gate = threading.Event()
    _fake_type(monkeypatch, name="splat", run=lambda d, p: {"status": "ok"})
    _fake_type(monkeypatch, name="optimize-glb", run=lambda d, p: (gate.wait(10), {"status": "ok"})[1])
    client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}})
    assert _wait(lambda: appmod._running_jobs())
    on = client.post("/api/splat-backfill", json={"enabled": True}).json()
    assert on["state"] == "waiting" and "other job" in on["reason"]
    assert client.get("/api/jobs", params={"type": "splat"}).json() == []
    gate.set()


def test_api_quiet_hours_hold_it(client, repo, monkeypatch):
    _splat_run_dir(repo)
    _fake_type(monkeypatch, name="splat")
    end = datetime.now(timezone.utc) + timedelta(hours=1)
    monkeypatch.setattr(appmod.quiet_hours, "blocks", lambda t, now=None: end if t == "splat" else None)
    on = client.post("/api/splat-backfill", json={"enabled": True}).json()
    assert on["state"] == "waiting" and "quiet hours until" in on["reason"]
    assert client.get("/api/jobs", params={"type": "splat"}).json() == []


def test_api_reports_missing_splat_tools(client, repo, monkeypatch):
    _splat_run_dir(repo)
    import dataclasses
    from console import job_types
    monkeypatch.setitem(job_types.JOB_TYPES, "splat",
                        dataclasses.replace(job_types.JOB_TYPES["splat"], missing=lambda: ["brush"], command=None))
    on = client.post("/api/splat-backfill", json={"enabled": True}).json()
    assert on["state"] == "waiting" and "brush" in on["reason"]
    assert client.get("/api/jobs", params={"type": "splat"}).json() == []


# --- restart: the skip list survives, a restored job is ours again ---------------------------------------------


def test_skipped_runs_survive_a_restart_and_clear_skipped_forgets_them(tmp_path):
    async def go():
        w = World(["bad", "good"])
        bf = make(w)
        await bf.tick()
        w.finish("j1", state="error", error="brush crashed", splat_made=False)
        await bf.tick()
        saved = json.loads((tmp_path / ".runner" / "splat-backfill.json").read_text(encoding="utf-8"))
        assert saved["skipped"][0]["run_id"] == "bad" and saved["skipped"][0]["reason"] == "brush crashed"
        assert saved["skipped"][0]["at"].startswith("20")

        w2 = World(["bad", "good"])  # a new console process: nothing in memory, the file is all it has
        bf2 = sb.Backfill.load(w2.env())
        assert bf2.skipped == {"bad": "brush crashed"} and bf2.enabled is False
        bf2.set_enabled(True)
        await bf2.tick()
        assert w2.queued == ["good"]  # the broken run is not retried
        st = await bf2.status()
        assert st["skipped"][0]["run_id"] == "bad" and st["skipped"][0]["at"]

        assert bf2.clear_skipped() == 1
        assert json.loads((tmp_path / ".runner" / "splat-backfill.json").read_text(encoding="utf-8"))["skipped"] == []
        assert sb.Backfill.load(w2.env()).skipped == {}
        assert sb.load_enabled() is True  # clearing the list leaves the switch alone
    asyncio.run(go())


def test_a_restored_backfill_job_is_adopted_and_a_failure_skips_the_run():
    async def go():
        w = World(["a", "b"])
        w.jobs["j9"] = sb.JobView(id="j9", type="splat", state="pending", run_id="a")
        bf = make(w)
        bf.adopt("j9", "a")
        await bf.tick()
        assert w.queued == []  # waits for its own restored job, queues nothing beside it
        st = await bf.status()
        assert st["making"] == {"job_id": "j9", "run_id": "a", "state": "pending"}
        w.jobs["j9"].state, w.jobs["j9"].error = "error", "boom"
        await bf.tick()
        assert "a" in bf.skipped and w.queued == ["b"]
    asyncio.run(go())


# --- switching off ---------------------------------------------------------------------------------------


def test_off_takes_a_not_yet_started_job_back_out_but_lets_a_running_one_finish():
    async def go():
        w = World(["a", "b"])
        bf = make(w)
        await bf.tick()
        bf.set_enabled(False)  # j1 is still pending
        assert w.cancelled == ["j1"] and bf.job_id is None and "a" not in bf.skipped
        st = await bf.status(refresh=True)
        assert st["making"] is None and st["state"] == "off" and st["remaining"] == 2  # a is a candidate again
        bf.set_enabled(True)
        await bf.tick()
        assert w.queued == ["a", "a"]
        w.jobs["j2"].state = "running"
        bf.set_enabled(False)
        assert w.cancelled == ["j1"] and bf.job_id == "j2"  # running: untouched
    asyncio.run(go())


# --- inside the console: ranking, preemption, owners ----------------------------------------------------------


def _job(job_id, run, origin, job_class="maintenance", type_="splat"):
    return appmod.Job(id=job_id, type=type_, subject={"run_id": run}, job_class=job_class, origin=origin, run_id=run,
                      enqueued_iso="2026-11-30T00:00:00+00:00")


def test_backfill_ranks_below_every_person_queued_job_maintenance_included(client):
    _reset_memory()
    backfill = _job("j1", "run-a", "backfill")
    person_splat = _job("j2", "run-b", "eval-lab")
    person_maint = _job("j3", "run-c", None, type_="camera-sidecar")
    person_post = _job("j4", "run-d", None, job_class="post", type_="material-preview")
    assert appmod._rank(backfill) > max(appmod._rank(j) for j in (person_splat, person_maint, person_post))
    appmod._PENDING[:] = [backfill, person_splat]  # backfill queued first
    assert appmod._pick("blender") is person_splat
    appmod._PENDING[:] = [backfill, person_maint]
    assert appmod._pick("blender") is person_maint
    appmod._PENDING[:] = [backfill]
    assert appmod._pick("blender") is backfill  # alone, it runs
    _reset_memory()


def test_a_person_queued_job_preempts_a_running_backfill_splat_and_goes_first(client, repo, monkeypatch, tmp_path):
    starts = _process_type(monkeypatch, tmp_path, "splat", sleeps=[60, 0.2])
    order = []
    _fake_type(monkeypatch, name="material-preview", run=lambda d, p: order.append("post") or {"status": "ok"})
    seen = []  # the pending order each time the journal is written after the requeue
    real_persist = appmod._persist_queue

    def spy():
        if any(j.origin == "backfill" and j.preemptions for j in appmod._PENDING):
            seen.append([j.type for j in appmod._PENDING])
        return real_persist()

    monkeypatch.setattr(appmod, "_persist_queue", spy)
    bf = client.post("/api/jobs", json={"type": "splat", "subject": {"runs": [FIXTURE_RUN]}, "origin": "backfill"}).json()["jobs"][0]
    _pids(starts)  # the backfill splat is running
    assert appmod._CURRENT is not None and appmod._CURRENT.id == bf["id"]
    # The post job is on the SAME run (so it could not start beside the splat) and it is not a maintenance job.
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    assert _wait(lambda: order == ["post"], 10), "the person-queued job must not wait for the whole splat"
    q = _drain(client, timeout=20)
    assert [j["type"] for j in q["done"]] == ["material-preview", "splat"]
    rerun = q["done"][1]
    assert rerun["id"] == bf["id"] and rerun["status"] == "ok" and rerun["preemptions"] == 1
    assert len(starts) == 2  # requeued from scratch (its stages resume), after the person's job
    assert seen and seen[0] == ["material-preview", "splat"]  # back at the END of the pending list, not ahead of it


def test_a_person_queued_splat_is_not_preempted_by_a_later_post_job(client, repo, monkeypatch, tmp_path):
    starts = _process_type(monkeypatch, tmp_path, "splat", sleeps=[1.5])
    _fake_type(monkeypatch, name="material-preview", run=lambda d, p: {"status": "ok"})
    mine = client.post("/api/jobs", json={"type": "splat", "subject": {"runs": [FIXTURE_RUN]}, "origin": "eval-lab"}).json()["jobs"][0]
    _pids(starts)
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    q = _drain(client, timeout=20)
    assert [j["type"] for j in q["done"]] == ["splat", "material-preview"]
    assert q["done"][0]["id"] == mine["id"] and q["done"][0]["preemptions"] == 0 and len(starts) == 1


def test_a_backfill_job_waiting_does_not_preempt_or_block_itself(client, repo, monkeypatch):
    # Only person-queued work counts as "waiting": two backfill jobs never preempt each other.
    _reset_memory()
    running = _job("j1", FIXTURE_RUN, "backfill")
    other = _job("j2", "run-z", "backfill")
    appmod._PENDING[:] = [other]
    assert appmod._person_waiting() is False
    appmod._PENDING[:] = [other, _job("j3", "run-y", None, job_class="post", type_="material-preview")]
    assert appmod._person_waiting() is True
    assert running  # (only used to show the shape of a running one)
    _reset_memory()


def test_cancel_pending_removes_only_a_queued_backfill_job(client):
    _reset_memory()
    mine, theirs = _job("j1", "run-a", "backfill"), _job("j2", "run-b", "eval-lab")
    appmod._PENDING[:] = [mine, theirs]
    assert appmod._backfill_cancel_pending("j2") is False  # a person's job is never touched
    assert appmod._backfill_cancel_pending("j1") is True
    assert appmod._PENDING == [theirs]
    _reset_memory()


def test_a_restored_backfill_job_is_adopted_by_the_console(client, repo):
    _reset_memory()
    job = _job("j7", FIXTURE_RUN, "backfill")
    appmod._PENDING[:] = [job]  # what _restore_queue leaves after a restart
    appmod._backfill_adopt_restored(appmod._backfill())
    st = asyncio.run(appmod._backfill().status())
    assert st["making"] == {"job_id": "j7", "run_id": FIXTURE_RUN, "state": "pending"}
    appmod._backfill().job_id = appmod._backfill().job_run = None
    _reset_memory()


def test_a_run_the_dev_pc_seeded_onto_a_runner_belongs_to_that_runner(client, repo):
    _splat_run_dir(repo)
    assert client.get("/api/splat-backfill", params={"refresh": True}).json()["remaining"] == 1  # made here: ours
    record = repo / "runs" / ".sync" / (FIXTURE_RUN + ".json")
    record.parent.mkdir(parents=True, exist_ok=True)
    record.write_text(json.dumps({"runner_id": "renderbox", "seeded": ["scene.blend", "metrics.json"]}), encoding="utf-8")
    # The dev PC seeded it onto renderbox: that runner holds the home copy and backfills it; this one does not.
    assert client.get("/api/splat-backfill", params={"refresh": True}).json()["remaining"] == 0
    record.write_text(json.dumps({"runner_id": "renderbox"}), encoding="utf-8")  # a plain synced copy: same
    assert client.get("/api/splat-backfill", params={"refresh": True}).json()["remaining"] == 0
    # ...whereas a seeded run's own console (no sync record there) does backfill it.
    record.unlink()
    assert client.get("/api/splat-backfill", params={"refresh": True}).json()["remaining"] == 1


def test_a_variant_task_run_is_never_a_candidate(client, repo):
    d = _splat_run_dir(repo)
    metrics = json.loads((d / "metrics.json").read_text(encoding="utf-8"))
    (d / "metrics.json").write_text(json.dumps({**metrics, "task": "smoke-cube~animate"}), encoding="utf-8")
    st = client.get("/api/splat-backfill", params={"refresh": True}).json()
    assert st["remaining"] == 0 and st["next_run"] is None
