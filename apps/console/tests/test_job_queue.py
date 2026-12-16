"""User intent: prove the runner's job queue survives console restarts (runner-workhorse-003) and
that the scheduler (runner-workhorse-007) keeps its lanes, priorities, preemption and sync gate.
"""
import asyncio
import dataclasses
import json
import threading
import time

from fastapi.testclient import TestClient

import console.app as appmod
from console import job_store, job_types
from console.app import app
from test_app import (  # noqa: F401  (repo/client are fixtures)
    FIXTURE_METRICS,
    _drain,
    _make_fake_run_once,
    _set_provider_keys,
    client,
    repo,
)

FIXTURE_RUN = FIXTURE_METRICS["run_id"]


def _journal(repo):
    return repo / ".runner" / "jobs.jsonl"


def _journal_jobs(repo):
    job_store.WRITER.flush()
    header, jobs = job_store.load(_journal(repo))
    return header, jobs


def _fake_type(monkeypatch, name="optimize-glb", run=None):
    """An in-process stand-in for a registry type (no Node, no Blender, no subprocess)."""
    calls = []

    def _run(run_dir, params):
        calls.append(run_dir.name)
        return run(run_dir, params) if run else {"status": "ok"}

    fake = dataclasses.replace(job_types.JOB_TYPES[name], run=_run, missing=lambda: [],
                               command=None)
    monkeypatch.setitem(job_types.JOB_TYPES, name, fake)
    return calls


def _reset_memory():
    """What a fresh console process starts with, before _restore_queue (the old process's
    last journal write has landed)."""
    job_store.WRITER.flush()
    appmod._PENDING.clear()
    appmod._DONE.clear()
    appmod._CURRENT = None
    appmod._CURRENT_CONTROL = None
    appmod._JOB_COUNTER = 0
    appmod._JOB_REQUESTS.clear()
    appmod._EVAL_OUTCOMES.clear()
    appmod._PAUSED_REASON = None
    appmod._PAUSED_JOB_ID = None
    appmod._PAUSED_ISO = None
    appmod._PAUSED_KIND = None


def _wait(predicate, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return False


# --- runner-workhorse-003: persistence ------------------------------------------------------


def test_journal_tracks_queue_and_restart_marks_running_eval_error(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    gate = threading.Event()
    inner = _make_fake_run_once(repo)

    async def blocking_eval(task, contestant, config, provider, **kw):
        while not gate.is_set():
            await asyncio.sleep(0.02)
        return await inner(task, contestant, config, provider, **kw)

    monkeypatch.setattr(appmod, "run_once", blocking_eval)
    _fake_type(monkeypatch, name="material-preview")
    first = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"}).json()
    assert _wait(lambda: appmod._CURRENT is not None and appmod._CURRENT.id == first["id"])
    client.post("/api/runs", json={"task": "cabin-pond", "contestant": "gpt-5.2/raw"})
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]},
                                   "idempotency_key": "req-7"})

    # The journal written while the eval runs is what a crash would leave behind.
    header, jobs = _journal_jobs(repo)
    assert [(j["id"], j["status"]) for j in jobs][0] == (first["id"], "running")
    assert {j["status"] for j in jobs[1:]} == {"pending"}
    snapshot = _journal(repo).read_text(encoding="utf-8")
    pending_ids = [j["id"] for j in jobs if j["status"] == "pending"]

    gate.set()
    _drain(client)
    job_store.WRITER.flush()  # the live console's last write lands before we rewind
    _journal(repo).write_text(snapshot, encoding="utf-8")  # back to the crash moment
    _reset_memory()
    appmod._restore_queue()

    assert [j.id for j in appmod._PENDING] == pending_ids
    assert all(j.status == "pending" for j in appmod._PENDING)
    crashed = appmod._DONE[-1]
    assert crashed.id == first["id"] and crashed.status == "error"
    assert "not re-run automatically" in crashed.error and crashed.finished_iso
    # Ids continue after the restored counter; the idempotency map survived.
    assert appmod._next_job_id() == f"j{int(pending_ids[-1][1:]) + 1}"
    assert appmod._JOB_REQUESTS["req-7"] == [pending_ids[-1]]
    # The recovered state is journaled right away (a second crash keeps it).
    _, rewritten = _journal_jobs(repo)
    assert [j["status"] for j in rewritten if j["id"] == first["id"]] == ["error"]


def test_restart_requeues_interrupted_post_job_at_the_front_with_a_cap(repo):
    jobs = [
        {"id": "j1", "type": "eval", "status": "ok", "job_class": "eval"},
        {"id": "j2", "type": "material-preview", "status": "running", "job_class": "post",
         "attempt": 1, "started_iso": "t"},
        {"id": "j3", "type": "optimize-glb", "status": "running", "job_class": "post",
         "attempt": job_store.MAX_ATTEMPTS},
        {"id": "j4", "type": "eval", "status": "pending", "job_class": "eval"},
    ]
    job_store.save({"counter": 4, "requests": {}, "paused": None}, jobs, _journal(repo))
    _reset_memory()
    appmod._restore_queue()
    assert [(j.id, j.status, j.attempt) for j in appmod._PENDING] == [
        ("j2", "pending", 2), ("j4", "pending", 1)]
    assert appmod._PENDING[0].started_iso is None and appmod._PENDING[0].requeued_iso
    capped = next(j for j in appmod._DONE if j.id == "j3")
    assert capped.status == "error" and "restarts" in capped.error


def test_restored_pending_jobs_drain_on_startup(repo, monkeypatch):
    calls = _fake_type(monkeypatch)
    job_store.save({"counter": 1, "requests": {}, "paused": None}, [
        {"id": "j1", "type": "optimize-glb", "status": "pending", "job_class": "post",
         "subject": {"run_id": FIXTURE_RUN}, "run_id": FIXTURE_RUN, "params": {}},
    ], _journal(repo))
    with TestClient(app) as c:
        q = _drain(c)
    assert calls == [FIXTURE_RUN]
    assert [(j["id"], j["status"]) for j in q["done"]] == [("j1", "ok")]


