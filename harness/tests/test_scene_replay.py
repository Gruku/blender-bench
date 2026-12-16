# User intent: lock in crash recovery — which recorded calls get replayed, and how a replayed scene is installed and labelled.
import json
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace

from blenderbench import scene_replay
from blenderbench.blender.launcher import OneshotExec
from blenderbench.contestants import Contestant
from blenderbench.protocol import run_once
from blenderbench.providers.base import ModelTurn, ToolCall
from blenderbench.providers.fake import FakeProvider
from blenderbench.scene_replay import ReplayResult, replay_scene, replayable_calls

from tests.test_protocol import (
    FakeBlender, SaveFailingMCP, _fixtures, _orbit_ok)


def _transcript(path: Path, events: list[dict]) -> Path:
    path.write_text("".join(json.dumps(e) + "\n" for e in events), encoding="utf-8")
    return path


def _call(cid, code, name="execute_blender_code", as_string=False):
    args = {"code": code}
    return {"type": "tool_call", "id": cid, "name": name,
            "arguments": json.dumps(args) if as_string else args}


def _result(cid, text, is_error=False):
    return {"type": "tool_result", "tool_call_id": cid, "text": text,
            "is_error": is_error}


def _crash_transcript(tmp_path):
    return _transcript(tmp_path / "transcript.jsonl", [
        _call("a", "build()"), _result("a", '{"status": "ok", "result": {}}'),
        _call("b", "oops()"), _result("b", '{"status": "error", "message": "x"}'),
        _call("s", "", name="get_screenshot_of_area_as_image"),
        _result("s", ""),
        _call("c", "crash()", as_string=True),
        _result("c", "Error executing tool execute_blender_code: Socket error "
                     "communicating with Blender at localhost:9876: [WinError 10054]"),
        _call("d", "after()"),
        _result("d", "Error executing tool execute_blender_code: Cannot connect "
                     "to Blender at localhost:9876."),
    ])


def test_replayable_calls_skip_unreached_and_classify(tmp_path):
    calls = replayable_calls(_crash_transcript(tmp_path))
    assert [(c["id"], c["recorded"]) for c in calls] == [
        ("a", "ok"), ("b", "error"), ("c", "transport")]
    assert calls[2]["code"] == "crash()"


def test_model_text_mentioning_timeouts_is_not_transport(tmp_path):
    path = _transcript(tmp_path / "transcript.jsonl", [
        _call("a", "x"), _result("a", '{"status": "ok", "result": "timed out"}')])
    assert replayable_calls(path)[0]["recorded"] == "ok"


def _fake_blender(statuses, write_blend=True):
    def run(exe, blend, script, args, timeout_s, log_path):
        get = lambda name: Path(args[args.index(name) + 1])
        if write_blend:
            get("--out").write_bytes(b"BLENDER")
        get("--report").write_text(json.dumps({
            "results": [{"id": i, "status": s} for i, s in statuses]}))
        log_path.write_text("log")
        return OneshotExec(returncode=0, timed_out=False)
    return run


def test_replay_installs_scene_and_reports_fidelity(tmp_path, monkeypatch):
    _crash_transcript(tmp_path)
    monkeypatch.setattr(scene_replay, "run_blender_background", _fake_blender(
        [("a", "ok"), ("b", "ok"), ("c", "error")]))
    result = replay_scene(tmp_path, Path("blender"), None)
    assert result.ok and result.calls == 3
    # 'c' is the crash call (outcome unknown) so only a/b are compared.
    assert result.matched == 1
    assert [m["id"] for m in result.mismatches] == ["b"]
    assert (tmp_path / "scene.blend").read_bytes() == b"BLENDER"
    assert (tmp_path / "replay.log").exists()
    assert not list(tmp_path.glob(".replay-*"))


def test_replay_without_scene_fails_and_installs_nothing(tmp_path, monkeypatch):
    _crash_transcript(tmp_path)
    monkeypatch.setattr(scene_replay, "run_blender_background",
                        _fake_blender([("a", "ok")], write_blend=False))
    result = replay_scene(tmp_path, Path("blender"), None)
    assert not result.ok and "no scene" in result.error
    assert not (tmp_path / "scene.blend").exists()


