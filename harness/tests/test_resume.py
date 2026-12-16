# User intent: prove that resuming a budget-exhausted run rebuilds the model's conversation faithfully
# (signed thinking, screenshots, unexecuted tool calls answered), spends only the remaining budget,
# reopens the run's own scene, and merges both sessions into one honest metrics.json.
import base64
import json
import os
import re
import subprocess
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from blenderbench.artifacts import TranscriptWriter
from blenderbench.capture import CaptureSettings
from blenderbench.config import Config
from blenderbench.contestants import Contestant
from blenderbench.material_preview import MaterialPreviewResult
from blenderbench.mcp_client import ToolResult
import asyncio

from blenderbench.blender.control import OPERATOR_CANCEL, RunControl
from blenderbench.protocol import ResumeAttemptFailed, ResumeNotStarted, resume_run, run_once
from blenderbench.providers.base import ProviderError
from blenderbench.providers.base import ModelTurn, ToolCall
import blenderbench.resume as resume_mod
from blenderbench.resume import (
    ATTEMPT_DIR,
    MIN_RESUME_WALL_S,
    ResumeAttempt,
    ResumeError,
    recover_interrupted_attempts,
    inflate_images,
    is_resumable,
    merge_resume_metrics,
    model_time_seconds,
    prepare_resume,
    stop_info,
    remaining_budget,
    resume_refusal,
)
from blenderbench.tasks import Task

# 1x1 PNG.
PNG_B64 = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJg"
           "gg==")
SIGNED_THINKING = [{"type": "thinking", "thinking": "plan the hull", "signature": "SIG-abc123"}]


class FakeBlender:
    instances: list["FakeBlender"] = []
    ready = True

    def __init__(self, exe, port=9876):
        self.launched_with = "unset"
        self.killed = False
        FakeBlender.instances.append(self)

    def launch(self, blend_file=None):
        self.launched_with = blend_file

    def wait_ready(self, timeout_s):
        return FakeBlender.ready

    def kill(self):
        self.killed = True
        return True


class FakeMCP:
    def __init__(self):
        self.calls = []

    async def list_tools_openai(self):
        return [{"type": "function", "function": {"name": "execute_blender_code",
                                                  "parameters": {"type": "object"}}},
                {"type": "function", "function": {"name": "get_screenshot_of_area_as_image",
                                                  "parameters": {"type": "object"}}}]

    async def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        if name == "get_screenshot_of_area_as_image":
            return ToolResult(text="", image_b64=PNG_B64, is_error=False)
        code = arguments.get("code", "") if isinstance(arguments, dict) else ""
        # Like Blender: a save writes the file, and the capture script renders and exports into its dirs.
        saved = re.search(r"save_as_mainfile\(filepath=r'([^']+)'", code)
        if saved:
            Path(saved.group(1)).write_bytes(b"BLEND:" + str(len(self.calls)).encode())
        shots = re.search(r"'renders_dir': '([^']+)'", code)
        if shots:
            Path(shots.group(1)).mkdir(parents=True, exist_ok=True)
            (Path(shots.group(1)) / "hero.png").write_bytes(b"NEW-RENDER")
            glb = re.search(r"'glb_path': '([^']+)'", code)
            if glb:
                Path(glb.group(1)).write_bytes(b"NEW-GLB")
        return ToolResult(text="ok", image_b64=None, is_error=False)


class RecordingProvider:
    """Scripted provider that keeps what it was sent."""

    def __init__(self, script):
        self._script = list(script)
        self.seen: list[list[dict]] = []
        self.route = "anthropic"

    async def chat(self, messages, tools):
        import copy
        self.seen.append(copy.deepcopy(messages))
        return self._script.pop(0)


def session_factory_for(sink: list):
    @asynccontextmanager
    async def factory(config):
        mcp = FakeMCP()
        sink.append(mcp)
        yield mcp
    return factory


def no_preview(run_path, blender_exe):
    return MaterialPreviewResult(False, run_path.name, status="skipped")


def _config(tmp_path: Path) -> Config:
    system = tmp_path / "_system" / "system.md"
    system.parent.mkdir(exist_ok=True)
    system.write_text("id: blender-bench\ntitle: Bench\nversion: v1\n---\nYou are in Blender-Bench.\n",
                      encoding="utf-8")
    return Config(blender_exe=Path("x"), runs_root=tmp_path, tasks_root=tmp_path, mcp_command=["x"],
                  tool_call_timeout_s=5, launch_timeout_s=1, capture=CaptureSettings())


def _task(tool_calls=2, wall_min=1) -> Task:
    return Task(id="t", title="T", category="modeling", difficulty=1, capture="stills", prompt="cube",
                budget_tool_calls=tool_calls, budget_wall_clock_min=wall_min)


CONTESTANT = Contestant(slug="m/raw", model="prov/m", vision=True)


async def exhausted_run(tmp_path: Path, *, cost=0.01) -> Path:
    """A real first session that stops at its tool-call budget with one call left unexecuted."""
    FakeBlender.ready = True
    first = ModelTurn(
        text=None,
        tool_calls=[ToolCall("c1", "execute_blender_code", {"code": "build()"}),
                    ToolCall("c2", "get_screenshot_of_area_as_image", {"area_ui_type": "VIEW_3D"}),
                    ToolCall("c3", "execute_blender_code", {"code": "never ran"})],
        tokens_in=100, tokens_out=10, cost_usd=cost, provider_content=SIGNED_THINKING + [
            {"type": "tool_use", "id": "c1", "name": "execute_blender_code", "input": {}}])
    run_dir = await run_once(_task(tool_calls=2, wall_min=1), CONTESTANT, _config(tmp_path),
                             RecordingProvider([first]), blender_cls=FakeBlender,
                             session_factory=session_factory_for([]))
    (run_dir / "scene.blend").write_bytes(b"BLENDER-saved-scene")  # FakeMCP's save writes nothing
    return run_dir


def _events(run_dir: Path) -> list[dict]:
    return [json.loads(line) for line in (run_dir / "transcript.jsonl").read_text(encoding="utf-8").splitlines()]


def _metrics(run_dir: Path) -> dict:
    return json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))