def test_operator_pause_survives_restart(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    client.post("/api/queue/pause")
    client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    _reset_memory()
    appmod._restore_queue()
    assert appmod._PAUSED_KIND == "manual" and appmod._PAUSED_REASON
    assert [j.type for j in appmod._PENDING] == ["eval"]


def test_corrupt_journal_is_moved_aside_not_fatal(repo):
    path = _journal(repo)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json\n", encoding="utf-8")
    _reset_memory()
    appmod._restore_queue()
    assert appmod._PENDING == [] and not path.exists()
    assert list(path.parent.glob("jobs.jsonl.corrupt-*"))


def test_queue_counts_cover_every_job_class_for_the_update_gate(client, repo, monkeypatch):
    gate = threading.Event()
    _fake_type(monkeypatch, run=lambda d, p: gate.wait(5) and {"status": "ok"})
    _fake_type(monkeypatch, name="camera-sidecar")
    client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}})
    client.post("/api/jobs", json={"type": "camera-sidecar", "subject": {"runs": [FIXTURE_RUN]}})
    assert _wait(lambda: client.get("/api/queue").json()["counts"]["running"] == 1)
    counts = client.get("/api/queue").json()["counts"]
    # The agent (agent.rs poll_once) is idle only when running + pending are both 0.
    assert counts["running"] + counts["pending"] >= 1
    assert counts["by_class"]["post"]["running"] + counts["by_class"]["maintenance"]["pending"] >= 1
    health = client.get("/api/health").json()["queue"]
    assert health["running"] + health["pending"] >= 1
    gate.set()
    q = _drain(client)
    assert q["counts"]["running"] == 0 and q["counts"]["pending"] == 0


# --- runner-workhorse-007: scheduler --------------------------------------------------------

import os  # noqa: E402
import subprocess  # noqa: E402
import sys  # noqa: E402

# Stand-in for blenderbench.job_worker: starts a grandchild (like Blender/node under a real
# job), records both pids, sleeps, then writes the worker's result file.
_WORKER_SCRIPT = """\
import json, os, subprocess, sys, time
result, sleep_s, pidfile = sys.argv[1], float(sys.argv[2]), sys.argv[3]
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
with open(pidfile, "w") as f:
    json.dump([os.getpid(), child.pid], f)
time.sleep(sleep_s)
child.kill()
with open(result, "w") as f:
    json.dump({"ok": True, "result": {"slept": sleep_s}}, f)
"""

_HOLDER_SCRIPT = """\
import json, os, sys, time
from pathlib import Path
from console.job_exec import JobProcess
inner = ("import subprocess, sys, time; "
         "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)']); time.sleep(120)")
p = JobProcess([sys.executable, "-c", inner], Path(sys.argv[1]).with_suffix(".log"))
assert p.contained
time.sleep(1.5)
Path(sys.argv[1]).write_text(json.dumps([p.pid]))
os._exit(0)
"""


def _pid_alive(pid: int) -> bool:
    if sys.platform == "win32":
        import ctypes
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x00100000 | 0x1000, False, pid)  # SYNCHRONIZE | QUERY_LIMITED
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(handle, 0) == 0x102  # WAIT_TIMEOUT: still running
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def _process_type(monkeypatch, tmp_path, name, sleeps):
    """A job type that runs as a real killable process tree; each start takes the next sleep."""
    script = tmp_path / "fake_worker.py"
    script.write_text(_WORKER_SCRIPT, encoding="utf-8")
    starts = []

    def command(run_dir, params, result):
        n = len(starts)
        pidfile = tmp_path / f"{name}-{n}.pids"
        starts.append(pidfile)
        return [sys.executable, str(script), str(result), str(sleeps[min(n, len(sleeps) - 1)]),
                str(pidfile)]

    fake = dataclasses.replace(job_types.JOB_TYPES[name], command=command, missing=lambda: [])
    monkeypatch.setitem(job_types.JOB_TYPES, name, fake)
    return starts


def _pids(starts):
    assert _wait(lambda: bool(starts))
    pidfile = starts[0]
    assert _wait(lambda: pidfile.is_file() and pidfile.read_text(encoding="utf-8").strip(), 15)
    return json.loads(pidfile.read_text(encoding="utf-8"))


def _drain_non_eval(client, timeout=5.0):
    deadline = time.time() + timeout
    q = client.get("/api/queue").json()
    while time.time() < deadline:
        if not q["running_jobs"] and all(j["type"] == "eval" for j in q["pending"]):
            return q
        time.sleep(0.02)
        q = client.get("/api/queue").json()
    return q


def test_queued_eval_preempts_a_maintenance_job_and_it_reruns_from_scratch(
        client, repo, monkeypatch, tmp_path):
    _set_provider_keys(monkeypatch)
    starts = _process_type(monkeypatch, tmp_path, "camera-sidecar", sleeps=[60, 0.2])
    order = []
    inner = _make_fake_run_once(repo)

    async def eval_(task, contestant, config, provider, **kw):
        order.append(("eval", time.monotonic()))
        return await inner(task, contestant, config, provider, **kw)

    monkeypatch.setattr(appmod, "run_once", eval_)
    m = client.post("/api/jobs", json={"type": "camera-sidecar",
                                       "subject": {"runs": [FIXTURE_RUN]}}).json()["jobs"][0]
    assert m["class"] == "maintenance" and m["lane"] == "blender"
    worker_pid, grandchild_pid = _pids(starts)
    queued_at = time.monotonic()
    client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    q = _drain(client, timeout=20)

    assert order and order[0][1] - queued_at < 5, "the eval must start within seconds"
    # The whole tree of the preempted job is gone, not just the worker.
    assert _wait(lambda: not _pid_alive(worker_pid) and not _pid_alive(grandchild_pid))
    assert [j["type"] for j in q["done"]] == ["eval", "camera-sidecar"]
    rerun = q["done"][1]
    assert rerun["id"] == m["id"] and rerun["status"] == "ok"
    assert rerun["preemptions"] == 1 and rerun["attempt"] == 1  # requeued from scratch
    assert len(starts) == 2


