"""User intent: the console offers the generated animate variants as tasks (listing, version tracking, launch) so every
non-animated task can be animated from its own finished run, and an id like "brig-at-sunrise~animate" works wherever a
task id does."""
import json

import pytest
from fastapi.testclient import TestClient

import console.app as appmod
from console.app import app
from test_app import FIXTURE_METRICS, _set_provider_keys, repo  # noqa: F401  (repo is a fixture)

TEMPLATE = """---
kind: animate
template_version: v1
category: animation
skill: animation
animation: {frames: 120, fps: 24}
capture: video
budget: {tool_calls: 200}
modes: [full]
---
Open scene from "{base_title}".

{hint_line}

Runs frame 1 to {frames} at {fps} fps.
"""

ANIMATED_TASK = (
    "id: wave-grid\ntitle: Wave grid\ncategory: animation\ndifficulty: 2\ncapture: video\n"
    "---\nWave.\n")


@pytest.fixture
def client(repo):  # noqa: F811
    with TestClient(app) as c:
        yield c


@pytest.fixture
def variants_repo(repo):  # noqa: F811
    (repo / "tasks" / "_variants").mkdir()
    (repo / "tasks" / "_variants" / "animate.md").write_text(TEMPLATE, encoding="utf-8")
    (repo / "tasks" / "wave-grid.md").write_text(ANIMATED_TASK, encoding="utf-8")
    return repo


def test_tasks_list_offers_a_variant_for_every_non_animated_task(client, variants_repo):
    tasks = {t["id"]: t for t in client.get("/api/tasks").json()}
    assert {"smoke-cube~animate", "cabin-pond~animate"} <= set(tasks)
    assert "wave-grid~animate" not in tasks  # already animated
    variant = tasks["smoke-cube~animate"]
    assert variant["variant"] == "animate" and variant["base_task"] == "smoke-cube"
    assert variant["depends_on"] == "smoke-cube" and variant["modes"] == ["full"]
    assert variant["category"] == "animation" and variant["title"] == "A single cube · animated"
    assert tasks["smoke-cube"]["variant"] is None and tasks["smoke-cube"]["base_task"] is None
    # a variant hands in the film; the scene it starts from is not its deliverable
    assert variant["deliverable"] == "video" and tasks["smoke-cube"]["deliverable"] != "video"


def test_tasks_list_without_a_template_offers_no_variants(client, repo):  # noqa: F811
    assert {t["id"] for t in client.get("/api/tasks").json()} == {"smoke-cube", "cabin-pond"}


def test_current_prompt_versions_cover_variants(variants_repo):
    versions = appmod._current_prompt_versions()
    assert versions["smoke-cube~animate"] == ("v1", None)
    assert "wave-grid~animate" not in versions


def test_find_task_resolves_variants_and_rejects_bad_ids(variants_repo):
    assert appmod._find_task("cabin-pond~animate").base_task == "cabin-pond"
    assert appmod._task_by_id("cabin-pond~animate").id == "cabin-pond~animate"
    for bad in ("wave-grid~animate", "smoke-cube~animate~animate", "smoke-cube~wiggle", "nope~animate"):
        assert appmod._find_task(bad) is None


def test_run_listing_finds_the_task_of_a_variant_run(variants_repo):
    task, _sig = appmod._listing_task("smoke-cube~animate")
    assert task is not None and task.variant == "animate"
    template = variants_repo / "tasks" / "_variants" / "animate.md"
    sig_before = appmod._listing_task("smoke-cube~animate")[1]
    template.write_text(TEMPLATE + "\nMore.\n", encoding="utf-8")
    assert appmod._listing_task("smoke-cube~animate")[1] != sig_before  # a template edit refreshes variants


# --- Launching from a run (H4) ---------------------------------------------------------------------------

SOURCE = "smoke-cube__gpt-5.2__r1__20261101-000000"


def _source_run(repo, run_id=SOURCE, *, task="smoke-cube", slug="gpt-5.2", status="ok", blend=b"BLENDER-cube"):
    run = repo / "runs" / run_id
    run.mkdir(parents=True)
    (run / "metrics.json").write_text(json.dumps({
        "run_id": run_id, "task": task, "slug": slug, "status": status, "mode": "full",
        "finished_at": "2026-11-01T00:00:00"}), encoding="utf-8")
    if blend is not None:
        (run / "scene.blend").write_bytes(blend)
    return run


