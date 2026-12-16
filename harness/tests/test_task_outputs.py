# User intent: pin the one place that decides a run's outputs (outputs.outputs_for) and that every consumer follows it:
# scene tasks export no GLB (capture, rerender, one-shot, bake, optimize) but still get a splat; deliverable: glb tasks keep
# exactly their export-collection GLB and now get a splat too. Ruled 2026-11-30.
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from blenderbench import jobs
from blenderbench.artifacts import RunDir
from blenderbench.capture import (
    GLB_NOT_EXPORTED_NOTE, CaptureSettings, build_capture_source, collect_result, run as capture_run,
)
from blenderbench.outputs import TaskOutputs, outputs_for, outputs_for_run
from blenderbench.protocol import (
    _optimize_after_metrics, deferred_post_jobs, oneshot_export_kwargs,
)
from blenderbench.tasks import load_task

TASKS = Path(__file__).resolve().parents[2] / "tasks"


def _task(**kw):
    return SimpleNamespace(**{"deliverable": "scene", "capture": "stills", "has_animation": False, **kw})


def test_outputs_follow_the_task():
    scene, glb = outputs_for(_task()), outputs_for(_task(deliverable="glb"))
    assert (scene.glb, scene.export_collection, scene.splat, scene.splat4d) == (False, None, True, False)
    assert (glb.glb, glb.export_collection, glb.splat, glb.splat4d) == (True, "export", True, False)
    assert scene.gates_vote_on_splat and not glb.gates_vote_on_splat
    assert outputs_for(_task(capture="video")).video and not scene.video
    assert outputs_for(_task(capture="geonodes", has_animation=True)).video
    assert not outputs_for(_task(capture="geonodes")).video


def test_a_video_task_is_judged_on_its_video_so_the_splat_never_gates_its_votes():
    # Ruled 2026-12-02. It still gets its splat as an extra view; glb tasks are unchanged.
    video = outputs_for(_task(capture="video"))
    assert video.video and video.splat and not video.glb
    assert not video.gates_vote_on_splat
    assert not outputs_for(_task(capture="geonodes", has_animation=True)).gates_vote_on_splat
    assert outputs_for(_task(capture="geonodes")).gates_vote_on_splat  # a still geonodes scene is a scene task
    assert outputs_for(_task()).gates_vote_on_splat  # a static scene task is still gated
    assert not outputs_for(_task(deliverable="glb")).gates_vote_on_splat
    assert not outputs_for(_task(deliverable="glb", capture="video")).gates_vote_on_splat
    assert not outputs_for(_task(variant="animate")).gates_vote_on_splat  # animate variants fold into the same rule


def test_outputs_match_the_cases_the_web_mirror_is_pinned_to():
    # apps/web/lib/autoView.ts taskOutputs() is tested against the same file (autoView.test.ts).
    cases = json.loads((TASKS.parent / "apps" / "web" / "lib" / "__fixtures__" / "taskOutputsCases.json").read_text())
    for c in cases:
        # "video" is the web's name for a generated animate variant (task.variant set), not a task-file deliverable.
        task = (_task(variant="animate") if c["deliverable"] == "video"
                else _task(deliverable=c["deliverable"], capture="video" if c.get("capturesVideo") else "stills"))
        out = outputs_for(task)
        assert (out.glb, out.splat, out.video, out.splat4d, out.gates_vote_on_splat) == (
            c["glb"], c["splat"], c["video"], c["splat4d"], c["gatesVoteOnSplat"]), c


def test_task_file_headers_decide_video_like_the_web_mirror(tmp_path):
    # apps/web/lib/autoView.ts taskCapturesVideo() is tested against the same file (tasksData.test.ts).
    cases = json.loads((TASKS.parent / "apps" / "web" / "lib" / "__fixtures__" / "taskCapturesVideoCases.json").read_text())
    for i, c in enumerate(cases):
        path = tmp_path / f"t{i}.md"
        path.write_text("\n".join(["id: a", "title: A", "difficulty: 2", *c["headers"], "---", "body"]), encoding="utf-8")
        out = outputs_for(load_task(path))
        assert out.video is c["capturesVideo"], c["name"]
        assert out.gates_vote_on_splat is (not c["capturesVideo"]), c["name"]


def test_no_task_keeps_the_legacy_whole_scene_glb():
    legacy = outputs_for(None)
    assert legacy.glb and legacy.export_collection is None and not legacy.splat


def test_hexapod_excavator_gets_video_glb_and_splat():
    out = outputs_for(load_task(TASKS / "hexapod-excavator.md"))
    assert (out.video, out.glb, out.splat) == (True, True, True)


def test_real_tasks_split_into_glb_and_scene_tasks():
    outs = {}
    for p in sorted(TASKS.glob("*.md")):
        try:
            outs[p.stem] = outputs_for(load_task(p))
        except ValueError:  # CONVENTIONS.md and other non-task docs
            continue
    glb_tasks = {t for t, o in outs.items() if o.glb}
    assert {"hexapod-excavator", "stylized-chest", "mobile-hero", "spectral-scanner"} <= glb_tasks
    assert len(glb_tasks) < len(outs) / 2  # most tasks are scene tasks: no GLB
    assert all(o.splat for o in outs.values())


