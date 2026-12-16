"""User intent: prove the console queues a budget-exhausted run's resume (job type eval-resume) like an
eval - paused, key-checked, one Blender at a time, interrupted never re-run - refuses runs it must not touch
(wrong runner, not resumable, busy), and chains the same post-steps (incl. a fresh splat) over stale outputs.
"""
import asyncio
import json
import threading
import time
import subprocess
import sys
import types

from blenderbench.protocol import ResumeAttemptFailed, ResumeNotStarted
from blenderbench.resume import ATTEMPT_DIR, ResumeAttempt, ResumeError, invalidate_derived_outputs

import console.app as appmod
from console import job_store, job_types
from test_app import (  # noqa: F401  (repo/client are fixtures)
    FIXTURE_METRICS,
    _drain,
    _set_provider_keys,
    client,
    repo,
)
from test_job_queue import _fake_type, _reset_memory, _wait

EXHAUSTED_ID = "smoke-cube__sonnet-5-raw__r2__20260713-111111"


def _exhausted_run(repo, run_id=EXHAUSTED_ID, loop_s=100.0, tool_calls=4, last="budget_exhausted"):
    run = repo / "runs" / run_id
    (run / "renders").mkdir(parents=True)
    metrics = {**FIXTURE_METRICS, "run_id": run_id, "rep": 2, "done_declared": False,
               "tool_calls": tool_calls, "model_time_s": loop_s, "duration_s": 300.0}
    (run / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    events = [{"type": "system_prompt", "ts": "2026-11-30T01:00:00+00:00", "text": "s"},
              {"type": "llm_call", "ts": "2026-11-30T01:00:30+00:00", "call_index": 1,
               "request": {"messages": []}, "response": {"text": "", "tool_calls": []}},
              {"type": "status", "ts": "2026-11-30T01:01:40+00:00", "status": last, "done_declared": False}]
    (run / "transcript.jsonl").write_text("\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8")
    (run / "scene.blend").write_bytes(b"BLENDER")
    (run / "renders" / "hero.png").write_bytes(b"\x89PNG fake")
    (run / "scene.glb").write_bytes(b"glTF old")
    return run


def _fake_resume(repo, calls, tool_calls_after=7):
    """Stands in for blenderbench.protocol.resume_run: drops the stale outputs as the harness does, then
    writes the merged metrics a finished resume leaves."""

    async def fake(run_path, task, contestant, config, provider, runner=None, **kw):
        assert kw["defer_post_steps"] is True and kw["control"] is not None
        calls.append((run_path.name, task.id, contestant.slug))
        invalidate_derived_outputs(run_path)
        (run_path / "renders" / "hero.png").write_bytes(b"\x89PNG new")  # the new capture
        (run_path / "scene.glb").write_bytes(b"glTF new")
        metrics = json.loads((run_path / "metrics.json").read_text(encoding="utf-8"))
        metrics.update(status="ok", done_declared=True, tool_calls=tool_calls_after,
                       resumed=[{"at": "now", "previous_status": "budget_exhausted", "runner": "pc"}])
        (run_path / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
        return run_path

    return fake


def _chain_types(monkeypatch):
    called = {}
    for name in ("material-preview", "orbit-video", "optimize-glb", "splat"):
        called[name] = _fake_type(monkeypatch, name=name)
    return called


def _summary(client, run_id):
    return next(r for r in client.get("/api/runs").json() if r["run_id"] == run_id)


def test_run_listing_flags_only_a_budget_exhausted_run_as_resumable(client, repo):
    _exhausted_run(repo)
    _exhausted_run(repo, "smoke-cube__sonnet-5-raw__r3__20260713-121212", last="ok")
    spent = _exhausted_run(repo, "smoke-cube__sonnet-5-raw__r4__20260713-131313", tool_calls=5)
    assert _summary(client, EXHAUSTED_ID)["resumable"] is True
    assert _summary(client, "smoke-cube__sonnet-5-raw__r3__20260713-121212")["resumable"] is False
    assert _summary(client, spent.name)["resumable"] is False  # the task's 5 tool calls are all used
    assert _summary(client, FIXTURE_METRICS["run_id"])["resumable"] is False  # the model finished
    assert _summary(client, EXHAUSTED_ID)["resume_count"] == 0


def test_listing_says_why_a_run_stopped_and_how_long_it_worked(client, repo):
    # smoke-cube sets its own budget; a run recorded before stop_reason existed gets it derived
    task = appmod._task_by_id("smoke-cube")
    limit_min, call_limit = task.budget_wall_clock_min, task.budget_tool_calls
    timed = _exhausted_run(repo, loop_s=limit_min * 60 + 30)
    calls = _exhausted_run(repo, "smoke-cube__sonnet-5-raw__r3__20260713-121212", tool_calls=call_limit)
    clean = _summary(client, FIXTURE_METRICS["run_id"])
    old = _summary(client, timed.name)
    assert old["stop_reason"] == "time" and old["model_time_s"] == limit_min * 60 + 30
    assert old["time_limit_s"] == limit_min * 60 and old["tool_call_limit"] == call_limit
    assert old["duration_s"] == 300.0 and old["resumable"] is False
    assert "no working time left" in old["resume_blocker"]  # it used the task's whole current budget
    assert _summary(client, calls.name)["stop_reason"] == "tool_calls"
    assert "no tool calls left" in _summary(client, calls.name)["resume_blocker"]
    assert _summary(client, calls.name)["resumable"] is False
    assert clean["stop_reason"] in ("done", "no_tool_calls", "error", None) and clean["resume_blocker"] is None
    # a recorded stop_reason/budget wins over the derivation
    metrics = json.loads((timed / "metrics.json").read_text(encoding="utf-8"))
    metrics.update(stop_reason="tool_calls", budget={"wall_clock_min": 7, "tool_calls": 9})
    (timed / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    new = _summary(client, timed.name)
    assert (new["stop_reason"], new["time_limit_s"], new["tool_call_limit"]) == ("tool_calls", 420, 9)
    # the run detail carries the same derived fields
    detail = client.get(f"/api/runs/{calls.name}").json()["metrics"]
    assert detail["stop_reason"] == "tool_calls" and detail["time_limit_s"] is not None


def test_a_limit_stopped_run_that_cannot_be_replayed_says_why(client, repo):
    run = _exhausted_run(repo)
    lines = [json.loads(x) for x in (run / "transcript.jsonl").read_text(encoding="utf-8").splitlines()]
    (run / "transcript.jsonl").write_text(
        "\n".join(json.dumps(x) for x in lines if x["type"] != "llm_call") + "\n", encoding="utf-8")
    row = _summary(client, EXHAUSTED_ID)
    assert row["stop_reason"] == "time" and row["resumable"] is False
    assert "predates model-call records" in row["resume_blocker"]


def test_resume_queues_an_eval_class_job_on_the_blender_lane(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _exhausted_run(repo)
    appmod._pause_queue(reason="hold", kind="manual")  # keep it pending so we can read it
    r = client.post(f"/api/runs/{EXHAUSTED_ID}/resume")
    assert r.status_code == 200, r.text
    job = r.json()
    assert job["type"] == "eval-resume" and job["class"] == "eval" and job["lane"] == "blender"
    assert job["subject"] == {"run_id": EXHAUSTED_ID} and job["run_id"] == EXHAUSTED_ID
    assert (job["task"], job["contestant"], job["mode"], job["rep"]) == ("smoke-cube", "sonnet-5", "full", 2)
    assert job["blocked_reason"] == "evals are paused"  # pause rules apply as to an eval
    # an identical request does not queue it twice
    again = client.post(f"/api/runs/{EXHAUSTED_ID}/resume").json()
    assert again["id"] == job["id"] and again["deduped"] is True
    # the run shows a pending job, so run sync waits for it
    assert _summary(client, EXHAUSTED_ID)["pending_jobs"] == 1


def test_resume_is_refused_where_it_must_not_run(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    assert client.post("/api/runs/nope/resume").status_code == 404
    done = client.post(f"/api/runs/{FIXTURE_METRICS['run_id']}/resume")
    assert done.status_code == 409 and done.json()["resumable"] is False
    assert "DONE" in done.json()["error"]
    # a synced copy: the run was made on a runner, which is where it must resume
    _exhausted_run(repo)
    sync = repo / "runs" / ".sync"
    sync.mkdir()
    (sync / f"{EXHAUSTED_ID}.json").write_text(json.dumps({"runner_id": "renderbox-hub"}), encoding="utf-8")
    synced = client.post(f"/api/runs/{EXHAUSTED_ID}/resume")
    assert synced.status_code == 409 and synced.json()["runner"] == "renderbox-hub"
    assert _summary(client, EXHAUSTED_ID)["resumable"] is False  # the listing does not offer what POST refuses
    # another job holds the run
    other = _exhausted_run(repo, "smoke-cube__sonnet-5-raw__r5__20260713-141414")
    appmod._pause_queue(reason="hold", kind="manual")
    appmod._PENDING.append(appmod.Job(id="j99", type="material-preview", subject={"run_id": other.name},
                                      run_id=other.name, job_class="post", enqueued_iso="t"))
    busy = client.post(f"/api/runs/{other.name}/resume")
    assert busy.status_code == 409 and "material-preview" in busy.json()["error"]


def test_resume_needs_the_contestants_provider_key(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch, anthropic=False)
    _exhausted_run(repo)
    r = client.post(f"/api/runs/{EXHAUSTED_ID}/resume")
    assert r.status_code == 400 and "ANTHROPIC_API_KEY" in r.text
    assert not appmod._PENDING


def test_finished_resume_chains_every_post_step_and_a_new_splat_over_stale_outputs(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    run = _exhausted_run(repo)
    (run / "splat").mkdir()
    (run / "splat" / "status.json").write_text(json.dumps({"stage": "done"}), encoding="utf-8")
    (run / "scene.preview.glb").write_bytes(b"old bake")
    (run / "material-preview.json").write_text("{}", encoding="utf-8")
    (run / "scene.web.glb").write_bytes(b"old web")
    assert appmod.splat_chain_wanted(run, appmod.outputs_for(types.SimpleNamespace(deliverable="scene"))) is False  # the old, finished splat would block a new one
    called = _chain_types(monkeypatch)
    calls = []
    monkeypatch.setattr(appmod, "resume_run", _fake_resume(repo, calls))
    assert client.post(f"/api/runs/{EXHAUSTED_ID}/resume").status_code == 200
    q = _drain(client, timeout=15)
    assert calls == [(EXHAUSTED_ID, "smoke-cube", "sonnet-5")]
    ev = next(j for j in q["done"] if j["type"] == "eval-resume")
    assert ev["status"] == "ok" and ev["result"]["resumed"] is True
    children = {j["type"]: j for j in q["done"] if j["parent"] == ev["id"]}
    assert set(children) == {"orbit-video", "optimize-glb", "splat"}  # never the legacy bake
    assert all(j["run_id"] == EXHAUSTED_ID and j["status"] == "ok" for j in children.values())
    assert children["splat"]["class"] == "maintenance"
    assert called["material-preview"] == []
    assert {name: calls_ for name, calls_ in called.items() if name != "material-preview"} == {
        n: [EXHAUSTED_ID] for n in called if n != "material-preview"}
    # stale derived outputs are gone before the chain starts
    for gone in ("splat", "scene.preview.glb", "material-preview.json", "scene.web.glb"):
        assert not (run / gone).exists(), gone


def test_finished_resume_of_a_scene_task_queues_a_new_splat_and_no_glb_steps(client, repo, monkeypatch):
    # A scene task (no deliverable: glb) gets no GLB steps, but FINISH drops its old splat and the chain makes a new one.
    _set_provider_keys(monkeypatch)
    run_id = "cabin-pond__sonnet-5-raw__r2__20260713-111111"
    run = _exhausted_run(repo, run_id)
    metrics = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
    metrics["task"] = "cabin-pond"
    (run / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    (run / "splat").mkdir()
    (run / "splat" / "status.json").write_text(json.dumps({"stage": "done"}), encoding="utf-8")
    called = _chain_types(monkeypatch)
    calls = []

    async def fake(run_path, task, contestant, config, provider, runner=None, **kw):
        calls.append(task.id)
        invalidate_derived_outputs(run_path)
        (run_path / "renders" / "hero.png").write_bytes(b"\x89PNG new")  # the new capture writes no scene.glb
        data = json.loads((run_path / "metrics.json").read_text(encoding="utf-8"))
        data.update(status="ok", done_declared=True, resumed=[{"at": "now", "previous_status": "budget_exhausted", "runner": "pc"}])
        (run_path / "metrics.json").write_text(json.dumps(data), encoding="utf-8")
        return run_path

    monkeypatch.setattr(appmod, "resume_run", fake)
    assert client.post(f"/api/runs/{run_id}/resume").status_code == 200
    q = _drain(client, timeout=15)
    assert calls == ["cabin-pond"]
    ev = next(j for j in q["done"] if j["type"] == "eval-resume")
    assert ev["status"] == "ok"
    children = {j["type"] for j in q["done"] if j["parent"] == ev["id"]}
    assert "splat" in children
    assert not children & {"material-preview", "optimize-glb"}
    assert called["splat"] == [run_id] and called["material-preview"] == [] and called["optimize-glb"] == []
    assert not (run / "scene.glb").exists()


def test_resume_errors_end_the_job_without_post_steps(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _exhausted_run(repo)
    called = _chain_types(monkeypatch)

    async def refuses(*a, **kw):
        raise ResumeError("no working time left")

    monkeypatch.setattr(appmod, "resume_run", refuses)
    client.post(f"/api/runs/{EXHAUSTED_ID}/resume")
    q = _drain(client)
    (job,) = q["done"]
    assert job["status"] == "error" and "no working time left" in job["error"]

    async def stopped(*a, **kw):
        raise ResumeNotStarted("cancelled", ["run cancelled by operator"])

    monkeypatch.setattr(appmod, "resume_run", stopped)
    appmod._DONE.clear()
    client.post(f"/api/runs/{EXHAUSTED_ID}/resume")
    (job,) = _drain(client)["done"]
    assert job["status"] == "cancelled"
    assert all(calls == [] for calls in called.values())  # nothing changed, so nothing is rebuilt


def test_a_rolled_back_finish_attempt_ends_the_job_without_post_steps_and_the_run_stays_finishable(
        client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    run = _exhausted_run(repo)
    called = _chain_types(monkeypatch)

    async def hangs(run_path, *a, **kw):
        # what the harness leaves behind: the run as before, the attempt recorded
        data = json.loads((run_path / "metrics.json").read_text(encoding="utf-8"))
        data["resumed"] = [{"at": "now", "outcome": "hang", "rolled_back": True}]
        (run_path / "metrics.json").write_text(json.dumps(data), encoding="utf-8")
        raise ResumeAttemptFailed("hang", ["tool call timed out: execute_blender_code"])

    monkeypatch.setattr(appmod, "resume_run", hangs)
    client.post(f"/api/runs/{EXHAUSTED_ID}/resume")
    (job,) = _drain(client)["done"]
    assert job["status"] == "error" and "rolled back" in job["error"] and "can be finished again" in job["error"]
    assert all(calls == [] for calls in called.values())  # nothing changed, so nothing is rebuilt
    row = _summary(client, run.name)
    assert row["resumable"] is True  # a rolled-back attempt does not use up the run
    assert row["resume_count"] == 0  # ... and does not count as a continuation
    assert row["last_resume_outcome"] == {"outcome": "hang", "rolled_back": True, "at": "now"}


def test_an_eval_resume_obeys_the_eval_rules_while_it_runs(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _exhausted_run(repo)
    gate = threading.Event()
    inner = _fake_resume(repo, [])

    async def blocking(run_path, *a, **kw):
        while not gate.is_set():
            await asyncio.sleep(0.02)
        return await inner(run_path, *a, **kw)

    monkeypatch.setattr(appmod, "resume_run", blocking)
    _chain_types(monkeypatch)
    job = client.post(f"/api/runs/{EXHAUSTED_ID}/resume").json()
    assert _wait(lambda: appmod._CURRENT is not None and appmod._CURRENT.id == job["id"])
    # a key cannot be swapped under a running eval-resume, exactly as under an eval
    assert client.delete("/api/settings/anthropic").status_code == 409
    # a queued eval-resume makes maintenance yield, and it is a running eval for pause purposes
    assert client.get("/api/queue").json()["running"]["type"] == "eval-resume"
    assert appmod._lane(appmod._CURRENT) == "blender"
    gate.set()
    _drain(client, timeout=15)


def test_a_waiting_eval_resume_preempts_maintenance(repo):
    _reset_memory()
    resume_job = appmod.Job(id="j1", type="eval-resume", subject={"run_id": "x"}, run_id="x", job_class="eval",
                            enqueued_iso="t")
    assert appmod._eval_waiting() is False
    appmod._PENDING.append(resume_job)
    assert appmod._eval_waiting() is True
    appmod._pause_queue(reason="hold", kind="manual")
    assert appmod._eval_waiting() is False  # the pause holds it, like an eval


def test_restart_never_reruns_an_interrupted_eval_resume():
    jobs = [{"id": "j1", "type": "eval-resume", "status": "running", "job_class": "eval"},
            {"id": "j2", "type": "eval-resume", "status": "pending", "job_class": "eval"}]
    pending, done = job_store.recover(jobs)
    assert [j["id"] for j in pending] == ["j2"]
    assert done[0]["status"] == "error" and done[0]["error"] == job_store.EVAL_INTERRUPTED


def test_progress_ignores_the_runs_old_transcript_until_the_resume_event(repo):
    run = _exhausted_run(repo)
    job = appmod.Job(id="j1", type="eval-resume", subject={"run_id": run.name}, run_id=run.name,
                     task="smoke-cube", contestant="sonnet-5", job_class="eval", status="running",
                     started_iso="2026-11-30T02:00:00+00:00")
    from console import job_progress
    job_progress.reset_transcript_folds()
    before = appmod._live_job_progress(job)
    assert before["phase"] == "starting" and before["capture_stage"] is None  # not "capturing" the old scene
    with (run / "transcript.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({"type": "resume", "ts": "2026-11-30T02:00:30+00:00"}) + "\n")
    after = appmod._live_job_progress(job)
    assert after["phase"] == "modeling" and after["activity"] == "Waiting on model response"


def test_job_types_know_the_eval_resume_type(client):
    assert job_types.is_eval_type("eval") and job_types.is_eval_type("eval-resume")
    assert not job_types.is_eval_type("splat")
    # it has its own endpoint, like evals: the generic jobs endpoint names it
    r = client.post("/api/jobs", json={"type": "eval-resume", "subject": {"runs": ["x"]}})
    assert r.status_code == 400 and "/resume" in r.json()["error"]


def _dead_pid() -> int:
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait()
    return proc.pid


USAGE_LIMIT = "specified API usage limits: you will regain access on 2026-12-01"


def test_a_provider_error_before_any_work_fails_the_job_and_pauses_the_queue(client, repo, monkeypatch):  # I3
    _set_provider_keys(monkeypatch)
    _exhausted_run(repo)
    called = _chain_types(monkeypatch)

    async def capped(*a, **kw):
        raise ResumeAttemptFailed("model_error", ["provider call failed: 400 " + USAGE_LIMIT])

    monkeypatch.setattr(appmod, "resume_run", capped)
    client.post(f"/api/runs/{EXHAUSTED_ID}/resume")
    (job,) = _drain(client)["done"]
    assert job["status"] == "error" and "usage limits" in job["error"]
    assert appmod._PAUSED_REASON  # FINISH SELECTED stops at the spend cap instead of burning on
    assert all(calls == [] for calls in called.values())  # nothing was re-captured, no splat was queued


def test_a_provider_error_after_kept_work_still_fails_the_job_and_chains_the_post_steps(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _exhausted_run(repo)
    called = _chain_types(monkeypatch)
    inner = _fake_resume(repo, [])

    async def partial(run_path, *a, **kw):
        await inner(run_path, *a, **kw)
        data = json.loads((run_path / "metrics.json").read_text(encoding="utf-8"))
        data.update(status="ok", done_declared=False, resumed=[
            {"at": "now", "outcome": "model_error", "scene_changed": True, "errors": [USAGE_LIMIT]}])
        (run_path / "metrics.json").write_text(json.dumps(data), encoding="utf-8")
        return run_path

    monkeypatch.setattr(appmod, "resume_run", partial)
    client.post(f"/api/runs/{EXHAUSTED_ID}/resume")
    q = _drain(client, timeout=15)
    ev = next(j for j in q["done"] if j["type"] == "eval-resume")
    assert ev["status"] == "error" and "usage limits" in ev["error"] and ev["result"]["resumed"] is True
    assert appmod._PAUSED_REASON
    assert {j["type"] for j in q["done"] if j["parent"] == ev["id"]} >= {"orbit-video", "splat"}  # new scene


def test_startup_undoes_a_finish_attempt_a_restart_caught_open(client, repo, monkeypatch):  # I2
    run = _exhausted_run(repo)
    before = {p.name: p.read_bytes() for p in (run / "transcript.jsonl", run / "scene.blend")}
    ctx = types.SimpleNamespace(run_path=run, runner="pc", transcript_size_before=0)
    attempt = ResumeAttempt(ctx)
    attempt.begin()
    info_path = attempt.dir / "attempt.json"
    info = json.loads(info_path.read_text(encoding="utf-8"))
    info_path.write_text(json.dumps({**info, "pid": _dead_pid(), "process_started": None}), encoding="utf-8")
    with (run / "transcript.jsonl").open("a", encoding="utf-8") as fh:
        fh.write('{"type": "resume"}\n{"type": "tool_call"')
    (run / "scene.blend").write_bytes(b"saved over by the model")
    assert _summary(client, run.name)["resumable"] is False
    assert "in progress" in _summary(client, run.name)["resume_blocker"]
    monkeypatch.setattr(appmod.capabilities, "warm", lambda *a, **k: None)
    appmod._queue_startup()  # the console starting (or the runner agent restarting it)
    assert not (run / ATTEMPT_DIR).exists()
    assert {p.name: p.read_bytes() for p in (run / "transcript.jsonl", run / "scene.blend")} == before
    row = _summary(client, run.name)
    assert row["resumable"] is True and row["last_resume_outcome"]["outcome"] == "interrupted"


def test_a_live_attempt_is_left_alone_at_startup_and_never_enters_the_run_sync(client, repo, monkeypatch):  # N1
    from console import lan_sync
    run = _exhausted_run(repo)
    clean = lan_sync._compute_fingerprint(run)
    attempt = ResumeAttempt(types.SimpleNamespace(run_path=run, runner="pc", transcript_size_before=0))
    attempt.begin()  # owned by this running process
    (attempt.dir / "staging" / "renders" / "hero.png").write_bytes(b"half captured")
    with (run / "transcript.jsonl").open("a", encoding="utf-8") as fh:
        fh.write('{"type": "resume"}\n')
    grown = (run / "transcript.jsonl").read_bytes()
    # staging and the record never count towards the fingerprint, so a marker cannot make a run look changed
    # (the transcript did grow, so compare against a run with only that change)
    assert lan_sync._compute_fingerprint(run) != clean
    (attempt.dir / "staging" / "renders" / "more.png").write_bytes(b"x")
    with_more = lan_sync._compute_fingerprint(run)
    (attempt.dir / "staging" / "renders" / "more.png").unlink()
    assert lan_sync._compute_fingerprint(run) == with_more
    monkeypatch.setattr(appmod.capabilities, "warm", lambda *a, **k: None)
    appmod._queue_startup()
    assert attempt.dir.exists() and (run / "transcript.jsonl").read_bytes() == grown


def test_the_listing_parses_each_task_once_not_once_per_run_per_poll(client, repo, monkeypatch):
    for n in range(5):
        _exhausted_run(repo, f"smoke-cube__sonnet-5-raw__r{n + 2}__2026071{n}-111111")
    calls = []
    real = appmod.load_task
    monkeypatch.setattr(appmod, "load_task", lambda path: (calls.append(path.name), real(path))[1])
    appmod._TASK_LISTING_CACHE.clear()
    appmod._RUN_STOP_CACHE.clear()
    first = client.get("/api/runs").json()
    assert calls.count("smoke-cube.md") == 1  # five runs, one parse
    client.get("/api/runs")
    assert calls.count("smoke-cube.md") == 1  # a second poll parses nothing
    assert sum(1 for row in first if row["resumable"]) == 5


def test_a_changed_task_file_is_picked_up_by_the_listing(client, repo):
    run = _exhausted_run(repo, loop_s=100.0)
    assert _summary(client, run.name)["tool_call_limit"] == 5  # no recorded budget: the task's
    path = appmod.tasks_dir() / "smoke-cube.md"
    path.write_text(path.read_text(encoding="utf-8").replace("tool_calls: 5,", "tool_calls: 9,"), encoding="utf-8")
    assert _summary(client, run.name)["tool_call_limit"] == 9  # the file's size changed, so the cache is not served


def test_a_run_whose_files_changed_is_not_served_from_the_listing_cache(client, repo):
    run = _exhausted_run(repo)
    assert _summary(client, run.name)["resumable"] is True
    # a FINISH finished: the transcript now ends differently, and the listing must follow at once
    events = [json.loads(line) for line in (run / "transcript.jsonl").read_text(encoding="utf-8").splitlines()]
    events[-1]["status"] = "ok"
    (run / "transcript.jsonl").write_text("\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8")
    assert _summary(client, run.name)["resumable"] is False
    metrics = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
    metrics["resume_blocked"] = "x"
    (run / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    # an open FINISH attempt shows at once, too
    events[-1]["status"] = "budget_exhausted"
    (run / "transcript.jsonl").write_text("\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8")
    assert "x" in _summary(client, run.name)["resume_blocker"]


def test_startup_warms_the_run_listing_off_the_event_loop(client, repo, monkeypatch):
    _exhausted_run(repo)
    called = threading.Event()
    monkeypatch.setattr(appmod, "list_runs", lambda: called.set())
    monkeypatch.setattr(appmod.capabilities, "warm", lambda *a, **k: None)
    appmod._queue_startup()
    assert called.wait(5)
