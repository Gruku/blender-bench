"""User intent: running an animate variant opens a copy of the chosen run's own scene, asks the same model to animate it,
records exactly which run and scene it started from, refuses unusable sources with the reason, and can still be FINISHED
after the source is gone."""
import dataclasses
import json
from pathlib import Path

import pytest

from blenderbench.capture import CaptureSettings
from blenderbench.config import Config
from blenderbench.contestants import Contestant
from blenderbench.outputs import outputs_for
from blenderbench.protocol import resume_run, run_once
from blenderbench.providers.base import ModelTurn, ToolCall
from blenderbench.task_inputs import prepare_inputs, run_refusal, user_content
from blenderbench.task_variants import resolve_task
from tests.test_resume import (
    FakeBlender, FakeMCP, RecordingProvider, session_factory_for,
)

CONTESTANT = Contestant(slug="m/raw", model="prov/m", vision=True)
BASE = "chest"
SOURCE = "chest__m-raw__r1__20261101-000000"

TEMPLATE = """---
kind: animate
template_version: v2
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


@pytest.fixture
def world(tmp_path):
    tasks = tmp_path / "tasks"
    (tasks / "_variants").mkdir(parents=True)
    (tasks / "_system").mkdir()
    (tasks / "_variants" / "animate.md").write_text(TEMPLATE, encoding="utf-8")
    (tasks / "_system" / "system.md").write_text(
        "id: blender-bench\ntitle: Bench\nversion: v1\n---\nYou are in Blender-Bench.\n", encoding="utf-8")
    (tasks / f"{BASE}.md").write_text(
        "---\nid: chest\ntitle: Stylized chest\ncategory: modeling\ndifficulty: 3\ncapture: stills\n"
        "animate_hint: the lid swings open\n---\nBuild a chest.\n", encoding="utf-8")
    runs = tmp_path / "runs"
    runs.mkdir()
    config = Config(blender_exe=Path("x"), runs_root=runs, tasks_root=tasks, mcp_command=["x"],
                    tool_call_timeout_s=5, launch_timeout_s=1, capture=CaptureSettings())
    return config, resolve_task(tasks, "chest~animate")


def _source(runs: Path, run_id=SOURCE, *, task=BASE, slug="m-raw", status="ok", blend=b"BLENDER-chest",
            finished="2026-11-01T00:00:00", blank=False):
    d = runs / run_id
    d.mkdir(parents=True)
    (d / "metrics.json").write_text(json.dumps({
        "task": task, "slug": slug, "status": status, "mode": "full", "prompt_version": "v4",
        "finished_at": finished}), encoding="utf-8")
    if blend is not None:
        (d / "scene.blend").write_bytes(blend)
    if blank:
        (d / "renders").mkdir()
        (d / "renders" / "capture_result.json").write_text(json.dumps(
            {"hero_stats": {"mean": 0.0, "stddev": 0.0, "min": 0.0, "max": 0.0}}), encoding="utf-8")
    return d


def test_variant_outputs_are_video_only_with_the_4d_hook(world):
    _config, task = world
    out = outputs_for(task)
    assert (out.video, out.glb, out.splat, out.splat4d, out.export_collection) == (True, False, False, True, None)
    assert out.gates_vote_on_splat is False


def test_variant_prompt_drops_the_generic_chained_sentence(world):
    config, task = world
    _source(config.runs_root, slug="m-raw")
    prepared = prepare_inputs(task, config.tasks_root, config.runs_root.parent / "run",
                              runs_root=config.runs_root, slug="m-raw")
    assert prepared.prompt_note() == ""
    assert user_content(task.prompt, prepared) == task.prompt  # nothing appended to the brief
    assert prepared.provenance()["depends_on"]["run_id"] == SOURCE


@pytest.mark.parametrize("make,why", [
    (lambda runs: None, "was not found"),
    (lambda runs: _source(runs, task="other-task"), "is a run of 'other-task', not of 'chest'"),
    (lambda runs: _source(runs, slug="someone-else"), "was made by 'someone-else', not 'm-raw'"),
    (lambda runs: _source(runs, status="model_error"), "ended with status 'model_error'"),
    (lambda runs: _source(runs, blend=None), "saved no scene.blend"),
    (lambda runs: _source(runs, blank=True), "blank hero"),
    (lambda runs: _source(runs / "_archive"), "is archived"),
])
def test_a_bad_pinned_source_is_refused_with_the_reason(world, make, why):
    config, task = world
    make(config.runs_root)
    contestant = dataclasses.replace(CONTESTANT, slug="m-raw")
    refusal = run_refusal(task, contestant, "full", config.tasks_root, config.runs_root, source_run_id=SOURCE)
    assert refusal and why in refusal and SOURCE in refusal


def test_a_good_pinned_source_passes_and_an_unpinned_launch_needs_a_finished_run(world):
    config, task = world
    contestant = dataclasses.replace(CONTESTANT, slug="m-raw")
    assert "run 'chest' for this contestant first" in run_refusal(
        task, contestant, "full", config.tasks_root, config.runs_root)
    _source(config.runs_root)
    assert run_refusal(task, contestant, "full", config.tasks_root, config.runs_root, source_run_id=SOURCE) is None
    assert run_refusal(task, contestant, "full", config.tasks_root, config.runs_root) is None
    assert run_refusal(task, contestant, "oneshot", config.tasks_root, config.runs_root)  # variants are agentic only


def test_a_variant_of_a_variant_is_refused(world):
    _config, task = world
    nested = dataclasses.replace(task, base_task="chest~animate")
    assert "variant of a variant" in run_refusal(nested, CONTESTANT, "full")


def _provider(*turns):
    return RecordingProvider(list(turns))


async def _run_variant(config, task, source_run_id=SOURCE, provider=None, mcps=None):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    provider = provider or _provider(ModelTurn(text="DONE", tool_calls=[]))
    contestant = dataclasses.replace(CONTESTANT, slug="m-raw")
    return await run_once(task, contestant, config, provider, blender_cls=FakeBlender,
                          session_factory=session_factory_for(mcps if mcps is not None else []),
                          upstream_run_id=source_run_id)


async def test_a_variant_run_opens_a_copy_of_the_source_scene_and_records_it(world):
    config, task = world
    source = _source(config.runs_root)
    run_dir = await _run_variant(config, task)
    start = run_dir / "start" / "chest.blend"
    assert start.read_bytes() == b"BLENDER-chest"
    assert FakeBlender.instances[0].launched_with == start.resolve()
    (start).write_bytes(b"changed")
    assert (source / "scene.blend").read_bytes() == b"BLENDER-chest"  # the source run is never touched
    metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["task"] == "chest~animate" and metrics["status"] == "ok"
    assert run_dir.name.startswith("chest~animate__m-raw__r1__")
    assert metrics["inputs"]["depends_on"] == {
        "task": "chest", "run_id": SOURCE, "prompt_version": "v4", "mode": "full"}
    assert metrics["inputs"]["start_blend"]["path"] == f"runs/{SOURCE}/scene.blend"
    assert metrics["variant"] == {
        "kind": "animate", "base_task": "chest", "source_run_id": SOURCE,
        "source_scene_sha256": metrics["inputs"]["start_blend"]["sha256"],
        "source_finished_at": "2026-11-01T00:00:00", "template_version": "v2", "hint": "the lid swings open",
        "template_hash": task.variant_template_hash, "prompt_hash": metrics["variant"]["prompt_hash"]}
    assert len(task.variant_template_hash) == 16 and len(metrics["variant"]["prompt_hash"]) == 16


async def test_a_pinned_source_wins_over_a_newer_run(world):
    config, task = world
    _source(config.runs_root)
    _source(config.runs_root, "chest__m-raw__r2__20261105-000000", blend=b"BLENDER-newer",
            finished="2026-11-05T00:00:00")
    run_dir = await _run_variant(config, task, source_run_id=SOURCE)
    assert (run_dir / "start" / "chest.blend").read_bytes() == b"BLENDER-chest"
    unpinned = await _run_variant(config, task, source_run_id=None)
    assert (unpinned / "start" / "chest.blend").read_bytes() == b"BLENDER-newer"


async def test_a_run_that_is_not_a_variant_has_no_variant_block(world):
    config, _task = world
    base = resolve_task(config.tasks_root, "chest")
    run_dir = await run_once(base, CONTESTANT, config, _provider(ModelTurn(text="DONE", tool_calls=[])),
                             blender_cls=FakeBlender, session_factory=session_factory_for([]))
    assert json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))["variant"] is None


async def test_finish_of_a_variant_run_skips_the_source_check_and_keeps_its_variant_block(world):
    config, task = world
    source = _source(config.runs_root)
    short = dataclasses.replace(task, budget_tool_calls=2)
    first = ModelTurn(
        text=None,
        tool_calls=[ToolCall("c1", "execute_blender_code", {"code": "animate()"}),
                    ToolCall("c2", "execute_blender_code", {"code": "never ran"}),
                    ToolCall("c3", "execute_blender_code", {"code": "never ran either"})],
        tokens_in=10, tokens_out=1, cost_usd=0.01)
    run_dir = await _run_variant(config, short, provider=_provider(first))
    (run_dir / "scene.blend").write_bytes(b"BLENDER-animated")
    before = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    assert before["stop_reason"] == "tool_calls"
    # The source run is gone (deleted or archived since): a FINISH continues from the variant's own scene.
    for child in sorted(source.rglob("*"), reverse=True):
        child.unlink() if child.is_file() else child.rmdir()
    source.rmdir()
    provider = _provider(ModelTurn(text="DONE", tool_calls=[], tokens_in=5, tokens_out=1, cost_usd=0.01))
    contestant = dataclasses.replace(CONTESTANT, slug="m-raw")
    await resume_run(run_dir, dataclasses.replace(task, budget_tool_calls=10), contestant, config, provider,
                     runner="pc1", blender_cls=FakeBlender, session_factory=session_factory_for([]),
                     defer_post_steps=True)
    after = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    assert after["done_declared"] is True and len(after["resumed"]) == 1
    assert after["variant"] == before["variant"] and after["inputs"] == before["inputs"]


def _cli_env(tmp_path: Path) -> Path:
    from tests.test_cli import _write_env
    cfg = _write_env(tmp_path)
    (tmp_path / "tasks" / "_variants").mkdir()
    (tmp_path / "tasks" / "_variants" / "animate.md").write_text(TEMPLATE, encoding="utf-8")
    (tmp_path / "tasks" / "smoke.md").write_text(
        "id: smoke\ntitle: Smoke\ncategory: modeling\ndifficulty: 1\ncapture: stills\n"
        "animate_hint: the cube spins\n---\nmake a cube\n", encoding="utf-8")
    return cfg


def test_cli_dry_run_prints_the_plan_and_needs_no_key(tmp_path, monkeypatch, capsys):
    from blenderbench import cli
    cfg = _cli_env(tmp_path)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    run = _source(tmp_path / "runs", "smoke__m__r1__20261101-000000", task="smoke", slug="m")
    args = ["run", "--task", "smoke~animate", "--contestant", "m", "--config", str(cfg), "--dry-run"]
    assert cli.main(args) == 0
    out = capsys.readouterr().out
    assert "smoke~animate" in out and run.name in out and "newest finished" in out
    assert "What should move: the cube spins" in out and "video=True glb=False splat=False splat4d=True" in out
    assert cli.main([*args, "--source-run", run.name]) == 0 and "pinned" in capsys.readouterr().out
    assert not list((tmp_path / "runs").glob("smoke~animate*"))  # nothing was started


def test_cli_source_run_errors(tmp_path, monkeypatch, capsys):
    from blenderbench import cli
    cfg = _cli_env(tmp_path)
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    base = ["run", "--contestant", "m", "--config", str(cfg), "--dry-run"]
    assert cli.main([*base, "--task", "smoke", "--source-run", "x"]) == 2
    assert "starts from nothing" in capsys.readouterr().err
    assert cli.main([*base, "--task", "smoke~animate", "--source-run", "smoke__m__r9__x"]) == 2
    assert "was not found" in capsys.readouterr().err
    assert cli.main([*base, "--task", "smoke~animate~animate"]) == 2
    assert "not a task id" in capsys.readouterr().err