def test_a_queued_eval_waits_for_the_probes_install_and_takes_the_lane_when_it_ends(
        client, repo, monkeypatch, tmp_path):
    """Killing the probe mid-install would leave a half install nobody can repair remotely, so evals wait for that
    stage only; any later stage is preempted as before."""
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_INSTALL_RECHECK_S", 0.2)
    status = repo / "runs" / FIXTURE_RUN / "splat4d" / "probe" / "status.json"
    status.parent.mkdir(parents=True)
    status.write_text(json.dumps({"stage": "install", "current": "install"}), encoding="utf-8")
    starts = _process_type(monkeypatch, tmp_path, "splat-4d-probe", sleeps=[60, 0.2])
    order = []
    inner = _make_fake_run_once(repo)

    async def eval_(task, contestant, config, provider, **kw):
        order.append("eval")
        return await inner(task, contestant, config, provider, **kw)

    monkeypatch.setattr(appmod, "run_once", eval_)
    probe = client.post("/api/jobs", json={"type": "splat-4d-probe", "subject": {"runs": [FIXTURE_RUN]}}).json()["jobs"][0]
    _pids(starts)
    client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    time.sleep(1.5)
    assert order == [] and appmod._CURRENT is not None and appmod._CURRENT.id == probe["id"]
    waiting = next(j for j in client.get("/api/queue").json()["pending"] if j["type"] == "eval")
    assert "4D trainer install" in (waiting["blocked_reason"] or "")
    status.write_text(json.dumps({"stage": "train", "current": "train"}), encoding="utf-8")  # the install is over
    assert _wait(lambda: order == ["eval"], 15)
    q = _drain(client, timeout=20)
    rerun = next(j for j in q["done"] if j["type"] == "splat-4d-probe")
    assert rerun["id"] == probe["id"] and rerun["preemptions"] == 1


def test_maintenance_waits_for_queued_evals_and_post_jobs_are_not_preempted(
        client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    gate = threading.Event()
    order = []
    _fake_type(monkeypatch, name="material-preview",
               run=lambda d, p: order.append("post-start") or gate.wait(5) or {"status": "ok"})
    _fake_type(monkeypatch, name="camera-sidecar", run=lambda d, p: order.append("maint") or {})
    inner = _make_fake_run_once(repo)

    async def eval_(task, contestant, config, provider, **kw):
        order.append("eval")
        return await inner(task, contestant, config, provider, **kw)

    monkeypatch.setattr(appmod, "run_once", eval_)
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    assert _wait(lambda: "post-start" in order)
    client.post("/api/jobs", json={"type": "camera-sidecar", "subject": {"runs": [FIXTURE_RUN]}})
    client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    time.sleep(0.3)
    assert appmod._CURRENT is not None and appmod._CURRENT.type == "material-preview"
    gate.set()
    _drain(client)
    # Evals chain no bake any more, so only the hand-queued one ran before the maintenance job.
    assert order == ["post-start", "eval", "maint"]


def test_eval_post_steps_become_ordered_child_jobs(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    events = []
    lock = threading.Lock()

    def recorder(name):
        def run(run_dir, params):
            with lock:
                events.append((name + "-start", run_dir.name, dict(params)))
            time.sleep(0.15)
            with lock:
                events.append((name + "-end", run_dir.name, None))
            return {"status": "ok"}
        return run

    for name in ("material-preview", "orbit-video", "optimize-glb"):
        _fake_type(monkeypatch, name=name, run=recorder(name))
    inner = _make_fake_run_once(repo)
    eval_runs = []

    async def eval_(task, contestant, config, provider, **kw):
        run_dir = await inner(task, contestant, config, provider, **kw)
        (run_dir / "scene.glb").write_bytes(b"glTF")
        with lock:
            events.append(("eval", run_dir.name, None))
        eval_runs.append(run_dir.name)
        return run_dir

    monkeypatch.setattr(appmod, "run_once", eval_)
    client.post("/api/batch", json={"tasks": ["smoke-cube", "cabin-pond"],
                                    "contestants": ["sonnet-5/raw"]})
    q = _drain(client, timeout=15)
    first, second = eval_runs
    glb_run = next(r for r in eval_runs if r.startswith("fake__smoke-cube"))  # a glb task: optimize (never a bake)
    scene_run = next(r for r in eval_runs if r.startswith("fake__cabin-pond"))  # a scene task: no GLB step
    names = [e[0] for e in events]
    # Eval 1's blender-lane children run before eval 2 starts...
    second_eval = names.index("eval", names.index("eval") + 1)
    assert any(n == "orbit-video-start" and r == first for n, r, _ in events[:second_eval])
    # The material-preview bake is legacy (2026-11-30): no eval chains it, whatever the task.
    assert not [e for e in events if e[0].startswith("material-preview")]
    assert not [e for e in events if e[1] == scene_run and e[0].startswith("optimize-glb")]
    params = {e[0]: e[2] for e in events if e[1] == glb_run and e[2] is not None}
    assert params["optimize-glb-start"]["record_metrics"] is True
    evals = [j for j in q["done"] if j["type"] == "eval"]
    children = [j for j in q["done"] if j["parent"] == evals[0]["id"]]
    assert sorted(c["type"] for c in children) == (
        ["optimize-glb", "orbit-video"] if first == glb_run else ["orbit-video"])
    assert all(c["class"] == "post" and c["run_id"] == first for c in children)
    assert sorted(evals[0]["result"]["post_jobs"]) == sorted(c["id"] for c in children)


def test_child_job_not_queued_when_tools_missing_and_named_on_eval(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _fake_type(monkeypatch, name="material-preview")
    _fake_type(monkeypatch, name="orbit-video")
    monkeypatch.setitem(job_types.JOB_TYPES, "optimize-glb", dataclasses.replace(
        job_types.JOB_TYPES["optimize-glb"], missing=lambda: ["node (missing)"]))
    inner = _make_fake_run_once(repo)

    async def eval_(task, contestant, config, provider, **kw):
        run_dir = await inner(task, contestant, config, provider, **kw)
        (run_dir / "scene.glb").write_bytes(b"glTF")
        return run_dir

    monkeypatch.setattr(appmod, "run_once", eval_)
    client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    q = _drain(client)
    ev = next(j for j in q["done"] if j["type"] == "eval")
    assert "node" in ev["result"]["post_skipped"]["optimize-glb"]
    assert sorted(j["type"] for j in q["done"]) == ["eval", "orbit-video"]


def test_quota_pause_holds_evals_only(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    calls = {"n": 0}

    async def quota(task, contestant, config, provider, **kw):
        calls["n"] += 1
        run_dir = repo / "runs" / f"quota-{calls['n']}"
        run_dir.mkdir(parents=True)
        (run_dir / "metrics.json").write_text(json.dumps({
            "task": task.id, "slug": contestant.slug, "status": "error",
            "errors": ["HTTP 402 insufficient credits"]}), encoding="utf-8")
        return run_dir

    monkeypatch.setattr(appmod, "run_once", quota)
    ran = _fake_type(monkeypatch, name="material-preview")
    client.post("/api/batch", json={"tasks": ["smoke-cube", "cabin-pond"],
                                    "contestants": ["sonnet-5/raw"]})
    assert _wait(lambda: client.get("/api/queue").json()["paused"] is not None)
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    q = _drain_non_eval(client)
    assert ran == [FIXTURE_RUN]
    assert q["paused"]["scope"] == "eval"
    assert [j["type"] for j in q["pending"]] == ["eval"] and calls["n"] == 1


def test_run_sync_gate_waits_for_pending_jobs(client, repo, monkeypatch):
    gate = threading.Event()
    _fake_type(monkeypatch, name="material-preview",
               run=lambda d, p: gate.wait(5) and {"status": "ok"})
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]},
                                   "params": {"resolution": 64}})
    runs = {r["run_id"]: r for r in client.get("/api/runs").json()}
    assert runs[FIXTURE_RUN]["pending_jobs"] == 2
    blocked = client.get(f"/api/runs/{FIXTURE_RUN}/files")
    assert blocked.status_code == 409 and blocked.json()["pending_jobs"] == 2
    gate.set()
    _drain(client)
    runs = {r["run_id"]: r for r in client.get("/api/runs").json()}
    assert runs[FIXTURE_RUN]["pending_jobs"] == 0
    assert client.get(f"/api/runs/{FIXTURE_RUN}/files").status_code == 200


