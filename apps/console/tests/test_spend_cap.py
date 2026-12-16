"""User intent: pin the monthly-allowance rule (shared fixture with the Eval Lab) and prove the console starts
no NEW paid work on a key at or over its allowance - refused at enqueue, held while queued, released when the
month rolls over or the allowance changes - while running jobs and non-paid jobs are never touched.
"""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

import console.app as appmod
import console.key_slots as slots
import console.runner_secrets as secrets
from console import spend_cap
from test_app import FIXTURE_METRICS, _set_provider_keys, client, repo  # noqa: F401  (fixtures)
from test_job_queue import _reset_memory

CASES = json.loads((Path(__file__).resolve().parents[2] / "web" / "lib" / "__fixtures__"
                    / "spendAllowanceCases.json").read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_rule_matches_the_shared_fixture(case):
    now = datetime.fromisoformat(case["now"].replace("Z", "+00:00"))
    totals = spend_cap.month_spend(case["runs"], now)
    status = spend_cap.key_status(case["route"], case["activeKey"], case["slots"].get(case["route"], []), totals)
    expect = case["expect"]
    assert status["allowance_usd"] == expect["allowanceUsd"]
    assert status["month_usd"] == pytest.approx(expect["monthUsd"])
    assert status["blocked"] is expect["blocked"]
    assert status["reason"] == expect["reason"]


# --- the console -------------------------------------------------------------------------------------------

OPENAI_RUN = "smoke-cube__gpt-5-2-raw__r1__{stamp}"


def _spent(repo, cost, *, route="openai", key=None, when=None, n=[0]):
    """A finished run that billed `cost` on a route's key, started now (this UTC month) unless `when` says."""
    n[0] += 1
    when = when or datetime.now(timezone.utc)
    run_id = f"smoke-cube__gpt-5-2-raw__r{n[0]}__{when:%Y%m%d-%H%M%S}"
    run = repo / "runs" / run_id
    run.mkdir(parents=True)
    metrics = {**FIXTURE_METRICS, "run_id": run_id, "slug": "gpt-5.2/raw", "model": "openai/gpt-5.2",
               "cost_usd": cost, "provider_route": route, "provider_key": key,
               "started_at": when.isoformat()}
    (run / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    return run_id


@pytest.fixture
def keys(repo, monkeypatch):
    monkeypatch.setattr(secrets, "_protect_with_dpapi", lambda value: "dpapi:" + value[::-1])
    monkeypatch.setattr(secrets, "_unprotect_with_dpapi", lambda blob: blob.strip()[len("dpapi:"):][::-1])
    _set_provider_keys(monkeypatch)
    return repo


def _openai_allowance(allowance):
    slots.save_slot_key("openai", "sk-openai-test-0123456789abcdef", slot_id="default", allowance_usd=allowance)
    appmod._spend_changed()


def _launch(client, slug="gpt-5.2"):
    return client.post("/api/runs", json={"task": "smoke-cube", "contestant": slug})


def test_launch_is_refused_over_the_allowance_naming_key_and_spend(client, keys):
    _openai_allowance(90)
    _spent(keys, 90.12)
    response = _launch(client)
    assert response.status_code == 409
    body = response.json()
    assert "OpenAI key 'OpenAI' is over its $90 monthly allowance ($90.12 recorded this month)" in body["error"]
    assert body["spend_blocked"][0]["route"] == "openai" and body["spend_blocked"][0]["allowance_usd"] == 90
    assert client.get("/api/queue").json()["counts"]["pending"] == 0


def test_launch_under_the_allowance_and_other_routes_still_work(client, keys):
    _openai_allowance(90)
    _spent(keys, 89.0)
    assert _launch(client).status_code == 200
    assert _launch(client, "sonnet-5").status_code == 200  # anthropic's key is not over anything


def test_no_allowance_means_no_limit_and_zero_blocks_everything(client, keys):
    named = slots.save_slot_key("openai", "sk-openai-test-0123456789abcdef", name="OpenAI free", activate=True)
    _spent(keys, 5000, key={"id": named["id"], "name": "OpenAI free"})
    assert _launch(client).status_code == 200  # a named key with no allowance has no limit
    slots.update_key_slot("openai", named["id"], allowance_usd=0)
    appmod._spend_changed()
    refused = _launch(client)
    assert refused.status_code == 409 and "$0 monthly allowance" in refused.json()["error"]


def test_batch_refuses_when_any_contestant_key_is_over(client, keys):
    _openai_allowance(10)
    _spent(keys, 10)
    response = client.post("/api/batch", json={"tasks": ["smoke-cube"], "contestants": ["sonnet-5", "gpt-5.2"]})
    assert response.status_code == 409
    assert response.json()["spend_blocked"][0]["contestants"] == ["gpt-5.2"]
    assert client.get("/api/queue").json()["counts"]["pending"] == 0


def test_last_months_spend_does_not_count(client, keys):
    _openai_allowance(90)
    _spent(keys, 500, when=datetime(2020, 1, 5, 12, 0, tzinfo=timezone.utc))
    assert _launch(client).status_code == 200


def test_a_named_key_is_judged_by_its_own_allowance(client, keys):
    _openai_allowance(5)
    named = slots.save_slot_key("openai", "sk-openai-second-0123456789abcdef", name="OpenAI 200",
                                allowance_usd=200, activate=True)
    _spent(keys, 50)  # billed the default key: the active named key is untouched
    assert _launch(client).status_code == 200
    _spent(keys, 200, key={"id": named["id"], "name": "OpenAI 200"})
    assert _launch(client).status_code == 409


def test_pending_eval_is_held_then_starts_when_the_allowance_is_raised(client, keys, monkeypatch):
    _reset_memory()
    _openai_allowance(100)
    started = []

    async def fake_run(job, lane):  # the scheduler would start it: record instead of running Blender
        started.append(job.id)

    job = appmod._enqueue("smoke-cube", "gpt-5.2")
    _spent(keys, 100.5)  # the key went over after it was queued
    live = appmod._live_ids()
    assert appmod._eligible(job, "blender", live, False, set()) is False
    assert appmod._pick("blender") is None
    reason = appmod._job_dict(job)["blocked_reason"]
    assert "over its $100 monthly allowance" in reason and "starts by itself" in reason
    assert appmod._spend_wake_seconds() == appmod._SPEND_RECHECK_S
    assert appmod._eval_waiting() is False  # a held eval does not make maintenance yield

    _openai_allowance(150)  # raising the allowance releases it with no other action
    assert appmod._pick("blender") is job
    assert appmod._job_dict(job)["blocked_reason"] is None
    assert appmod._spend_wake_seconds() is None
    _openai_allowance(0)
    assert appmod._pick("blender") is None
    _openai_allowance(500)
    assert appmod._pick("blender") is job
    appmod._PENDING.clear()


def test_a_held_eval_does_not_block_other_routes_or_non_paid_jobs(client, keys):
    _reset_memory()
    _openai_allowance(10)
    _spent(keys, 11)
    held = appmod._enqueue("smoke-cube", "gpt-5.2")
    free = appmod._enqueue("smoke-cube", "sonnet-5")
    assert appmod._pick("blender") is free
    post = appmod.Job(id="jx", type="rerender", subject={"run_id": "x"}, job_class="post", run_id="x")
    assert appmod._spend_hold(post) is None
    assert appmod._job_dict(held)["blocked_reason"] and not appmod._job_dict(free)["blocked_reason"]
    appmod._PENDING.clear()


def test_month_rollover_releases_the_hold(keys, monkeypatch):
    _reset_memory()
    _openai_allowance(10)
    _spent(keys, 11, when=datetime(2026, 11, 30, 23, 0, tzinfo=timezone.utc))
    job = appmod._enqueue("smoke-cube", "gpt-5.2")
    november = _ctx_at(datetime(2026, 11, 30, 23, 30, tzinfo=timezone.utc))
    december = _ctx_at(datetime(2026, 12, 1, 0, 1, tzinfo=timezone.utc))
    assert appmod._spend_hold(job, november) is not None
    assert appmod._spend_hold(job, december) is None
    appmod._PENDING.clear()


def _ctx_at(moment):
    return appmod._SpendCtx(moment)


def test_finish_is_refused_over_the_allowance(client, keys):
    from test_eval_resume import _exhausted_run
    run = _exhausted_run(keys, "smoke-cube__gpt-5-2-raw__r9__20260713-111111")
    metrics = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
    metrics.update(slug="gpt-5.2/raw", model="openai/gpt-5.2", provider_route="openai")
    (run / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    _openai_allowance(1)
    _spent(keys, 2)
    response = client.post(f"/api/runs/{run.name}/resume")
    assert response.status_code == 409 and "monthly allowance" in response.json()["error"]
    assert client.get("/api/queue").json()["counts"]["pending"] == 0


# --- deleted and archived runs were billed: they keep counting ----------------------------------------------

def _ledger_lines(repo):
    path = appmod._spend_ledger_path()
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []


def test_deleting_a_run_writes_the_ledger_first_and_the_cap_keeps_counting_it(client, keys):
    _openai_allowance(90)
    run_id = _spent(keys, 90.12)
    assert client.delete(f"/api/runs/{run_id}").status_code == 200
    assert not (keys / "runs" / run_id).exists()
    (line,) = _ledger_lines(keys)
    assert line["run_id"] == run_id and line["route"] == "openai" and line["key_slot"] == "default"
    assert line["cost_usd"] == pytest.approx(90.12)
    assert line["month"] == datetime.now(timezone.utc).strftime("%Y-%m") and line["deleted_at"]
    assert _launch(client).status_code == 409  # the deleted run's spend still counts


def test_batch_delete_records_every_run_and_a_costless_run_records_nothing(client, keys):
    _openai_allowance(90)
    first, second = _spent(keys, 50), _spent(keys, 40.5)
    free = _spent(keys, None)
    body = client.post("/api/runs/delete-batch", json={"run_ids": [first, second, free]}).json()
    assert sorted(body["deleted"]) == sorted([first, second, free]) and body["errors"] == {}
    assert sorted(line["run_id"] for line in _ledger_lines(keys)) == sorted([first, second])
    assert _launch(client).status_code == 409


def test_a_ledger_that_cannot_be_written_blocks_the_delete(client, keys, monkeypatch):
    run_id = _spent(keys, 3.0)

    def broken(path, entries):
        raise OSError("disk full")

    monkeypatch.setattr(spend_cap, "append_ledger", broken)
    response = client.delete(f"/api/runs/{run_id}")
    assert response.status_code == 500 and "nothing deleted" in response.json()["error"]
    assert (keys / "runs" / run_id / "metrics.json").exists()
    batch = client.post("/api/runs/delete-batch", json={"run_ids": [run_id]}).json()
    assert batch["deleted"] == [] and "nothing deleted" in batch["errors"][run_id]


def test_an_archived_run_still_counts_toward_the_allowance(client, keys):
    _openai_allowance(90)
    run_id = _spent(keys, 95)
    (keys / "runs" / "_archive").mkdir()
    (keys / "runs" / run_id).rename(keys / "runs" / "_archive" / run_id)
    assert _launch(client).status_code == 409


def test_a_run_in_both_the_listing_and_the_ledger_counts_once(client, keys):
    _openai_allowance(90)
    run_id = _spent(keys, 60)
    spend_cap.append_ledger(appmod._spend_ledger_path(), [spend_cap.ledger_entry(
        run_id, json.loads((keys / "runs" / run_id / "metrics.json").read_text("utf-8")), datetime.now(timezone.utc))])
    assert _launch(client).status_code == 200  # 60, not 120
    assert [row["run_id"] for row in appmod._spend_rows()].count(run_id) == 1


def test_a_torn_ledger_line_is_skipped(keys):
    path = appmod._spend_ledger_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    good = spend_cap.ledger_entry("a__b__r1__20261201-000000", {"cost_usd": 2.0, "provider_route": "openai"},
                                  datetime.now(timezone.utc))
    path.write_text(json.dumps(good) + "\n{\"run_id\": \"torn\n", encoding="utf-8")
    assert [row["run_id"] for row in spend_cap.read_ledger(path)] == ["a__b__r1__20261201-000000"]


def test_spend_extra_lists_archived_and_deleted_but_not_live_runs(client, keys):
    live = _spent(keys, 1.0)
    gone = _spent(keys, 2.0)
    archived = _spent(keys, 3.0)
    (keys / "runs" / "_archive").mkdir()
    (keys / "runs" / archived).rename(keys / "runs" / "_archive" / archived)
    client.delete(f"/api/runs/{gone}")
    body = client.get("/api/spend/extra").json()
    assert [row["run_id"] for row in body["archived"]] == [archived]
    assert [row["run_id"] for row in body["deleted"]] == [gone]
    assert body["deleted"][0]["cost_usd"] == 2.0 and body["deleted"][0]["provider_route"] == "openai"
    assert live not in {row["run_id"] for row in body["archived"] + body["deleted"]}


# --- one key, many runners: the Eval Lab's fleet totals raise what this console enforces --------------------

def _push_fleet(client, usd, *, key="default", month=None):
    month = month or datetime.now(timezone.utc).strftime("%Y-%m")
    return client.post("/api/spend/fleet", json={"month": month, "totals": [{"route": "openai", "key": key, "usd": usd}]})


def test_local_15_plus_fleet_95_holds_a_queued_eval_at_a_90_allowance(client, keys):
    _reset_memory()
    _openai_allowance(90)
    _spent(keys, 15)
    job = appmod._enqueue("smoke-cube", "gpt-5.2")
    assert appmod._pick("blender") is job  # this runner alone is at $15: it would start it
    appmod._PENDING.clear()
    job = appmod._enqueue("smoke-cube", "gpt-5.2")
    assert _push_fleet(client, 95).status_code == 200
    assert appmod._pick("blender") is None
    reason = appmod._job_dict(job)["blocked_reason"]
    assert "over its $90 monthly allowance" in reason
    assert "$95.00 this month across all runners, pushed by the Eval Lab; this runner recorded $15.00" in reason
    assert appmod._spend_wake_seconds() == appmod._SPEND_RECHECK_S
    appmod._PENDING.clear()


def test_a_launch_is_refused_on_the_fleet_number_and_says_so(client, keys):
    _openai_allowance(90)
    _spent(keys, 15)
    assert _launch(client).status_code == 200
    _reset_memory()
    _push_fleet(client, 95)
    refused = _launch(client)
    assert refused.status_code == 409
    assert "across all runners, pushed by the Eval Lab; this runner recorded $15.00" in refused.json()["error"]
    status = refused.json()["spend_blocked"][0]
    assert status["decided_by"] == "fleet" and status["month_usd"] == 95 and status["local_month_usd"] == 15


def test_a_lower_fleet_total_never_releases_what_local_spend_blocks(client, keys):
    _openai_allowance(90)
    _spent(keys, 91)
    _push_fleet(client, 20)
    refused = _launch(client)
    assert refused.status_code == 409 and "recorded this month" in refused.json()["error"]
    assert refused.json()["spend_blocked"][0]["decided_by"] == "local"


def test_a_stale_or_last_months_push_is_ignored(client, keys):
    _openai_allowance(90)
    _push_fleet(client, 95)
    path = appmod._spend_fleet_path()
    data = json.loads(path.read_text("utf-8"))
    data["pushed_at"] = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat()
    path.write_text(json.dumps(data), encoding="utf-8")
    appmod._spend_changed()
    assert _launch(client).status_code == 200  # 25 h old: only local spend counts
    assert client.get("/api/spend/fleet").json()["active"] is False
    data["pushed_at"] = datetime.now(timezone.utc).isoformat()
    data["month"] = "2020-01"
    path.write_text(json.dumps(data), encoding="utf-8")
    appmod._spend_changed()
    _reset_memory()
    assert _launch(client).status_code == 200
    refused = _push_fleet(client, 95, month="2020-01")
    assert refused.status_code == 400  # a push for another month is refused, not stored


def test_fleet_totals_apply_per_key_and_bad_pushes_are_rejected(client, keys):
    named = slots.save_slot_key("openai", "sk-openai-second-0123456789abcdef", name="OpenAI 200",
                                allowance_usd=200, activate=True)
    _push_fleet(client, 500)  # the DEFAULT key's fleet spend: the active named key is unaffected
    assert _launch(client).status_code == 200
    _reset_memory()
    _push_fleet(client, 250, key="name:openai 200")
    assert _launch(client).status_code == 409
    assert client.post("/api/spend/fleet", json={"month": "bad", "totals": []}).status_code == 422
    assert _push_fleet(client, -1).status_code == 422


# --- only an allowance set on the slot is enforced -----------------------------------------------------------

def test_the_default_keys_display_budget_is_never_enforced(client, keys):
    # No allowance on the default slot: the Eval Lab shows a $100 guide bar, but nothing is refused.
    slots.save_slot_key("openai", "sk-openai-test-0123456789abcdef", slot_id="default", allowance_usd=None)
    appmod._spend_changed()
    _spent(keys, 5000)
    assert _launch(client).status_code == 200
    assert appmod._SpendCtx().status("openai")["allowance_usd"] is None


# --- the scheduler survives a failing wake check -------------------------------------------------------------

def test_a_failing_spend_wake_check_does_not_end_the_worker_loop(monkeypatch):
    import asyncio
    _reset_memory()

    def broken():
        raise PermissionError("iterdir denied")

    monkeypatch.setattr(appmod, "_spend_wake_seconds", broken)
    assert appmod._next_wake_seconds() is None  # nothing pending: nothing to recheck
    appmod._PENDING.append(appmod.Job(id="jx", type="eval", subject={}, job_class="eval"))
    assert appmod._next_wake_seconds() == appmod._SPEND_RECHECK_S  # something waits: look again later
    appmod._PENDING.clear()

    async def run_loop():
        appmod._WAKE = asyncio.Event()
        await asyncio.wait_for(appmod._worker_loop(), timeout=5)

    asyncio.run(run_loop())  # exits cleanly (nothing running, nothing pending) instead of raising