@pytest.fixture
def launch(client, variants_repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    return client


def test_launch_from_a_run_queues_a_job_pinned_to_it(launch, variants_repo):
    _source_run(variants_repo)
    r = launch.post("/api/runs", json={"task": "smoke-cube~animate", "contestant": "gpt-5.2", "source_run": SOURCE})
    assert r.status_code == 200
    job = r.json()
    assert job["source_run_id"] == SOURCE and job["task"] == "smoke-cube~animate"
    assert job["variant"] == "animate" and job["base_task"] == "smoke-cube"
    assert appmod._PENDING[0].source_run_id == SOURCE


def test_launch_without_a_source_uses_the_newest_finished_run(launch, variants_repo):
    r = launch.post("/api/runs", json={"task": "smoke-cube~animate", "contestant": "gpt-5.2"})
    assert r.status_code == 400 and "run 'smoke-cube' for this contestant first" in r.json()["error"]
    _source_run(variants_repo)
    r = launch.post("/api/runs", json={"task": "smoke-cube~animate", "contestant": "gpt-5.2"})
    assert r.status_code == 200 and r.json()["source_run_id"] is None


@pytest.mark.parametrize("kwargs,why", [
    ({"run_id": "nope__gpt-5.2__r1__x"}, "was not found"),
    ({"task": "cabin-pond"}, "is a run of 'cabin-pond', not of 'smoke-cube'"),
    ({"slug": "sonnet-5"}, "was made by 'sonnet-5', not 'gpt-5.2'"),
    ({"status": "model_error"}, "ended with status 'model_error'"),
    ({"blend": None}, "saved no scene.blend"),
])
def test_launch_with_a_bad_source_is_a_400_naming_why(launch, variants_repo, kwargs, why):
    run_id = kwargs.pop("run_id", SOURCE)
    if run_id == SOURCE:
        _source_run(variants_repo, **kwargs)
    r = launch.post("/api/runs", json={"task": "smoke-cube~animate", "contestant": "gpt-5.2", "source_run": run_id})
    assert r.status_code == 400 and why in r.json()["error"], r.json()
    assert appmod._PENDING == []


def test_an_archived_source_is_refused(launch, variants_repo):
    archived = variants_repo / "runs" / "_archive"
    archived.mkdir()
    (archived / SOURCE).mkdir()
    r = launch.post("/api/runs", json={"task": "smoke-cube~animate", "contestant": "gpt-5.2", "source_run": SOURCE})
    assert r.status_code == 400 and "is archived" in r.json()["error"]


def test_source_run_on_a_task_that_starts_from_nothing_is_a_400(launch, variants_repo):
    _source_run(variants_repo)
    r = launch.post("/api/runs", json={"task": "smoke-cube", "contestant": "gpt-5.2", "source_run": SOURCE})
    assert r.status_code == 400 and "starts from nothing" in r.json()["error"]


def test_bad_variant_ids_say_why(launch):
    gone = launch.post("/api/runs", json={"task": "nope~animate", "contestant": "gpt-5.2"})
    assert gone.status_code == 404 and "base task does not exist" in gone.json()["error"]
    animated = launch.post("/api/runs", json={"task": "wave-grid~animate", "contestant": "gpt-5.2"})
    assert animated.status_code == 400 and "already animated" in animated.json()["error"]
    nested = launch.post("/api/runs", json={"task": "smoke-cube~animate~animate", "contestant": "gpt-5.2"})
    assert nested.status_code == 400 and "not a task id" in nested.json()["error"]
    wiggle = launch.post("/api/runs", json={"task": "smoke-cube~wiggle", "contestant": "gpt-5.2"})
    assert wiggle.status_code == 400 and "kind one of animate" in wiggle.json()["error"]
    assert appmod._PENDING == []


def test_batch_names_why_a_variant_id_is_refused(launch):
    r = launch.post("/api/batch", json={"tasks": ["wave-grid~animate", "nope~animate"], "contestants": ["gpt-5.2/raw"]})
    assert r.status_code == 400
    body = r.json()
    assert body["unknown_tasks"] == ["wave-grid~animate", "nope~animate"]
    assert "already animated" in body["task_errors"]["wave-grid~animate"]
    assert "does not exist" in body["task_errors"]["nope~animate"]


def test_an_empty_source_run_means_the_newest_finished_run_not_a_pin(launch, variants_repo):
    _source_run(variants_repo)
    r = launch.post("/api/runs", json={"task": "smoke-cube~animate", "contestant": "gpt-5.2", "source_run": ""})
    assert r.status_code == 200 and r.json()["source_run_id"] is None
    plan = launch.post("/api/runs", json={"task": "smoke-cube~animate", "contestant": "gpt-5.2", "source_run": "  ", "dry_run": True})
    assert plan.status_code == 200 and plan.json()["source_run"]["pinned"] is False
    plain = launch.post("/api/runs", json={"task": "smoke-cube", "contestant": "gpt-5.2", "source_run": ""})
    assert plain.status_code == 200  # "" on a task that starts from nothing is no source at all, not an error


def _drifting_variant_run(variants_repo, template_hash="0123456789abcdef", prompt_hash="fedcba9876543210"):
    run = variants_repo / "runs" / "smoke-cube~animate__gpt-5.2__r1__20261130-100000"
    run.mkdir(parents=True)
    (run / "metrics.json").write_text(json.dumps({
        "run_id": run.name, "task": "smoke-cube~animate", "slug": "gpt-5.2", "status": "ok", "mode": "full",
        "prompt_version": "v1", "variant": {"kind": "animate", "template_hash": template_hash, "prompt_hash": prompt_hash}}),
        encoding="utf-8")


def test_a_variant_whose_wording_drifted_is_flagged_in_the_listing_the_dry_run_and_the_launch(launch, variants_repo):
    tasks = {t["id"]: t for t in launch.get("/api/tasks").json()}
    assert tasks["smoke-cube~animate"]["drift"] is None and tasks["smoke-cube"]["drift"] is None
    _source_run(variants_repo)
    _drifting_variant_run(variants_repo)
    drift = {t["id"]: t for t in launch.get("/api/tasks").json()}["smoke-cube~animate"]["drift"]
    assert drift["changed"] == ["template_hash", "prompt_hash"] and "without a new prompt version" in drift["message"]
    plan = launch.post("/api/runs", json={"task": "smoke-cube~animate", "contestant": "gpt-5.2", "dry_run": True}).json()
    assert plan["drift"]["message"] == drift["message"]
    queued = launch.post("/api/runs", json={"task": "smoke-cube~animate", "contestant": "gpt-5.2"}).json()
    assert queued["warnings"] == [drift["message"]]
    appmod._PENDING.clear()



def test_missing_route_key_is_still_a_400_naming_it(client, variants_repo, monkeypatch):
    _set_provider_keys(monkeypatch, openai=False)
    monkeypatch.delenv("BLENDERBENCH_OPENAI_API_KEY", raising=False)
    _source_run(variants_repo)
    r = client.post("/api/runs", json={"task": "smoke-cube~animate", "contestant": "gpt-5.2", "source_run": SOURCE})
    assert r.status_code == 400 and r.json()["missing_keys"][0]["route"] == "openai"


def test_dry_run_describes_the_launch_and_queues_nothing(launch, variants_repo):
    _source_run(variants_repo)
    r = launch.post("/api/runs", json={
        "task": "smoke-cube~animate", "contestant": "gpt-5.2", "source_run": SOURCE, "dry_run": True})
    assert r.status_code == 200
    plan = r.json()
    assert plan["dry_run"] is True and plan["queued"] is False and appmod._PENDING == []
    assert plan["source_run"]["run_id"] == SOURCE and plan["source_run"]["pinned"] is True
    assert plan["outputs"] == {"video": True, "glb": False, "splat": False, "splat4d": True}
    assert plan["variant"] == "animate" and plan["frames"] == 120 and 'Open scene from "A single cube"' in plan["prompt"]
    bad = launch.post("/api/runs", json={
        "task": "smoke-cube~animate", "contestant": "sonnet-5", "source_run": SOURCE, "dry_run": True})
    assert bad.status_code == 400 and appmod._PENDING == []


def test_batch_of_base_and_variant_queues_the_base_first_and_pins_the_variant(launch, variants_repo):
    r = launch.post("/api/batch", json={
        "tasks": ["smoke-cube~animate", "smoke-cube"], "contestants": ["gpt-5.2/raw"]})
    assert r.status_code == 200
    base, animated = r.json()["jobs"]
    assert (base["task"], animated["task"]) == ("smoke-cube", "smoke-cube~animate")
    assert base["after_job"] is None and animated["after_job"] == base["id"]


def test_batch_variant_without_its_base_run_is_skipped_with_the_reason(launch, variants_repo):
    r = launch.post("/api/batch", json={"tasks": ["smoke-cube~animate"], "contestants": ["gpt-5.2/raw"]})
    body = r.json()
    assert body["jobs"] == [] and body["skipped"][0]["reason"] == "invalid_inputs"
    assert "run 'smoke-cube' for this contestant first" in body["skipped"][0]["detail"]


def test_queued_job_runs_the_variant_pinned_to_its_source(launch, variants_repo, monkeypatch):
    import asyncio
    _source_run(variants_repo)
    seen = {}

    async def fake_run_once(task, contestant, config, provider, **kwargs):
        seen.update(task=task.id, **kwargs)
        raise RuntimeError("stop here")

    monkeypatch.setattr(appmod, "run_once", fake_run_once)
    job = appmod.Job(id="jv1", task="smoke-cube~animate", contestant="gpt-5.2", source_run_id=SOURCE)
    with pytest.raises(RuntimeError, match="stop here"):
        asyncio.run(appmod._run_job(job, appmod.RunControl()))
    assert seen["task"] == "smoke-cube~animate" and seen["upstream_run_id"] == SOURCE


def test_run_summaries_carry_the_variant_and_its_source(client, variants_repo):
    run = variants_repo / "runs" / "smoke-cube~animate__gpt-5.2__r1__20261102-000000"
    run.mkdir()
    (run / "metrics.json").write_text(json.dumps({
        "run_id": run.name, "task": "smoke-cube~animate", "slug": "gpt-5.2", "status": "ok", "mode": "full",
        "variant": {"kind": "animate", "base_task": "smoke-cube", "source_run_id": SOURCE}}), encoding="utf-8")
    runs = {r["run_id"]: r for r in client.get("/api/runs").json()}
    mine = runs[run.name]
    assert (mine["variant"], mine["base_task"], mine["source_run_id"]) == ("animate", "smoke-cube", SOURCE)
    fixture = runs[FIXTURE_METRICS["run_id"]]
    assert (fixture["variant"], fixture["base_task"], fixture["source_run_id"]) == (None, None, None)


# --- Content sync (H6) -------------------------------------------------------------------------------------

def test_a_template_change_reaches_the_runner_through_content_sync(tmp_path, monkeypatch):
    from test_content import make_zip
    from console.content import content_entries as disk_entries, content_hash

    def entries(root):
        return [(rel, (root / rel).read_bytes()) for rel in disk_entries(root)]

    dev, runner = tmp_path / "dev", tmp_path / "runner"
    for root in (dev, runner):
        (root / "tasks" / "_variants").mkdir(parents=True)
        (root / "tasks" / "_variants" / "animate.md").write_text(TEMPLATE, encoding="utf-8")
        (root / "tasks" / "smoke-cube.md").write_text("task", encoding="utf-8")
        (root / "harness").mkdir()
        (root / "harness" / "contestants.yaml").write_text("contestants: []\n", encoding="utf-8")
    assert "tasks/_variants/animate.md" in disk_entries(dev)
    assert content_hash(dev) == content_hash(runner)
    (dev / "tasks" / "_variants" / "animate.md").write_text(TEMPLATE + "\nMore motion.\n", encoding="utf-8")
    assert content_hash(dev) != content_hash(runner)
    monkeypatch.setenv("BENCH_REPO_ROOT", str(runner))
    monkeypatch.delenv("BENCH_RUNNER_TOKEN", raising=False)
    monkeypatch.setenv("BENCH_LAN_TLS_PORT", "off")
    with TestClient(app) as client:
        r = client.put("/api/content", content=make_zip(entries(dev)), headers={"content-type": "application/zip"})
    assert r.status_code == 200, r.text
    assert r.json()["written"] == ["tasks/_variants/animate.md"]
    assert "More motion." in (runner / "tasks" / "_variants" / "animate.md").read_text(encoding="utf-8")
    assert content_hash(dev) == content_hash(runner)