def test_splat_job_does_not_hold_the_sync_gate_but_other_maintenance_does(client, repo, monkeypatch):
    gate = threading.Event()
    run = lambda d, p: gate.wait(5) and {"status": "ok"}  # noqa: E731
    _fake_type(monkeypatch, name="material-preview", run=run)
    splat = dataclasses.replace(job_types.JOB_TYPES["optimize-glb"], name="splat",
                                run=lambda d, p: run(d, p), missing=lambda: [], command=None)
    monkeypatch.setitem(job_types.JOB_TYPES, "splat", splat)
    client.post("/api/jobs", json={"type": "splat", "subject": {"runs": [FIXTURE_RUN]}})
    runs = {r["run_id"]: r for r in client.get("/api/runs").json()}
    assert runs[FIXTURE_RUN]["pending_jobs"] == 0  # a queued/running splat job alone does not gate
    assert client.get(f"/api/runs/{FIXTURE_RUN}/files").status_code == 200
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    blocked = client.get(f"/api/runs/{FIXTURE_RUN}/files")
    assert blocked.status_code == 409 and blocked.json()["pending_jobs"] == 1  # only the other job counts
    gate.set()
    _drain(client)


def test_explicit_run_list_for_an_ok_only_job_type_refuses_non_ok_runs(client, repo, monkeypatch):
    splat = dataclasses.replace(job_types.JOB_TYPES["optimize-glb"], name="splat", only_ok_runs=True,
                                missing=lambda: [], command=None)
    monkeypatch.setitem(job_types.JOB_TYPES, "splat", splat)
    bad = repo / "runs" / "smoke-cube__x-raw__r1__20261120-000001"
    bad.mkdir(parents=True)
    (bad / "metrics.json").write_text(json.dumps({**FIXTURE_METRICS, "run_id": bad.name, "status": "model_error"}),
                                      encoding="utf-8")
    refused = client.post("/api/jobs", json={"type": "splat", "subject": {"runs": [FIXTURE_RUN, bad.name]}})
    assert refused.status_code == 409
    assert refused.json()["not_ok_runs"] == [bad.name]
    assert appmod._PENDING == [] and appmod._CURRENT is None  # nothing was queued, not even the ok run
    accepted = client.post("/api/jobs", json={"type": "splat", "subject": {"runs": [FIXTURE_RUN]}})
    assert accepted.status_code == 200
    _drain(client)