def _crash_provider():
    return FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})],
                  tokens_in=5, tokens_out=5, cost_usd=0.01),
        ModelTurn(text="DONE", tool_calls=[]),
    ])


@asynccontextmanager
async def _save_fail_session(config):
    yield SaveFailingMCP()


async def test_run_recovers_crashed_scene_headless(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    seen = {}

    def replayer(run_path, exe, start_blend, timeout_s):
        seen["replay"] = run_path
        (run_path / "scene.blend").write_bytes(b"BLENDER")
        return ReplayResult(True, calls=1, matched=1)

    def capturer(run_path, cfg, t, timeout_s):
        seen["capture"] = run_path
        captured = SimpleNamespace(
            to_metrics=lambda: {"ok": True, "hero": "renders/hero.png"},
            blender_version="5.1.0")
        return SimpleNamespace(ok=True, error=None), captured

    run_dir = await run_once(task, contestant, config, _crash_provider(),
                             blender_cls=FakeBlender,
                             session_factory=_save_fail_session,
                             orbit_generator=lambda p, *a, **k: _orbit_ok(p),
                             scene_replayer=replayer,
                             headless_capturer=capturer)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert seen == {"replay": run_dir, "capture": run_dir}
    assert metrics["status"] == "ok"
    assert metrics["blender_version"] == "5.1.0"
    assert metrics["capture"]["source_scene"] == "transcript_replay"
    assert metrics["capture"]["recovery"]["calls_replayed"] == 1
    assert any("rebuilt by replaying 1" in e for e in metrics["errors"])


async def test_failed_recovery_is_recorded(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)

    def replayer(run_path, exe, start_blend, timeout_s):
        return ReplayResult(False, error="replay timed out")

    run_dir = await run_once(task, contestant, config, _crash_provider(),
                             blender_cls=FakeBlender,
                             session_factory=_save_fail_session,
                             orbit_generator=lambda p, *a, **k: _orbit_ok(p),
                             scene_replayer=replayer,
                             headless_capturer=lambda *a: (_ for _ in ()).throw(
                                 AssertionError("must not capture")))
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert any("scene recovery failed: replay timed out" in e
               for e in metrics["errors"])


def test_call_that_crashes_replay_is_skipped_and_retried(tmp_path, monkeypatch):
    _crash_transcript(tmp_path)
    attempts = []

    def run(exe, blend, script, args, timeout_s, log_path):
        get = lambda name: Path(args[args.index(name) + 1])
        skip = json.loads(args[args.index("--skip-ids") + 1])
        attempts.append(skip)
        log_path.write_text("log")
        if "c" not in skip:  # segfault while running call 'c'
            get("--progress").write_text("c")
            return OneshotExec(returncode=11, timed_out=False)
        get("--out").write_bytes(b"BLENDER")
        get("--report").write_text(json.dumps({"results": [
            {"id": "a", "status": "ok"}, {"id": "b", "status": "error"},
            {"id": "c", "status": "skipped"}]}))
        return OneshotExec(returncode=0, timed_out=False)

    monkeypatch.setattr(scene_replay, "run_blender_background", run)
    result = replay_scene(tmp_path, Path("blender"), None)
    assert attempts == [[], ["c"]]
    assert result.ok and result.skipped == ["c"] and result.matched == 2
    assert result.to_metrics()["skipped_crashing_calls"] == ["c"]


def test_replay_gives_up_when_crash_repeats(tmp_path, monkeypatch):
    _crash_transcript(tmp_path)

    def run(exe, blend, script, args, timeout_s, log_path):
        Path(args[args.index("--progress") + 1]).write_text("a")
        return OneshotExec(returncode=11, timed_out=False)

    monkeypatch.setattr(scene_replay, "run_blender_background", run)
    result = replay_scene(tmp_path, Path("blender"), None)
    assert not result.ok and "Blender exit 11" in result.error