# --- capture ------------------------------------------------------------------------

def test_capture_source_says_whether_to_export_a_glb(tmp_path):
    run_dir = RunDir(tmp_path, "r")
    assert "'export_glb': False" in build_capture_source(CaptureSettings(), run_dir, export_glb=False)
    assert "'export_glb': True" in build_capture_source(CaptureSettings(), run_dir)
    compile(build_capture_source(CaptureSettings(), run_dir, export_glb=False), "capture", "exec")


class _MCP:
    def __init__(self, run_dir):
        self.run_dir, self.code = run_dir, None

    async def call_tool(self, name, args):
        from blenderbench.mcp_client import ToolResult
        self.code = args["code"]
        renders = self.run_dir.path / "renders"
        renders.mkdir(parents=True, exist_ok=True)
        (renders / "capture_result.json").write_text(json.dumps({"camera": "model", "error": None}))
        return ToolResult(text="ok", image_b64=None, is_error=False)


@pytest.mark.parametrize("deliverable,export_glb,collection", [
    ("scene", "False", "None"), ("glb", "True", "'export'")])
async def test_agentic_capture_asks_blender_for_a_glb_only_when_the_task_does(tmp_path, deliverable, export_glb, collection):
    run_dir = RunDir(tmp_path, "r")
    mcp = _MCP(run_dir)
    await capture_run(mcp, run_dir, CaptureSettings(), task=_task(deliverable=deliverable))
    assert f"'export_glb': {export_glb}" in mcp.code
    assert f"'export_collection': {collection}" in mcp.code


def test_collect_result_records_no_glb_as_a_decision_not_a_failure(tmp_path):
    run = SimpleNamespace(path=tmp_path / "r")
    (run.path / "renders").mkdir(parents=True)
    (run.path / "renders" / "capture_result.json").write_text(json.dumps({"camera": "model"}))
    scene = collect_result(run, CaptureSettings(), task=_task())
    assert scene.glb is None and scene.glb_note == GLB_NOT_EXPORTED_NOTE
    legacy = collect_result(run, CaptureSettings())  # no task: a GLB was expected and is missing
    assert legacy.glb_note == "scene.glb missing or empty"
    # One-shot passes no task but its task's decision.
    assert collect_result(run, CaptureSettings(), glb_wanted=False).glb_note == GLB_NOT_EXPORTED_NOTE
    (run.path / "scene.glb").write_bytes(b"glTF")
    assert collect_result(run, CaptureSettings(), task=_task(deliverable="glb")).glb == "scene.glb"


def test_oneshot_and_rerender_launchers_pass_no_glb(tmp_path):
    import blenderbench.blender.launcher as launcher
    from unittest.mock import patch
    cmds = []
    with patch("blenderbench.blender.launcher.subprocess.Popen") as popen:
        popen.side_effect = lambda cmd, **kw: cmds.append(cmd) or SimpleNamespace(
            pid=1, wait=lambda timeout=None: 0, poll=lambda: 0)
        for export_glb in (True, False):
            launcher.run_oneshot_subprocess(Path("blender"), tmp_path / "x.py", tmp_path / "s.py", tmp_path,
                                            CaptureSettings(), 5, tmp_path / "a.log", export_glb=export_glb)
            launcher.run_rerender_subprocess(Path("blender"), tmp_path / "x.py", tmp_path / "s.blend", tmp_path,
                                             CaptureSettings(), 5, tmp_path / "b.log", export_glb=export_glb)
    assert all("--no-glb" not in c for c in cmds[:2])
    assert all("--no-glb" in c for c in cmds[2:])
    assert oneshot_export_kwargs(_task()) == {"export_glb": False}
    assert oneshot_export_kwargs(_task(deliverable="glb")) == {"export_collection": "export"}


# --- post-steps and jobs ------------------------------------------------------------

def _run(tmp_path, task, with_glb=True):
    d = tmp_path / f"{task}__m__r1__20260101-000000"
    d.mkdir()
    (d / "metrics.json").write_text(json.dumps({"status": "ok", "mode": "full", "task": task}))
    if with_glb:
        (d / "scene.glb").write_bytes(b"glTF")
    return d


def test_post_jobs_drop_the_glb_steps_for_a_scene_task(tmp_path):
    d = _run(tmp_path, "t")
    assert deferred_post_jobs(d, True, outputs_for(_task())) == ["orbit-video"]
    assert deferred_post_jobs(d, True, outputs_for(_task(deliverable="glb"))) == [
        "orbit-video", "optimize-glb"]
    assert deferred_post_jobs(d, True) == ["orbit-video", "optimize-glb"]  # task unknown