def test_finished_eval_run_is_gated_until_its_children_finish(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    gate = threading.Event()
    _fake_type(monkeypatch, name="orbit-video",
               run=lambda d, p: gate.wait(5) and {"status": "ok"})
    seen = {}

    async def eval_(task, contestant, config, provider, rep=1, **kw):
        # Real run-id shape, so the console can find the live run dir of a running eval.
        run_dir = repo / "runs" / f"{task.id}__{contestant.slug.replace('/', '-')}__r{rep}__20261120-000000"
        run_dir.mkdir(parents=True)
        (run_dir / "metrics.json").write_text(json.dumps(
            {"task": task.id, "slug": contestant.slug, "mode": "full", "rep": rep,
             "status": "ok", "errors": []}), encoding="utf-8")
        # metrics.json is on disk before run_once returns: the run is already gated.
        seen["pending"] = appmod._pending_jobs_by_run().get(run_dir.name)
        return run_dir

    monkeypatch.setattr(appmod, "run_once", eval_)
    client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    assert _wait(lambda: appmod._CURRENT is not None
                 and appmod._CURRENT.type == "orbit-video")
    run_id = appmod._CURRENT.run_id
    assert seen["pending"] == 1  # the running eval itself
    assert client.get(f"/api/runs/{run_id}/files").status_code == 409
    gate.set()
    _drain(client)
    assert client.get(f"/api/runs/{run_id}/files").status_code == 200


def test_cancel_kills_a_running_typed_job_process_tree(client, repo, monkeypatch, tmp_path):
    starts = _process_type(monkeypatch, tmp_path, "rerender", sleeps=[60])
    job = client.post("/api/jobs", json={"type": "rerender",
                                         "subject": {"runs": [FIXTURE_RUN]}}).json()["jobs"][0]
    worker_pid, grandchild_pid = _pids(starts)
    r = client.post(f"/api/queue/cancel?job_id={job['id']}")
    assert r.status_code == 200 and r.json()["accepted"] is True
    q = _drain(client, timeout=20)
    assert [(j["id"], j["status"]) for j in q["done"]] == [(job["id"], "cancelled")]
    assert q["done"][0]["error"] == "cancelled by operator"
    assert _wait(lambda: not _pid_alive(worker_pid) and not _pid_alive(grandchild_pid))
    assert client.post("/api/queue/cancel?job_id=j999").status_code == 409


def test_depends_on_failure_skips_dependents(client, repo, monkeypatch):
    def boom(run_dir, params):
        raise RuntimeError("bake exploded")

    _fake_type(monkeypatch, name="material-preview", run=boom)
    ran = _fake_type(monkeypatch, name="optimize-glb")
    a = client.post("/api/jobs", json={"type": "material-preview",
                                       "subject": {"runs": [FIXTURE_RUN]}}).json()["jobs"][0]
    b = client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]},
                                       "depends_on": [a["id"]]}).json()["jobs"][0]
    assert b["depends_on"] == [a["id"]]
    q = _drain(client)
    status = {j["id"]: j for j in q["done"]}
    assert status[a["id"]]["status"] == "error"
    assert status[b["id"]]["status"] == "skipped" and a["id"] in status[b["id"]]["error"]
    assert ran == []
    bad = client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]},
                                         "depends_on": ["j404"]})
    assert bad.status_code == 404