async def test_fresh_run_that_exhausts_its_budget_is_resumable(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    assert _events(run_dir)[-1] == {**_events(run_dir)[-1], "type": "status", "status": "budget_exhausted"}
    assert _metrics(run_dir)["status"] == "ok"
    assert _metrics(run_dir)["model_time_s"] is not None
    assert is_resumable(run_dir) is True


async def test_a_new_run_records_why_it_stopped_and_the_limits_it_had(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    metrics = _metrics(run_dir)
    assert metrics["stop_reason"] == "tool_calls"  # the 2-call budget was hit, not the clock
    assert metrics["budget"] == {"wall_clock_min": 1, "tool_calls": 2}
    assert _events(run_dir)[-1]["stop_reason"] == "tool_calls"
    info = stop_info(run_dir, metrics, _task(tool_calls=2, wall_min=1))
    assert info["stop_reason"] == "tool_calls" and info["time_limit_s"] == 60 and info["tool_call_limit"] == 2
    assert info["model_time_s"] == metrics["model_time_s"]


def test_stop_info_derives_the_reason_for_runs_recorded_before_it_existed(tmp_path):
    # no stop_reason / budget / model_time_s in the metrics: only the transcript's last status and the counts
    def old(name, **kw):
        run = _synthetic_run(tmp_path, name, **kw)
        data = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
        return run, data

    task = _task(tool_calls=50, wall_min=90)  # the task's current default; the run itself ran at 30
    run, data = old("time", )
    assert stop_info(run, data, task)["stop_reason"] == "time"  # 1 of 50 calls used: the clock stopped it
    assert stop_info(run, data, task)["time_limit_s"] == 30 * 60  # legacy default, not today's 90
    assert stop_info(run, data, task)["tool_call_limit"] == 50
    run, data = old("calls")
    data["tool_calls"] = 50
    assert stop_info(run, data, task)["stop_reason"] == "tool_calls"
    run, data = old("done", last="ok", done=True)
    assert stop_info(run, data, task)["stop_reason"] == "done"
    run, data = old("err", status="model_error", last="model_error")
    assert stop_info(run, data, task)["stop_reason"] == "error"
    run, data = old("quiet", last="ok")
    assert stop_info(run, data, task)["stop_reason"] == "no_tool_calls"
    run, data = old("oneshot", mode="oneshot", harness="oneshot")
    assert stop_info(run, data, task) == {"stop_reason": None, "model_time_s": None,
                                          "time_limit_s": None, "tool_call_limit": None}
    # a task that sets its own time keeps it; a recorded budget beats both
    run, data = old("explicit")
    assert stop_info(run, data, _task(tool_calls=50, wall_min=45))["time_limit_s"] == 45 * 60
    data["budget"] = {"wall_clock_min": 20, "tool_calls": 7}
    assert stop_info(run, data, task)["time_limit_s"] == 20 * 60
    assert stop_info(run, data, task)["tool_call_limit"] == 7


def test_a_transcript_without_model_calls_cannot_be_replayed(tmp_path):
    run = _synthetic_run(tmp_path, "old")
    lines = [json.loads(x) for x in (run / "transcript.jsonl").read_text(encoding="utf-8").splitlines()]
    (run / "transcript.jsonl").write_text(
        "\n".join(json.dumps(x) for x in lines if x.get("type") != "llm_call") + "\n", encoding="utf-8")
    reason, _, _ = resume_refusal(run, _task())
    assert reason and "predates model-call records" in reason


async def test_history_keeps_signed_thinking_images_and_answers_unexecuted_calls(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    ctx = prepare_resume(run_dir, _task(tool_calls=10, wall_min=10), CONTESTANT, runner="pc1")
    msgs = ctx.state.messages
    assert [m["role"] for m in msgs] == ["system", "user", "assistant", "tool", "tool", "user", "tool"]
    assistant = msgs[2]
    assert assistant["provider_content"][0] == SIGNED_THINKING[0]  # verbatim, signature included
    assert [tc["id"] for tc in assistant["tool_calls"]] == ["c1", "c2", "c3"]
    assert msgs[3]["content"] == "ok"
    # the screenshot is back as a data URL (not a bb-image marker) in its own user message
    assert msgs[5]["content"][0]["image_url"]["url"] == "data:image/png;base64," + PNG_B64
    unexecuted = msgs[6]
    assert unexecuted["tool_call_id"] == "c3"
    assert "was not executed" in unexecuted["content"]
    assert "time limit" in unexecuted["content"] and "resumed" in unexecuted["content"]
    assert "Python state" in unexecuted["content"] and "Blender was restarted" in unexecuted["content"]
    assert "9 minutes" in unexecuted["content"] or "10 minutes" in unexecuted["content"]
    assert "8 tool calls remain" in unexecuted["content"]
    assert ctx.unexecuted == [{"id": "c3", "name": "execute_blender_code"}]
    assert ctx.state.last_call_index == 1


async def test_resume_continues_the_same_run_in_its_own_scene(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    before = _metrics(run_dir)
    # stale outputs of the old scene
    (run_dir / "scene.preview.glb").write_bytes(b"old")
    (run_dir / "material-preview.json").write_text("{}")
    (run_dir / "scene.web.glb").write_bytes(b"old")
    (run_dir / "splat").mkdir()
    (run_dir / "splat" / "status.json").write_text(json.dumps({"stage": "done"}))
    (run_dir / "renders" / "orbit.webm").write_bytes(b"old")
    task = _task(tool_calls=10, wall_min=10)
    provider = RecordingProvider([
        ModelTurn(text=None, tool_calls=[ToolCall("d1", "execute_blender_code", {"code": "camera()"})],
                  tokens_in=50, tokens_out=5, cost_usd=0.02, provider_content=SIGNED_THINKING),
        ModelTurn(text="DONE", tool_calls=[], tokens_in=60, tokens_out=2, cost_usd=0.03)])
    mcps: list[FakeMCP] = []
    FakeBlender.instances.clear()
    out = await resume_run(run_dir, task, CONTESTANT, _config(tmp_path), provider, runner="pc1",
                           blender_cls=FakeBlender, session_factory=session_factory_for(mcps), defer_post_steps=True)
    assert out == run_dir
    # the same launch path, on the run's saved scene
    assert FakeBlender.instances[0].launched_with == run_dir / "scene.blend"
    assert FakeBlender.instances[0].killed is True
    # the model continued from the rebuilt history, not from a fresh prompt
    assert provider.seen[0][-1]["tool_call_id"] == "c3"
    assert provider.seen[1][-1]["role"] == "tool" and provider.seen[1][-1]["content"] == "ok"
    # the transcript is appended to, with a resume event first and call indices continuing
    events = _events(run_dir)
    kinds = [e["type"] for e in events]
    assert kinds.count("system_prompt") == 1 and kinds.count("resume") == 1
    resume_event = events[kinds.index("resume")]
    assert resume_event["previous_status"] == "budget_exhausted"
    assert resume_event["unexecuted_tool_calls"] == [{"id": "c3", "name": "execute_blender_code"}]
    assert [e["call_index"] for e in events if e["type"] == "llm_call"] == [1, 2, 3]
    assert events[-1]["type"] == "status" and events[-1]["done_declared"] is True
    # the saved scene is saved over again and old derived outputs are gone
    assert any("save_as_mainfile" in a.get("code", "") for _, a in mcps[0].calls)
    for gone in ("scene.preview.glb", "material-preview.json", "scene.web.glb", "splat"):
        assert not (run_dir / gone).exists(), gone
    assert not (run_dir / "renders" / "orbit.webm").exists()
    # metrics: totals across both sessions, outcome of the resumed one, visible resume record
    m = _metrics(run_dir)
    assert m["status"] == "ok" and m["done_declared"] is True
    assert before["stop_reason"] == "tool_calls" and m["stop_reason"] == "done"  # the last session's
    assert m["budget"] == {"wall_clock_min": 10, "tool_calls": 10}  # the task's full budget
    assert m["tool_calls"] == before["tool_calls"] + 1 == 3
    assert m["turns"] == before["turns"] + 2 == 3
    assert m["tokens_in"] == 100 + 50 + 60
    assert m["cost_usd"] == pytest.approx(0.01 + 0.02 + 0.03)
    assert m["duration_s"] >= before["duration_s"]
    assert m["system_prompt_version"] == before["system_prompt_version"]
    assert m["started_at"] == before["started_at"]
    assert len(m["resumed"]) == 1
    rec = m["resumed"][0]
    assert rec["previous_status"] == "budget_exhausted" and rec["runner"] == "pc1"
    assert rec["previous_duration_s"] == before["duration_s"]
    assert m["model_time_s"] >= before["model_time_s"]
    # done: no longer resumable
    assert is_resumable(run_dir) is False


async def test_resume_budget_is_what_the_first_session_left(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    task = _task(tool_calls=2 + 1, wall_min=10)  # one tool call left
    provider = RecordingProvider([
        ModelTurn(text=None, tool_calls=[ToolCall("d1", "execute_blender_code", {"code": "a"}),
                                         ToolCall("d2", "execute_blender_code", {"code": "b"})],
                  tokens_in=1, tokens_out=1, cost_usd=0.0)])
    mcps: list[FakeMCP] = []
    await resume_run(run_dir, task, CONTESTANT, _config(tmp_path), provider, blender_cls=FakeBlender,
                     session_factory=session_factory_for(mcps))
    ran = [a.get("code") for _, a in mcps[0].calls if "save_as_mainfile" not in a.get("code", "")]
    assert ran[:1] == ["a"] and "b" not in ran  # the second call hit the budget
    assert _events(run_dir)[-1]["status"] == "budget_exhausted"
    assert _metrics(run_dir)["tool_calls"] == 3


def test_remaining_budget_math():
    task = _task(tool_calls=50, wall_min=90)
    rem = remaining_budget(task, 1833.2, 49)
    assert rem.wall_clock_s == pytest.approx(90 * 60 - 1833.2)
    assert rem.tool_calls == 1
    assert rem.loop_s_before == 1833.2 and rem.tool_calls_before == 49


async def test_refuses_when_nothing_remains(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    reason, _, _ = resume_refusal(run_dir, _task(tool_calls=2, wall_min=10))
    assert reason and "no tool calls left" in reason
    # working time is the other limit: rewrite the recorded loop time to the whole budget
    metrics = _metrics(run_dir)
    metrics["model_time_s"] = 10 * 60 - (MIN_RESUME_WALL_S - 1)
    (run_dir / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    reason, _, _ = resume_refusal(run_dir, _task(tool_calls=50, wall_min=10))
    assert reason and "no working time left" in reason
    with pytest.raises(ResumeError, match="no working time left"):
        prepare_resume(run_dir, _task(tool_calls=50, wall_min=10), CONTESTANT)


def _synthetic_run(tmp_path: Path, name: str, *, status="ok", last="budget_exhausted",
                   done=False, harness="raw", mode="full", blend=True) -> Path:
    run = tmp_path / name
    run.mkdir()
    (run / "metrics.json").write_text(json.dumps({
        "task": "t", "status": status, "done_declared": done, "harness": harness, "mode": mode,
        "tool_calls": 1, "duration_s": 5.0, "rep": 1}), encoding="utf-8")
    writer = TranscriptWriter(run / "transcript.jsonl")
    writer.event("system_prompt", text="s")
    writer.event("llm_call", call_index=1, request={"messages": []}, response={"text": "", "tool_calls": []})
    writer.event("status", status=last, done_declared=done)
    writer.close()
    if blend:
        (run / "scene.blend").write_bytes(b"x")
    return run


@pytest.mark.parametrize("kwargs, why", [
    (dict(last="ok", done=True), "declared DONE"),
    (dict(status="model_error", last="model_error"), "model_error"),
    (dict(status="cancelled", last="cancelled"), "cancelled"),
    (dict(status="hang", last="hang"), "hang"),
    (dict(status="refused", last="refused"), "refused"),
    (dict(status="crash", last="crash"), "crash"),
    (dict(last="ok"), "ok"),
    (dict(harness="oneshot", mode="oneshot"), "raw-harness"),
    (dict(blend=False), "scene.blend is missing"),
])
def test_refuses_runs_that_did_not_stop_at_their_budget(tmp_path, kwargs, why):
    run = _synthetic_run(tmp_path, "r", **kwargs)
    reason, _, _ = resume_refusal(run, _task())
    assert reason is not None and why in reason
    assert is_resumable(run, _task()) is False
    with pytest.raises(ResumeError):
        prepare_resume(run, _task(), CONTESTANT)


def test_a_synthetic_exhausted_run_passes_the_gate(tmp_path):
    run = _synthetic_run(tmp_path, "r")
    reason, _, remaining = resume_refusal(run, _task(tool_calls=10, wall_min=10))
    assert reason is None and remaining.tool_calls == 9


async def test_resume_that_never_starts_leaves_the_run_untouched(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    metrics_before = (run_dir / "metrics.json").read_text(encoding="utf-8")
    transcript_before = (run_dir / "transcript.jsonl").read_text(encoding="utf-8")
    FakeBlender.ready = False
    try:
        with pytest.raises(ResumeNotStarted) as caught:
            await resume_run(run_dir, _task(tool_calls=10, wall_min=10), CONTESTANT, _config(tmp_path),
                             RecordingProvider([]), blender_cls=FakeBlender,
                             session_factory=session_factory_for([]))
    finally:
        FakeBlender.ready = True
    assert caught.value.status == "env_error"
    assert (run_dir / "metrics.json").read_text(encoding="utf-8") == metrics_before
    assert (run_dir / "transcript.jsonl").read_text(encoding="utf-8") == transcript_before
    assert is_resumable(run_dir) is True


async def test_second_resume_sums_every_session(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    for n in (1, 2):
        # one call fits the remaining budget, the next one exhausts it again
        provider = RecordingProvider([
            ModelTurn(text=None, tool_calls=[ToolCall(f"e{n}", "execute_blender_code", {"code": "x"})],
                      tokens_in=1, tokens_out=1, cost_usd=0.01),
            ModelTurn(text=None, tool_calls=[ToolCall(f"f{n}", "execute_blender_code", {"code": "y"})],
                      tokens_in=1, tokens_out=1, cost_usd=0.01)])
        await resume_run(run_dir, _task(tool_calls=2 + n, wall_min=10), CONTESTANT, _config(tmp_path),
                         provider, blender_cls=FakeBlender, session_factory=session_factory_for([]))
    m = _metrics(run_dir)
    assert len(m["resumed"]) == 2 and m["tool_calls"] == 2 + 1 + 1 == 4
    assert m["turns"] == 1 + 2 + 2
    assert m["cost_usd"] == pytest.approx(0.01 + 0.02 + 0.02)


async def test_merge_marks_cost_unknown_when_either_side_is_unknown(tmp_path):
    run = await exhausted_run(tmp_path)
    ctx = prepare_resume(run, _task(tool_calls=10, wall_min=10), CONTESTANT)
    ctx.previous["cost_usd"] = 1.5
    merged = merge_resume_metrics(ctx, {"cost_usd": None, "turns": 2}, loop_s=3.0)
    assert merged["cost_usd"] is None and merged["turns"] == 1 + 2


def test_inflate_images_refuses_a_missing_sidecar(tmp_path):
    with pytest.raises(ResumeError, match="sidecar missing"):
        inflate_images({"url": "bb-image:screenshots/deadbeef.png"}, tmp_path)
    shots = tmp_path / "screenshots"
    shots.mkdir()
    (shots / "ab.png").write_bytes(base64.b64decode(PNG_B64))
    out = inflate_images([{"a": "x bb-image:screenshots/ab.png y"}], tmp_path)
    assert out[0]["a"].startswith("x data:image/png;base64,") and out[0]["a"].endswith(" y")


async def test_when_every_call_ran_the_notice_is_its_own_user_message(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    # drop the unexecuted-call situation: pretend c3 had a result recorded after the last call
    lines = [json.loads(line) for line in (run_dir / "transcript.jsonl").read_text(encoding="utf-8").splitlines()]
    status = lines.pop()
    lines += [{"type": "tool_call", "id": "c3", "name": "execute_blender_code", "arguments": {}},
              {"type": "tool_result", "tool_call_id": "c3", "name": "execute_blender_code", "text": "late",
               "is_error": False, "has_image": False}, status]
    (run_dir / "transcript.jsonl").write_text("\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8")
    ctx = prepare_resume(run_dir, _task(tool_calls=10, wall_min=10), CONTESTANT)
    assert ctx.unexecuted == []
    last = ctx.state.messages[-1]
    assert last["role"] == "user" and "resumed with more time" in last["content"]
    assert ctx.state.messages[-2] == {"role": "tool", "tool_call_id": "c3", "content": "late"}


def test_model_time_seconds_falls_back_to_transcript_timestamps(tmp_path):
    run = _synthetic_run(tmp_path, "r")
    assert model_time_seconds(run, {"model_time_s": 12.5}) == 12.5
    assert model_time_seconds(run, {}) >= 0


# --- a FINISH session that ends badly after its loop started ---------------------------------

class FailingMCP(FakeMCP):
    """execute_blender_code raises `error` (a hang or a crash mid tool call)."""

    def __init__(self, error):
        super().__init__()
        self.error = error

    async def call_tool(self, name, arguments):
        if name == "execute_blender_code" and arguments.get("code") != "pass-through" \
                and not str(arguments.get("code", "")).startswith("import bpy; bpy.ops.wm.save"):
            raise self.error
        return await super().call_tool(name, arguments)


def failing_session_factory(error):
    @asynccontextmanager
    async def factory(config):
        yield FailingMCP(error)
    return factory


class CancellingProvider(RecordingProvider):
    """Asks for a tool call, and the operator cancels while the model is still answering."""

    def __init__(self, control):
        super().__init__([])
        self.control = control

    async def chat(self, messages, tools):
        self.seen.append(list(messages))
        self.control.request_stop(OPERATOR_CANCEL)
        return ModelTurn(text=None, tool_calls=[ToolCall("x1", "execute_blender_code", {"code": "a()"})],
                         tokens_in=40, tokens_out=4, cost_usd=0.004)


class FailingProvider(RecordingProvider):
    async def chat(self, messages, tools):
        self.seen.append(list(messages))
        raise ProviderError("overloaded")


def _bytes(path: Path) -> bytes:
    return path.read_bytes()


@pytest.mark.parametrize("how", ["hang", "crash", "cancel"])
async def test_a_failed_finish_attempt_is_rolled_back_and_the_run_can_be_finished_again(tmp_path, how):
    run_dir = await exhausted_run(tmp_path)
    task = _task(tool_calls=10, wall_min=10)
    before = _metrics(run_dir)
    transcript_before = _bytes(run_dir / "transcript.jsonl")
    scene_before = _bytes(run_dir / "scene.blend")
    (run_dir / "renders" / "hero.png").write_bytes(b"old hero")
    control = RunControl()
    if how == "cancel":
        provider, factory = CancellingProvider(control), session_factory_for([])
    else:
        error = asyncio.TimeoutError() if how == "hang" else RuntimeError("blender gone")
        provider = RecordingProvider([ModelTurn(
            text=None, tool_calls=[ToolCall("x1", "execute_blender_code", {"code": "a()"})],
            tokens_in=40, tokens_out=4, cost_usd=0.004)])
        factory = failing_session_factory(error)
    with pytest.raises(ResumeAttemptFailed) as caught:
        await resume_run(run_dir, task, CONTESTANT, _config(tmp_path), provider, blender_cls=FakeBlender,
                         session_factory=factory, defer_post_steps=True,
                         control=control)
    assert caught.value.status == {"hang": "hang", "crash": "crash", "cancel": "cancelled"}[how]
    assert "can be finished again" in str(caught.value)
    # the run reads exactly as before: transcript, scene and outputs are untouched ...
    assert _bytes(run_dir / "transcript.jsonl") == transcript_before
    assert _bytes(run_dir / "scene.blend") == scene_before
    assert (run_dir / "renders" / "hero.png").read_bytes() == b"old hero"
    kept = list(run_dir.glob("transcript.attempt-*.jsonl"))
    assert len(kept) == 1 and '"type": "resume"' in kept[0].read_text(encoding="utf-8")
    # ... except that the attempt's spend is on the books and its outcome is recorded
    after = _metrics(run_dir)
    assert after["status"] == "ok" and after["done_declared"] is False and after["stop_reason"] == "tool_calls"
    # only the money is charged to the run (I4): its work counts match the transcript it still has
    assert after["cost_usd"] == pytest.approx(before["cost_usd"] + 0.004)
    for key in ("tool_calls", "turns", "tokens_in", "tokens_out", "model_time_s", "duration_s"):
        assert after[key] == before[key], key
    record = after["resumed"][-1]
    assert record["outcome"] == caught.value.status and record["rolled_back"] is True
    assert record["tokens_in"] == 40 and record["cost_usd"] == pytest.approx(0.004)
    assert not (run_dir / ".resume-attempt").exists()
    assert is_resumable(run_dir, task) is True
    # a later FINISH continues from the very same history, and nothing of the failed attempt leaks in
    again = RecordingProvider([ModelTurn(text="DONE", tool_calls=[], tokens_in=10, tokens_out=1, cost_usd=0.001)])
    await resume_run(run_dir, task, CONTESTANT, _config(tmp_path), again, blender_cls=FakeBlender,
                     session_factory=session_factory_for([]), defer_post_steps=True)
    assert [m["role"] for m in again.seen[0]] == ["system", "user", "assistant", "tool", "tool", "user", "tool"]
    done = _metrics(run_dir)
    assert done["done_declared"] is True and done["stop_reason"] == "done"
    assert [r["rolled_back"] for r in done["resumed"]] == [True, False]


class ErrorAfterWork(RecordingProvider):
    """One tool call, then the provider fails (a 429 or a spend cap hit mid-session)."""

    async def chat(self, messages, tools):
        self.seen.append(list(messages))
        if len(self.seen) == 1:
            return ModelTurn(text=None, tool_calls=[ToolCall("w1", "execute_blender_code", {"code": "work()"})],
                             tokens_in=30, tokens_out=3, cost_usd=0.003)
        raise ProviderError("overloaded")


async def test_a_provider_error_after_work_keeps_the_new_scene_and_stays_finishable(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    task = _task(tool_calls=10, wall_min=10)
    (run_dir / "renders" / "hero.png").write_bytes(b"old hero")
    await resume_run(run_dir, task, CONTESTANT, _config(tmp_path), ErrorAfterWork([]), blender_cls=FakeBlender,
                     session_factory=session_factory_for([]), defer_post_steps=True)
    m = _metrics(run_dir)
    assert m["status"] == "ok" and m["done_declared"] is False  # still the budget-exhausted run it was
    assert m["resumed"][-1]["outcome"] == "model_error" and m["resumed"][-1]["rolled_back"] is False
    assert m["resumed"][-1]["scene_changed"] is True
    assert any("provider call failed" in e for e in m["errors"])
    assert (run_dir / "renders" / "hero.png").read_bytes() == b"NEW-RENDER"  # the work was kept and captured
    last = _events(run_dir)[-1]
    assert last["type"] == "status" and last["status"] == "budget_exhausted"
    assert last["after_failed_attempt"] == "model_error"
    assert is_resumable(run_dir, task) is True
    again = RecordingProvider([ModelTurn(text="DONE", tool_calls=[], tokens_in=10, tokens_out=1, cost_usd=0.0)])
    await resume_run(run_dir, task, CONTESTANT, _config(tmp_path), again, blender_cls=FakeBlender,
                     session_factory=session_factory_for([]), defer_post_steps=True)
    assert _metrics(run_dir)["done_declared"] is True


def test_a_run_whose_rollback_failed_says_why_it_cannot_be_finished(tmp_path):
    run = _synthetic_run(tmp_path, "r")
    data = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
    data["resume_blocked"] = "a failed FINISH attempt could not be rolled back (disk full)"
    (run / "metrics.json").write_text(json.dumps(data), encoding="utf-8")
    reason, _, _ = resume_refusal(run, _task())
    assert reason == data["resume_blocked"]


# --- a FINISH attempt is a transaction on the run dir ------------------------------------------

def _snapshot(run_dir: Path) -> dict:
    """Every file of the run (bytes), so "exactly as before" is checked, not assumed."""
    return {p.relative_to(run_dir).as_posix(): p.read_bytes() for p in sorted(run_dir.rglob("*")) if p.is_file()}


class RaisingProvider(RecordingProvider):
    async def chat(self, messages, tools):
        self.seen.append(list(messages))
        raise TypeError("request builder rejected the rebuilt history")


async def test_an_unexpected_exception_after_the_loop_started_restores_the_run(tmp_path):  # I1
    run_dir = await exhausted_run(tmp_path)
    task = _task(tool_calls=10, wall_min=10)
    before = _snapshot(run_dir)
    with pytest.raises(ResumeAttemptFailed) as caught:
        await resume_run(run_dir, task, CONTESTANT, _config(tmp_path), RaisingProvider([]),
                         blender_cls=FakeBlender, session_factory=session_factory_for([]), defer_post_steps=True)
    assert caught.value.status == "crash"
    assert _bytes(run_dir / "transcript.jsonl") == before["transcript.jsonl"]
    assert _bytes(run_dir / "scene.blend") == before["scene.blend"]
    assert not (run_dir / ATTEMPT_DIR).exists()
    assert _metrics(run_dir)["resumed"][-1]["outcome"] == "crash"
    assert is_resumable(run_dir, task) is True  # the tail is the budget_exhausted status again, so FINISH works


async def test_a_provider_error_before_any_tool_call_changes_nothing_and_fails_the_job(tmp_path):  # I3
    run_dir = await exhausted_run(tmp_path)
    task = _task(tool_calls=10, wall_min=10)
    (run_dir / "renders" / "hero.png").write_bytes(b"old hero")
    (run_dir / "splat").mkdir()
    (run_dir / "splat" / "status.json").write_text(json.dumps({"stage": "done"}))
    (run_dir / "scene.glb").write_bytes(b"old glb")
    before = _metrics(run_dir)
    mcps: list[FakeMCP] = []
    with pytest.raises(ResumeAttemptFailed) as caught:
        await resume_run(run_dir, task, CONTESTANT, _config(tmp_path), FailingProvider([]),
                         blender_cls=FakeBlender, session_factory=session_factory_for(mcps), defer_post_steps=True)
    assert caught.value.status == "model_error" and "overloaded" in str(caught.value)  # the job sees the error text
    # no scene save, no capture, nothing derived was touched
    assert mcps and not mcps[0].calls
    assert (run_dir / "splat" / "status.json").exists() and (run_dir / "scene.glb").read_bytes() == b"old glb"
    assert (run_dir / "renders" / "hero.png").read_bytes() == b"old hero"
    after = _metrics(run_dir)
    assert after["cost_usd"] == before["cost_usd"] and after["status"] == "ok"
    assert after["resumed"][-1]["outcome"] == "model_error" and after["resumed"][-1]["rolled_back"] is True
    assert is_resumable(run_dir, task) is True


class TimeoutOnCaptureMCP(FakeMCP):
    async def call_tool(self, name, arguments):
        if "'renders_dir'" in str(arguments.get("code", "")):
            raise asyncio.TimeoutError()
        return await super().call_tool(name, arguments)


async def test_a_capture_that_fails_after_a_good_loop_keeps_the_old_scene_and_outputs(tmp_path):  # I5
    run_dir = await exhausted_run(tmp_path)
    task = _task(tool_calls=10, wall_min=10)
    (run_dir / "renders" / "hero.png").write_bytes(b"old hero")
    (run_dir / "scene.glb").write_bytes(b"old glb")
    (run_dir / "splat").mkdir()
    (run_dir / "splat" / "status.json").write_text(json.dumps({"stage": "done"}))
    before = _snapshot(run_dir)
    provider = RecordingProvider([
        ModelTurn(text=None, tool_calls=[ToolCall("d1", "execute_blender_code", {"code": "camera()"})],
                  tokens_in=50, tokens_out=5, cost_usd=0.02),
        ModelTurn(text="DONE", tool_calls=[], tokens_in=60, tokens_out=2, cost_usd=0.03)])

    @asynccontextmanager
    async def factory(config):
        yield TimeoutOnCaptureMCP()

    with pytest.raises(ResumeAttemptFailed) as caught:
        await resume_run(run_dir, task, CONTESTANT, _config(tmp_path), provider, blender_cls=FakeBlender,
                         session_factory=factory, defer_post_steps=True)
    assert caught.value.status == "hang"
    after = _snapshot(run_dir)
    for name in ("scene.blend", "renders/hero.png", "scene.glb", "splat/status.json", "transcript.jsonl"):
        assert after[name] == before[name], name
    assert not (run_dir / ATTEMPT_DIR).exists()
    m = _metrics(run_dir)
    assert m["status"] == "ok" and m["done_declared"] is False  # still in voting, still finishable
    assert m["resumed"][-1]["outcome"] == "hang" and m["resumed"][-1]["tool_calls"] == 1
    assert m["cost_usd"] == pytest.approx(0.01 + 0.05)  # the money is spent, the work counts are not
    assert m["tool_calls"] == 2
    assert is_resumable(run_dir, task) is True


async def test_a_finish_that_only_answers_keeps_the_scene_and_every_output(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    (run_dir / "renders" / "hero.png").write_bytes(b"old hero")
    (run_dir / "scene.glb").write_bytes(b"old glb")
    scene = _bytes(run_dir / "scene.blend")
    again = RecordingProvider([ModelTurn(text="DONE", tool_calls=[], tokens_in=10, tokens_out=1, cost_usd=0.001)])
    await resume_run(run_dir, _task(tool_calls=10, wall_min=10), CONTESTANT, _config(tmp_path), again,
                     blender_cls=FakeBlender, session_factory=session_factory_for([]), defer_post_steps=True)
    assert _bytes(run_dir / "scene.blend") == scene and (run_dir / "scene.glb").read_bytes() == b"old glb"
    assert (run_dir / "renders" / "hero.png").read_bytes() == b"old hero"
    m = _metrics(run_dir)
    assert m["done_declared"] is True and m["resumed"][-1]["scene_changed"] is False


async def test_a_good_finish_swaps_in_the_staged_scene_and_outputs_and_leaves_no_attempt(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    (run_dir / "renders" / "hero.png").write_bytes(b"old hero")
    (run_dir / "scene.glb").write_bytes(b"old glb")
    provider = RecordingProvider([
        ModelTurn(text=None, tool_calls=[ToolCall("d1", "execute_blender_code", {"code": "camera()"})],
                  tokens_in=50, tokens_out=5, cost_usd=0.02),
        ModelTurn(text="DONE", tool_calls=[], tokens_in=60, tokens_out=2, cost_usd=0.03)])
    await resume_run(run_dir, _task(tool_calls=10, wall_min=10), CONTESTANT, _config(tmp_path), provider,
                     blender_cls=FakeBlender, session_factory=session_factory_for([]), defer_post_steps=True)
    assert _bytes(run_dir / "scene.blend").startswith(b"BLEND:")  # the session's own save
    assert (run_dir / "renders" / "hero.png").read_bytes() == b"NEW-RENDER"
    assert (run_dir / "scene.glb").read_bytes() == b"NEW-GLB"
    assert not (run_dir / ATTEMPT_DIR).exists()


def _open_attempt(tmp_path: Path, run_dir: Path) -> ResumeAttempt:
    ctx = prepare_resume(run_dir, _task(tool_calls=10, wall_min=10), CONTESTANT, runner="pc1")
    attempt = ResumeAttempt(ctx)
    attempt.begin()
    return attempt


def _dead_pid() -> int:
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait()
    return proc.pid


def _set_owner(attempt: ResumeAttempt, **fields) -> None:
    path = attempt.dir / "attempt.json"
    info = json.loads(path.read_text(encoding="utf-8"))
    info.update(fields)
    path.write_text(json.dumps(info), encoding="utf-8")


def _orphan(attempt: ResumeAttempt) -> None:
    """Make the attempt look like one a process that has since died left behind."""
    _set_owner(attempt, pid=_dead_pid(), process_started=None)


async def test_an_attempt_a_dead_process_left_behind_is_undone_at_startup(tmp_path):  # I2
    run_dir = await exhausted_run(tmp_path)
    (run_dir / "renders" / "hero.png").write_bytes(b"old hero")
    before = _snapshot(run_dir)
    attempt = _open_attempt(tmp_path, run_dir)
    # the session got as far as writing events, saving over the run's scene and staging new outputs ...
    with (run_dir / "transcript.jsonl").open("a", encoding="utf-8") as fh:
        fh.write('{"type": "resume"}\n{"type": "llm_call"}\n{"type": "tool_call", "id": "z"')
    (run_dir / "scene.blend").write_bytes(b"model saved over it")
    (attempt.dir / "staging" / "renders" / "hero.png").write_bytes(b"half captured")
    assert not is_resumable(run_dir)  # while it is open, the run is not offered
    assert "in progress" in resume_refusal(run_dir)[0]
    _orphan(attempt)  # ... and the process died: the next console start undoes it
    assert recover_interrupted_attempts(tmp_path) == [run_dir.name]
    assert recover_interrupted_attempts(tmp_path) == []
    after = _snapshot(run_dir)
    for name in ("transcript.jsonl", "scene.blend", "renders/hero.png"):
        assert after[name] == before[name], name
    assert not (run_dir / ATTEMPT_DIR).exists()
    m = _metrics(run_dir)
    assert m["status"] == "ok" and m["resumed"][-1]["outcome"] == "interrupted"
    assert is_resumable(run_dir, _task(tool_calls=10, wall_min=10)) is True
    assert len(list(run_dir.glob("transcript.attempt-*.jsonl"))) == 1


async def test_recovery_leaves_an_attempt_whose_owner_is_still_alive(tmp_path):  # N1
    run_dir = await exhausted_run(tmp_path)
    attempt = _open_attempt(tmp_path, run_dir)  # owned by this very process, which is running
    with (run_dir / "transcript.jsonl").open("a", encoding="utf-8") as fh:
        fh.write('{"type": "resume"}\n')
    grown = _bytes(run_dir / "transcript.jsonl")
    assert recover_interrupted_attempts(tmp_path) == []
    assert attempt.dir.exists() and _bytes(run_dir / "transcript.jsonl") == grown  # the live session is untouched
    # a recycled pid (alive, but started at another time) is not the owner
    _set_owner(attempt, process_started=1)
    assert recover_interrupted_attempts(tmp_path) == [run_dir.name]


async def test_recovery_leaves_an_attempt_that_belongs_to_another_machine(tmp_path):  # N1
    run_dir = await exhausted_run(tmp_path)
    attempt = _open_attempt(tmp_path, run_dir)
    _set_owner(attempt, host="some-other-pc", pid=_dead_pid(), process_started=None)
    assert recover_interrupted_attempts(tmp_path) == []
    assert attempt.dir.exists()


async def test_the_attempt_directory_is_never_synced(tmp_path):  # N1
    from blenderbench.splat_contract import is_syncable
    assert not is_syncable(ATTEMPT_DIR) and not is_syncable(ATTEMPT_DIR + "/staging/renders/hero.png")
    assert not is_syncable(ATTEMPT_DIR + "/old/scene.glb") and is_syncable("renders/hero.png")


async def test_a_second_attempt_on_a_run_is_refused_while_one_is_open(tmp_path):
    run_dir = await exhausted_run(tmp_path)
    first = _open_attempt(tmp_path, run_dir)
    with pytest.raises(ResumeError, match="already running"):
        ResumeAttempt(first.ctx).begin()
    assert first.dir.exists()  # the refused second begin did not disturb the open one


# --- the commit survives a crash anywhere: the run is wholly old or wholly new ----------------

class _Death(BaseException):
    """The process dying at one point of the commit sequence."""


_TRACKED = ("scene.blend", "renders/hero.png", "scene.glb", "lighting.json", "scene.web.glb",
            "splat/status.json", "transcript.jsonl")


def _stage_new_scene(run_dir: Path, attempt: ResumeAttempt) -> None:
    with (run_dir / "transcript.jsonl").open("a", encoding="utf-8") as fh:
        fh.write('{"type": "resume"}\n{"type": "status", "status": "budget_exhausted"}\n')
    staging = attempt.dir / "staging"
    (staging / "scene.blend").write_bytes(b"NEW scene")
    (staging / "scene.glb").write_bytes(b"NEW glb")
    (staging / "lighting.json").write_bytes(b"NEW lighting")
    (staging / "renders" / "hero.png").write_bytes(b"NEW hero")


async def _commit_sequence_run(tmp_path: Path, die_at: int | None, monkeypatch):
    """Runs swap_in, the metrics write and commit exactly as run_once does, dying at tick `die_at`
    (every os.replace, plus the gaps between the steps, and a torn metrics write). Returns (run_dir,
    ticks, old files, new files)."""
    run_dir = await exhausted_run(tmp_path)
    (run_dir / "renders" / "hero.png").write_bytes(b"OLD hero")
    (run_dir / "scene.glb").write_bytes(b"OLD glb")
    (run_dir / "lighting.json").write_bytes(b"OLD lighting")
    (run_dir / "scene.web.glb").write_bytes(b"OLD web")
    (run_dir / "splat").mkdir()
    (run_dir / "splat" / "status.json").write_bytes(b"OLD splat")
    attempt = _open_attempt(tmp_path, run_dir)
    old = {name: (run_dir / name).read_bytes() for name in _TRACKED}
    _stage_new_scene(run_dir, attempt)
    new = {name: b"NEW " + name.encode() for name in ()}  # filled from what the commit leaves
    ticks = {"n": 0}

    def tick():
        ticks["n"] += 1
        if die_at is not None and ticks["n"] == die_at:
            raise _Death()

    real_replace = os.replace

    def counting_replace(src, dst, *a, **k):
        tick()
        return real_replace(src, dst, *a, **k)

    monkeypatch.setattr(resume_mod.os, "replace", counting_replace)
    real_finish = resume_mod.finish_committed_attempt

    def dying_finish(run_path):
        tick()  # committed, nothing cleaned up yet
        import shutil
        shutil.rmtree(Path(run_path) / ATTEMPT_DIR / "old", ignore_errors=True)
        tick()  # the replaced outputs are gone, the record is not
        real_finish(run_path)

    monkeypatch.setattr(resume_mod, "finish_committed_attempt", dying_finish)
    new_metrics = {**_metrics(run_dir), "done_declared": True, "stop_reason": "done"}
    try:
        attempt.swap_in()
        tick()
        (run_dir / "metrics.json").write_text("{", encoding="utf-8")  # a torn write ...
        tick()
        (run_dir / "metrics.json").write_text(json.dumps(new_metrics), encoding="utf-8")
        tick()
        attempt.commit()
    except _Death:
        pass
    finally:
        monkeypatch.setattr(resume_mod.os, "replace", real_replace)
        monkeypatch.setattr(resume_mod, "finish_committed_attempt", real_finish)
    return run_dir, ticks["n"], old, attempt


async def test_the_commit_sequence_has_a_known_number_of_steps(tmp_path, monkeypatch):
    run_dir, n, old, attempt = await _commit_sequence_run(tmp_path, None, monkeypatch)
    assert n >= 10 and not (run_dir / ATTEMPT_DIR).exists()
    assert _bytes(run_dir / "renders" / "hero.png") == b"NEW hero" and _metrics(run_dir)["done_declared"] is True
    assert not (run_dir / "splat").exists() and not (run_dir / "scene.web.glb").exists()  # derived from the old scene


async def test_a_crash_at_every_point_of_the_commit_recovers_to_the_full_old_or_the_full_new_run(
        tmp_path_factory, monkeypatch):
    _, total, _, _ = await _commit_sequence_run(tmp_path_factory.mktemp("count"), None, monkeypatch)
    outcomes = set()
    for die_at in range(1, total + 1):
        tmp = tmp_path_factory.mktemp(f"die{die_at}")
        run_dir, _, old, attempt = await _commit_sequence_run(tmp, die_at, monkeypatch)
        if (run_dir / ATTEMPT_DIR).exists():
            _orphan(attempt)
            recover_interrupted_attempts(tmp)
        assert not (run_dir / ATTEMPT_DIR).exists(), die_at
        files = {name: (run_dir / name).read_bytes() if (run_dir / name).exists() else None for name in _TRACKED}
        m = _metrics(run_dir)  # always a readable, whole metrics.json
        if files["scene.blend"] == old["scene.blend"]:
            outcomes.add("old")
            for name in _TRACKED:
                assert files[name] == old[name], (die_at, name)  # nothing lost, nothing mixed in
            assert m["done_declared"] is False and m["status"] == "ok"
            assert is_resumable(run_dir, _task(tool_calls=10, wall_min=10)) is True
        else:
            outcomes.add("new")
            assert files["scene.blend"] == b"NEW scene" and files["renders/hero.png"] == b"NEW hero", die_at
            assert files["scene.glb"] == b"NEW glb" and files["lighting.json"] == b"NEW lighting", die_at
            assert files["splat/status.json"] is None and files["scene.web.glb"] is None, die_at
            assert m["done_declared"] is True, die_at  # the new metrics went with the new scene
        assert not list(run_dir.glob("*.tmp")), die_at
    assert outcomes == {"old", "new"}  # both sides of the commit point were exercised


async def test_a_rollback_interrupted_while_moving_the_old_outputs_back_loses_nothing(tmp_path, monkeypatch):  # N3
    run_dir = await exhausted_run(tmp_path)
    (run_dir / "renders" / "hero.png").write_bytes(b"OLD hero")
    (run_dir / "scene.glb").write_bytes(b"OLD glb")
    (run_dir / "lighting.json").write_bytes(b"OLD lighting")
    (run_dir / "scene.web.glb").write_bytes(b"OLD web")
    (run_dir / "splat").mkdir()
    (run_dir / "splat" / "status.json").write_bytes(b"OLD splat")
    attempt = _open_attempt(tmp_path, run_dir)
    old = {name: (run_dir / name).read_bytes() for name in _TRACKED}
    _stage_new_scene(run_dir, attempt)
    attempt.swap_in()  # installing_new: old outputs are in old/, new ones in place
    _orphan(attempt)
    real_move = resume_mod._move
    moved = []

    def dying_move(src, dst):
        if Path(src).parent.name == "old" and len(moved) == 2:  # two names are back, the rest still in old/
            raise _Death()
        real_move(src, dst)
        if Path(src).parent.name == "old":
            moved.append(Path(dst).name)

    monkeypatch.setattr(resume_mod, "_move", dying_move)
    with pytest.raises(_Death):
        recover_interrupted_attempts(tmp_path)
    monkeypatch.setattr(resume_mod, "_move", real_move)
    info = json.loads((attempt.dir / "attempt.json").read_text(encoding="utf-8"))
    assert info["phase"] == "restoring_old" and len(moved) == 2 and any((attempt.dir / "old").iterdir())
    # recovery again (twice): finishes the move-back, deletes nothing that was already restored
    assert recover_interrupted_attempts(tmp_path) == [run_dir.name]
    assert recover_interrupted_attempts(tmp_path) == []
    files = {name: (run_dir / name).read_bytes() if (run_dir / name).exists() else None for name in _TRACKED}
    assert files == old
    assert not (run_dir / ATTEMPT_DIR).exists() and _metrics(run_dir)["done_declared"] is False
    assert is_resumable(run_dir, _task(tool_calls=10, wall_min=10)) is True