def test_no_post_chain_ever_includes_the_material_preview_bake(tmp_path):
    # Ruled 2026-11-30: the bake is legacy (by hand only); glb tasks are judged on their RAW export.
    d = _run(tmp_path, "t")
    for outputs in (None, outputs_for(_task()), outputs_for(_task(deliverable="glb"))):
        assert "material-preview" not in deferred_post_jobs(d, True, outputs)
    from blenderbench.protocol import DEFERRED_POST_STEPS
    assert "material-preview" not in DEFERRED_POST_STEPS


def test_inline_optimize_skips_a_scene_task(tmp_path):
    import asyncio
    asyncio.run(_optimize_after_metrics(tmp_path, "ok", lambda p: pytest.fail("optimized"), glb_wanted=False))


def test_bake_and_optimize_jobs_skip_scene_runs_cleanly_and_leave_the_glb(tmp_path, monkeypatch):
    scene_task = "abandoned-village"
    assert outputs_for(load_task(TASKS / f"{scene_task}.md")).glb is False
    monkeypatch.setattr(jobs, "_config", lambda: SimpleNamespace(tasks_root=TASKS, blender_exe=Path("no-blender")))
    scene = _run(tmp_path, scene_task)
    assert outputs_for_run(scene, TASKS).glb is False
    bake = jobs.material_preview(scene, {"resolution": 64, "timeout": 5, "record_metrics": True})
    assert bake["status"] == "skipped"
    assert json.loads((scene / "metrics.json").read_text())["capture"]["material_preview"]["status"] == "skipped"
    assert jobs.optimize_glb(scene, {"force": False, "record_metrics": False})["status"] == "no-glb"
    assert (scene / "scene.glb").is_file() and not (scene / "scene.preview.glb").exists()


def test_a_glb_run_is_not_skipped(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "_config", lambda: SimpleNamespace(tasks_root=TASKS, blender_exe=Path("no-blender")))
    assert jobs.glb_skip_reason(_run(tmp_path, "hexapod-excavator"), jobs._config()) is None
    assert jobs.glb_skip_reason(tmp_path / "unknown-run", jobs._config()) is None  # unresolvable task: legacy


# --- rerender never deletes an existing GLB for a scene task ------------------------------

def test_rerender_install_keeps_an_existing_scene_glb_when_the_task_exports_none(tmp_path):
    from blenderbench.rerender import _install_capture
    run, stage = tmp_path / "run", tmp_path / "stage"
    (run / "renders").mkdir(parents=True)
    (stage / "renders").mkdir(parents=True)
    (run / "scene.glb").write_bytes(b"old")
    (stage / "renders" / "hero.png").write_bytes(b"png")
    _install_capture(run, stage, None, {}, None, glb=False)
    assert (run / "scene.glb").read_bytes() == b"old"
    assert (run / "renders" / "hero.png").is_file()


async def test_a_scene_run_never_bakes_or_optimizes_inline(tmp_path):
    import dataclasses
    from blenderbench.protocol import run_once
    from tests.test_protocol import FakeBlender, _fixtures, _two_turn_provider, fake_session_factory

    def must_not_run(*_a, **_k):
        raise AssertionError("a GLB step ran for a scene task")

    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    task = dataclasses.replace(task, deliverable="scene")
    run_dir = await run_once(
        task, contestant, config, _two_turn_provider(),
        blender_cls=FakeBlender, session_factory=fake_session_factory, glb_optimizer=must_not_run,
        orbit_generator=lambda *a, **k: SimpleNamespace(to_metrics=lambda: {"status": "disabled"}))
    capture = json.loads((run_dir / "metrics.json").read_text())["capture"]
    assert "material_preview" not in capture
    assert capture["glb"] is None and capture["glb_note"] == GLB_NOT_EXPORTED_NOTE
    assert "glb_optimize" not in capture


def test_publish_note_cli_lists_scene_runs_so_they_are_not_counted_as_lacking_web_glbs(tmp_path):
    import subprocess, sys
    runs = tmp_path / "runs"
    real = {t.stem for t in TASKS.glob("*.md")}
    scene_id = next(i for i in sorted(real) if outputs_for_run_task(i) is False)
    glb_id = next(i for i in sorted(real) if outputs_for_run_task(i) is True)
    for rid, tid in (("scene-run", scene_id), ("glb-run", glb_id)):
        d = runs / rid
        d.mkdir(parents=True)
        (d / "scene.glb").write_bytes(b"x")
        (d / "metrics.json").write_text(json.dumps({"task": tid}), encoding="utf-8")
    out = subprocess.run(
        [sys.executable, "-m", "blenderbench.glb_optimize", str(runs), "--no-glb-tasks", str(TASKS)],
        capture_output=True, text=True, check=True).stdout.split()
    assert out == ["scene-run"]


def outputs_for_run_task(task_id):
    try:
        return load_task(TASKS / f"{task_id}.md").deliverable == "glb"
    except Exception:
        return None