def test_registry_job_runs_through_the_real_worker_process(client, repo, monkeypatch):
    # No run fake: the registry command starts blenderbench.job_worker, which fails cleanly
    # because the fixture's Blender path does not exist; the error comes back on the job and
    # the child-job metrics record is written by the worker process.
    monkeypatch.setitem(job_types.JOB_TYPES, "material-preview", dataclasses.replace(
        job_types.JOB_TYPES["material-preview"], missing=lambda: []))
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    q = _drain(client, timeout=60)
    job = q["done"][0]
    assert job["status"] == "error" and job["error"], job
    metrics = json.loads((repo / "runs" / FIXTURE_RUN / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["capture"]["material_preview"]["status"] != "ok"
    # Failed jobs keep their process log; the result file is cleaned up.
    assert (repo / ".runner" / "jobs" / f"{job['id']}.log").is_file()
    assert not (repo / ".runner" / "jobs" / f"{job['id']}.result.json").exists()


def test_job_process_dies_with_the_console(tmp_path):
    """Windows job object: when the process holding the job dies, its whole tree goes."""
    if sys.platform != "win32":
        return
    holder = tmp_path / "holder.py"
    pidfile = tmp_path / "pids.json"
    holder.write_text(_HOLDER_SCRIPT, encoding="utf-8")
    subprocess.run([sys.executable, str(holder), str(pidfile)], check=True, timeout=60)
    (worker_pid,) = json.loads(pidfile.read_text())
    assert _wait(lambda: not _pid_alive(worker_pid), timeout=10)


def test_one_job_per_run_at_a_time_across_lanes(client, repo, monkeypatch):
    other = repo / "runs" / "other-run"
    other.mkdir()
    (other / "metrics.json").write_text("{}", encoding="utf-8")
    gate = threading.Event()
    events = []
    _fake_type(monkeypatch, name="material-preview",
               run=lambda d, p: events.append(("bake", d.name)) or gate.wait(5) or {})
    _fake_type(monkeypatch, name="optimize-glb",
               run=lambda d, p: events.append(("glb", d.name)) or {})
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    assert _wait(lambda: events)
    client.post("/api/jobs", json={"type": "optimize-glb",
                                   "subject": {"runs": [FIXTURE_RUN, "other-run"]}})
    # The other run's GLB job runs beside the bake; this run's waits for it.
    assert _wait(lambda: ("glb", "other-run") in events)
    time.sleep(0.3)
    assert ("glb", FIXTURE_RUN) not in events
    gate.set()
    _drain(client)
    assert events[-1] == ("glb", FIXTURE_RUN)


# --- review fixes (da14097 review) ------------------------------------------------------------


def test_eval_never_starts_unjournaled_and_is_not_rerun_after_restart(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    calls = []
    inner = _make_fake_run_once(repo)

    async def eval_(task, contestant, config, provider, **kw):
        calls.append(task.id)
        return await inner(task, contestant, config, provider, **kw)

    monkeypatch.setattr(appmod, "run_once", eval_)
    real_save = job_store.save

    def save(header, jobs, path=None):
        if any(j.get("type") == "eval" and j.get("status") == "running" for j in jobs):
            raise PermissionError("jobs.jsonl.tmp is locked by a scanner")
        return real_save(header, jobs, path)

    monkeypatch.setattr(job_store, "save", save)
    job = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"}).json()
    assert _wait(lambda: client.get("/api/queue").json()["paused"] is not None)
    q = client.get("/api/queue").json()
    assert "job journal not writable" in q["paused"]["reason"] and "locked" in q["paused"]["reason"]
    assert [(j["id"], j["status"]) for j in q["pending"]] == [(job["id"], "pending")]
    assert q["running_jobs"] == [] and calls == []
    # Post/maintenance jobs are not paid work: they keep flowing.
    ran = _fake_type(monkeypatch, name="material-preview")
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    assert _wait(lambda: ran == [FIXTURE_RUN])
    _drain_non_eval(client)

    # Crash now, restart from what is on disk: the eval is pending, never "ran".
    _reset_memory()
    appmod._restore_queue()
    assert [(j.id, j.status) for j in appmod._PENDING] == [(job["id"], "pending")]
    # The disk is fixed: resuming runs it exactly once.
    monkeypatch.setattr(job_store, "save", real_save)
    with TestClient(app) as c:
        c.post("/api/queue/resume")
        _drain(c)
    assert calls == ["smoke-cube"]


def test_chained_eval_finds_its_upstream_after_50_plus_intervening_jobs(client, repo, monkeypatch):
    from test_app import _add_chained_tasks
    _set_provider_keys(monkeypatch)
    _add_chained_tasks(repo)
    gate = threading.Event()
    seen = {}
    inner = _make_fake_run_once(repo)

    async def eval_(task, contestant, config, provider, upstream_run_id=None, **kw):
        if task.id == "build-arm":
            while not gate.is_set():
                await asyncio.sleep(0.02)
        else:
            seen["upstream"] = upstream_run_id
        return await inner(task, contestant, config, provider, **kw)

    monkeypatch.setattr(appmod, "run_once", eval_)
    r = client.post("/api/batch", json={"tasks": ["build-arm", "animate-arm"],
                                        "contestants": ["gpt-5.2/raw"]}).json()
    upstream_id = r["jobs"][0]["id"]
    assert _wait(lambda: appmod._CURRENT is not None and appmod._CURRENT.id == upstream_id)
    client.post("/api/queue/pause")  # hold the dependent while history churns
    gate.set()
    assert _wait(lambda: appmod._CURRENT is None)
    upstream_run = next(j for j in appmod._DONE if j.id == upstream_id).run_id

    for i in range(60):
        d = repo / "runs" / f"filler-{i:02d}"
        d.mkdir()
        (d / "metrics.json").write_text("{}", encoding="utf-8")
    _fake_type(monkeypatch, name="strip-transcript")
    client.post("/api/jobs", json={"type": "strip-transcript",
                                   "subject": {"runs": [f"filler-{i:02d}" for i in range(60)]}})
    _drain_non_eval(client, timeout=20)
    assert all(j.id != upstream_id for j in appmod._DONE), "upstream must have left _DONE"

    client.post("/api/queue/resume")
    q = _drain(client)
    dependent = next(j for j in q["done"] if j["task"] == "animate-arm")
    assert dependent["status"] == "ok", dependent["error"]
    assert seen["upstream"] == upstream_run
    # The outcome map is journaled, so a restart keeps it too.
    header, _ = _journal_jobs(repo)
    assert header["eval_outcomes"][upstream_id]["run_id"] == upstream_run


def test_scheduler_survives_a_failing_pass(client, repo, monkeypatch):
    gate = threading.Event()
    ran = _fake_type(monkeypatch, name="material-preview",
                     run=lambda d, p: gate.wait(5) and {})
    other = repo / "runs" / "other-run"
    other.mkdir()
    (other / "metrics.json").write_text("{}", encoding="utf-8")
    real = appmod._skip_failed_dependents
    calls = {"n": 0}

    def flaky():
        calls["n"] += 1
        if calls["n"] == 2:
            raise ValueError("list.remove(x): x not in list")
        return real()

    monkeypatch.setattr(appmod, "_skip_failed_dependents", flaky)
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": [FIXTURE_RUN]}})
    assert _wait(lambda: ran)
    client.post("/api/jobs", json={"type": "material-preview", "subject": {"runs": ["other-run"]}})
    assert _wait(lambda: calls["n"] >= 2)
    gate.set()
    q = _drain(client)
    assert sorted(ran) == sorted([FIXTURE_RUN, "other-run"])
    assert [j["status"] for j in q["done"]] == ["ok", "ok"]


# --- review minors ------------------------------------------------------------------------------

from datetime import datetime, timedelta, timezone  # noqa: E402

from blenderbench.blender.control import RunControl  # noqa: E402
from console import job_exec  # noqa: E402


def test_eval_interrupted_after_its_metrics_is_recovered_as_done(repo, monkeypatch):
    for name in ("material-preview", "orbit-video", "optimize-glb"):
        _fake_type(monkeypatch, name=name)
    started = datetime.now(timezone.utc) - timedelta(seconds=30)
    run = repo / "runs" / "smoke-cube__sonnet-5__r1__20261120-070000"
    run.mkdir()
    (run / "metrics.json").write_text(json.dumps(
        {"task": "smoke-cube", "slug": "sonnet-5", "mode": "full", "rep": 1, "status": "ok",
         "errors": []}), encoding="utf-8")
    (run / "scene.glb").write_bytes(b"glTF")
    job_store.save({"counter": 1, "requests": {}, "paused": None}, [
        {"id": "j1", "type": "eval", "status": "running", "job_class": "eval",
         "task": "smoke-cube", "contestant": "sonnet-5", "mode": "full", "rep": 1,
         "started_iso": started.isoformat()}], _journal(repo))
    with TestClient(app) as c:
        q = _drain(c)
    ev = next(j for j in q["done"] if j["id"] == "j1")
    assert ev["status"] == "ok" and ev["run_id"] == run.name and ev["error"] is None
    assert "recovered" in ev["result"]
    children = sorted(j["type"] for j in q["done"] if j["parent"] == "j1")
    assert children == ["optimize-glb", "orbit-video"]  # never the legacy bake


def test_missing_tool_child_is_recorded_as_skipped_in_metrics(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _fake_type(monkeypatch, name="material-preview")
    _fake_type(monkeypatch, name="orbit-video")
    monkeypatch.setitem(job_types.JOB_TYPES, "optimize-glb", dataclasses.replace(
        job_types.JOB_TYPES["optimize-glb"], missing=lambda: ["node (missing)"]))
    inner = _make_fake_run_once(repo)
    runs = []

    async def eval_(task, contestant, config, provider, **kw):
        run_dir = await inner(task, contestant, config, provider, **kw)
        (run_dir / "scene.glb").write_bytes(b"glTF")
        runs.append(run_dir)
        return run_dir

    monkeypatch.setattr(appmod, "run_once", eval_)
    client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    _drain(client)
    capture = json.loads((runs[0] / "metrics.json").read_text(encoding="utf-8"))["capture"]
    assert capture["glb_optimize"]["status"] == "skipped"
    assert "node" in capture["glb_optimize"]["error"]


def test_queue_running_is_the_blender_lane_and_bare_cancel_targets_it(client, repo, monkeypatch):
    gate = threading.Event()
    _fake_type(monkeypatch, name="optimize-glb", run=lambda d, p: gate.wait(5) and {})
    job = client.post("/api/jobs", json={"type": "optimize-glb",
                                         "subject": {"runs": [FIXTURE_RUN]}}).json()["jobs"][0]
    assert _wait(lambda: client.get("/api/queue").json()["running_jobs"])
    q = client.get("/api/queue").json()
    assert q["running"] is None and [j["id"] for j in q["running_jobs"]] == [job["id"]]
    assert client.post("/api/queue/cancel").status_code == 409  # nothing on the blender lane
    gate.set()
    _drain(client)


def test_pending_jobs_say_why_they_wait(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _fake_type(monkeypatch, name="material-preview")
    client.post("/api/queue/pause")
    ev = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"}).json()
    dep = client.post("/api/jobs", json={"type": "material-preview",
                                         "subject": {"runs": [FIXTURE_RUN]},
                                         "depends_on": [ev["id"]]}).json()["jobs"][0]
    pending = {j["id"]: j for j in client.get("/api/queue").json()["pending"]}
    assert pending[ev["id"]]["blocked_reason"] == "evals are paused"
    assert pending[dep["id"]]["blocked_on"] == ev["id"]
    assert "evals are paused" in pending[dep["id"]]["blocked_reason"]
    client.delete(f"/api/queue/pending/{ev['id']}")


def test_job_that_finished_before_the_kill_keeps_its_result(repo, monkeypatch, tmp_path):
    _process_type(monkeypatch, tmp_path, "rerender", sleeps=[0])
    control = RunControl()
    real_wait = job_exec.JobProcess.wait

    def late_kill(self):
        code = real_wait(self)
        control.request_stop(appmod.PREEMPTED)  # the stop lands after a clean exit
        return code

    monkeypatch.setattr(job_exec.JobProcess, "wait", late_kill)
    job = appmod.Job(id="j77", type="rerender", subject={"run_id": FIXTURE_RUN})
    result = asyncio.run(appmod._run_job_process(
        job, job_types.JOB_TYPES["rerender"], repo / "runs" / FIXTURE_RUN, control))
    assert result == {"slept": 0.0}


def test_failed_job_logs_are_pruned(tmp_path):
    now = time.time()
    for i in range(210):
        p = tmp_path / f"j{i}.log"
        p.write_text("x")
        os.utime(p, (now - i, now - i))
    old = tmp_path / "ancient.log"
    old.write_text("x")
    os.utime(old, (now - 8 * 86400, now - 8 * 86400))
    removed = job_exec.prune_logs(tmp_path)
    left = {p.name for p in tmp_path.iterdir()}
    assert removed == 11 and len(left) == 200 and "ancient.log" not in left and "j0.log" in left


# --- splat-first-002: auto-chain a splat job after an ok scene-task eval ------------------------

GLB_TASK = """\
id: glb-chest
title: A chest
category: modeling
difficulty: 2
rigidity: 4
capture: stills
deliverable: glb
budget: {tool_calls: 5, wall_clock_min: 5}
---
Model a chest in the export collection.
"""


def _chain_eval(repo, monkeypatch, status="ok", blank=False, splat_stage=None):
    """Fake evals (their run dirs recorded in the returned list) whose runs are status / blank / splatted as asked."""
    inner = _make_fake_run_once(repo, status=status)
    runs = []

    async def eval_(task, contestant, config, provider, **kw):
        run_dir = await inner(task, contestant, config, provider, **kw)
        if blank:
            (run_dir / "renders" / "capture_result.json").write_text(json.dumps(
                {"hero_stats": {"mean": 0.0, "stddev": 0.0, "min": 0.0, "max": 0.0}}), encoding="utf-8")
        if splat_stage:
            (run_dir / "splat").mkdir()
            (run_dir / "splat" / "status.json").write_text(json.dumps({"stage": splat_stage}), encoding="utf-8")
        runs.append(run_dir)
        return run_dir

    monkeypatch.setattr(appmod, "run_once", eval_)
    return runs


def _splat_children(q):
    return [j for j in q["done"] if j["type"] == "splat"]


def _run_chain(client, repo, monkeypatch, task="cabin-pond", **kw):
    _set_provider_keys(monkeypatch)
    for name in ("material-preview", "orbit-video", "optimize-glb"):
        _fake_type(monkeypatch, name=name)
    calls = _fake_type(monkeypatch, name="splat")
    runs = _chain_eval(repo, monkeypatch, **kw)
    client.post("/api/runs", json={"task": task, "contestant": "sonnet-5/raw"})
    return _drain(client, timeout=15), calls, runs


def test_ok_scene_eval_chains_a_maintenance_splat_child_on_the_same_run(client, repo, monkeypatch):
    q, calls, runs = _run_chain(client, repo, monkeypatch)
    ev = next(j for j in q["done"] if j["type"] == "eval")
    (splat,) = _splat_children(q)
    assert splat["parent"] == ev["id"] and splat["run_id"] == runs[0].name
    assert splat["class"] == "maintenance" and splat["lane"] == "blender"
    assert splat["origin"] == f"eval {ev['id']}" and splat["status"] == "ok"
    assert splat["params"]["steps"] is None  # defaults come from config.toml [splat] when it runs
    assert splat["id"] in ev["result"]["post_jobs"]
    assert calls == [runs[0].name]


def test_glb_task_also_chains_a_splat_and_keeps_its_glb_post_steps(client, repo, monkeypatch):
    # 2026-11-30: every task with a scene gets a splat, deliverable: glb ones too (an extra view beside the GLB).
    (repo / "tasks" / "glb-chest.md").write_text(GLB_TASK, encoding="utf-8")
    q, calls, runs = _run_chain(client, repo, monkeypatch, task="glb-chest")
    (splat,) = _splat_children(q)
    assert splat["run_id"] == runs[0].name and calls == [runs[0].name]
    # (optimize-glb needs a scene.glb on disk; this fake eval writes none)
    assert "material-preview" not in {j["type"] for j in q["done"] if j["parent"] == splat["parent"]}  # bake is legacy
    assert "orbit-video" in {j["type"] for j in q["done"] if j["parent"] == splat["parent"]}


def test_scene_task_chains_a_splat_but_no_glb_bake_or_optimize(client, repo, monkeypatch):
    q, calls, runs = _run_chain(client, repo, monkeypatch, task="cabin-pond")
    types_ = {j["type"] for j in q["done"] if j["run_id"] == runs[0].name and j["type"] != "eval"}
    assert "splat" in types_ and not ({"material-preview", "optimize-glb"} & types_), types_


def test_failed_and_blank_runs_chain_no_splat(client, repo, monkeypatch):
    for task in ("cabin-pond", "smoke-cube"):  # a scene task and a glb task
        for kw in ({"status": "model_error"}, {"blank": True}):
            appmod._PENDING.clear()
            appmod._DONE.clear()
            q, calls, _ = _run_chain(client, repo, monkeypatch, task=task, **kw)
            assert not _splat_children(q) and calls == [], (task, kw)


def test_finished_splat_on_the_run_chains_nothing(client, repo, monkeypatch):
    q, calls, _ = _run_chain(client, repo, monkeypatch, splat_stage="done")
    assert not _splat_children(q) and calls == []


def test_a_queued_splat_job_is_never_doubled_by_the_post_steps_pass(client, repo, monkeypatch):
    q, calls, runs = _run_chain(client, repo, monkeypatch)
    ev = next(j for j in q["done"] if j["type"] == "eval")
    assert len(_splat_children(q)) == 1
    job = appmod._find_job(ev["id"]) or appmod._done_job(ev["id"])
    queued = appmod.Job(id="splat-pending", type="splat", subject={"run_id": runs[0].name}, params={},
                        job_class="maintenance", key="splat:x", run_id=runs[0].name,
                        enqueued_iso=appmod._now_iso())
    appmod._PENDING.append(queued)
    asyncio.run(appmod._queue_post_children(job))
    assert [j.id for j in appmod._PENDING if j.type == "splat"] == ["splat-pending"]


# --- queue answer size: the finished-jobs list is trimmed on request ------------------------------

def test_queue_read_trims_finished_jobs_on_request_and_keeps_the_full_list_by_default(client):
    _reset_memory()
    for index in range(6):
        appmod._DONE.append(appmod.Job(id=f"d{index}", task="t", contestant="c", status="ok",
                                       enqueued_iso=f"2026-11-29T10:0{index}:00+00:00"))
    try:
        full = client.get("/api/queue").json()
        assert [job["id"] for job in full["done"]] == ["d0", "d1", "d2", "d3", "d4", "d5"]

        newest = client.get("/api/queue", params={"done": 2}).json()
        assert [job["id"] for job in newest["done"]] == ["d4", "d5"]
        assert newest["counts"]["done"] == 6, "counts still count every finished job"

        assert client.get("/api/queue", params={"done": 0}).json()["done"] == []
        assert len(client.get("/api/queue", params={"done": 99}).json()["done"]) == 6

        # A batch since 10:02 needs its own jobs even when they are older than the newest N.
        batch = client.get("/api/queue", params={"done": 1, "done_since": "2026-11-29T10:02:00Z"}).json()
        assert [job["id"] for job in batch["done"]] == ["d2", "d3", "d4", "d5"]
        assert client.get("/api/queue", params={"done": 1, "done_since": "garbage"}).json()["done"][0]["id"] == "d5"
        assert client.get("/api/queue", params={"done": -1}).status_code == 422
    finally:
        appmod._DONE.clear()


def test_queue_counts_and_rows_share_a_snapshot(client, monkeypatch):
    job = appmod.Job(id="pending-splat", type="splat", job_class="maintenance",
                     status="pending", subject={"run_id": FIXTURE_RUN}, params={})
    monkeypatch.setattr(appmod, "_PENDING", [job])
    monkeypatch.setattr(appmod, "_DONE", [])
    original = appmod.quiet_hours.status

    def finish_during_read(*args, **kwargs):
        if appmod._PENDING:
            appmod._PENDING.pop()
            job.status = "ok"
            appmod._DONE.append(job)
        return original(*args, **kwargs)

    monkeypatch.setattr(appmod.quiet_hours, "status", finish_during_read)
    first = client.get("/api/queue").json()
    assert first["counts"]["pending"] == len(first["pending"]) == 1
    assert first["counts"]["done"] == len(first["done"]) == 0
    assert first["counts"]["by_class"]["maintenance"]["pending"] == 1
    assert first["pending"][0]["status"] == "pending"
    second = client.get("/api/queue").json()
    assert second["counts"]["pending"] == 0
    assert second["counts"]["done"] == 1
    assert second["done"][0]["id"] == job.id
