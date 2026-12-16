import asyncio
import json
from pathlib import Path

import pytest

from blenderbench.artifacts import TranscriptWriter
from blenderbench.blender.control import OPERATOR_CANCEL, RunControl
from blenderbench.mcp_client import ToolResult
from blenderbench.providers.base import (
    ModelTurn, ToolCall, record_provider_attempt, recorded_chat)
from blenderbench.providers.fake import FakeProvider
from blenderbench.providers.openrouter import ProviderError
from blenderbench.runners.raw import (
    MCP_SOCKET_TIMEOUT_S, MCP_TIMEOUT_NOTICE, SYSTEM_PROMPT, Budget, RawRunner)


class FakeMCP:
    def __init__(self, screenshot=False):
        self.calls: list[tuple[str, dict]] = []
        self._screenshot = screenshot

    async def list_tools_openai(self):
        return [{"type": "function",
                 "function": {"name": "execute_blender_code",
                              "description": "Run Python in Blender",
                              "parameters": {"type": "object"}}},
                {"type": "function",
                 "function": {"name": "get_screenshot_of_window_as_image",
                              "description": "Screenshot the viewport",
                              "parameters": {"type": "object"}}}]

    async def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        if name == "get_screenshot_of_window_as_image":
            return ToolResult(text="ok", image_b64="aGk=", is_error=False)
        return ToolResult(text="executed", image_b64=None, is_error=False)


def _transcript(tmp_path: Path) -> TranscriptWriter:
    # media_dir set so runs exercise the shipping contract: screenshots are
    # pulled out into content-addressed sidecars, not embedded as base64.
    return TranscriptWriter(tmp_path / "t.jsonl", media_dir=tmp_path / "screenshots")


async def test_run_completes_on_done(tmp_path):
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})],
                  tokens_in=10, tokens_out=5, cost_usd=0.01),
        ModelTurn(text="DONE", tool_calls=[], tokens_in=12, tokens_out=1, cost_usd=0.01),
    ])
    mcp = FakeMCP()
    runner = RawRunner(provider, vision=False)
    result = await runner.run("make a cube", mcp,
                              Budget(tool_calls=10, wall_clock_s=60),
                              _transcript(tmp_path))
    assert result.status == "ok"
    assert result.done_declared is True
    assert result.tool_calls == 1
    assert result.turns == 2
    assert result.tokens_in == 22          # summed across turns
    assert result.cost_usd == 0.02
    assert mcp.calls == [("execute_blender_code", {"code": "x"})]


async def test_cached_tokens_summed_and_caching_enabled(tmp_path):
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})],
                  tokens_in=10, tokens_out=5, cost_usd=0.01, cached_tokens=6),
        ModelTurn(text="DONE", tool_calls=[], tokens_in=12, tokens_out=1,
                  cost_usd=0.01, cached_tokens=9),
    ])
    runner = RawRunner(provider, vision=False)
    result = await runner.run("make a cube", FakeMCP(),
                              Budget(tool_calls=10, wall_clock_s=60),
                              _transcript(tmp_path))
    assert result.cached_tokens == 15         # summed across turns
    assert result.caching_enabled is True


async def test_budget_exhaustion_stops_run(tmp_path):
    looping_turn = ModelTurn(
        text=None, tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})])
    provider = FakeProvider([looping_turn] * 5)
    runner = RawRunner(provider, vision=False)
    result = await runner.run("loop", FakeMCP(),
                              Budget(tool_calls=3, wall_clock_s=600),
                              _transcript(tmp_path))
    assert result.status == "budget_exhausted"
    assert result.done_declared is False
    assert result.tool_calls == 3


async def test_screenshot_image_reaches_messages_when_vision(tmp_path):
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "get_screenshot_of_window_as_image", {})]),
        ModelTurn(text="DONE", tool_calls=[]),
    ])
    runner = RawRunner(provider, vision=True)
    result = await runner.run("look", FakeMCP(screenshot=True),
                              Budget(tool_calls=10, wall_clock_s=60),
                              _transcript(tmp_path))
    assert result.images_delivered == 1


async def test_screenshot_tool_hidden_when_blind(tmp_path):
    seen_tools = {}

    class RecordingProvider(FakeProvider):
        async def chat(self, messages, tools):
            seen_tools["tools"] = tools
            return await super().chat(messages, tools)

    provider = RecordingProvider([ModelTurn(text="DONE", tool_calls=[])])
    runner = RawRunner(provider, vision=False)
    await runner.run("x", FakeMCP(), Budget(tool_calls=5, wall_clock_s=60),
                     _transcript(tmp_path))
    names = [t["function"]["name"] for t in seen_tools["tools"]]
    assert "get_screenshot_of_window_as_image" not in names


async def test_transcript_records_tool_calls(tmp_path):
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})]),
        ModelTurn(text="DONE", tool_calls=[]),
    ])
    runner = RawRunner(provider, vision=False)
    tw = _transcript(tmp_path)
    await runner.run("x", FakeMCP(), Budget(tool_calls=5, wall_clock_s=60), tw)
    tw.close()
    types = [json.loads(l)["type"]
             for l in (tmp_path / "t.jsonl").read_text().splitlines()]
    assert types[0] == "system_prompt"
    assert "tool_call" in types and "tool_result" in types


async def test_transcript_records_complete_llm_calls_and_tool_payloads(tmp_path):
    long_result = "result:" + "x" * 5000

    class FullPayloadMCP(FakeMCP):
        async def call_tool(self, name, arguments):
            self.calls.append((name, arguments))
            return ToolResult(text=long_result, image_b64="aW1hZ2U=", is_error=False)

    provider = FakeProvider([
        ModelTurn(text="working", tool_calls=[ToolCall(
            "call-full", "execute_blender_code", {"code": "x"},
            raw_arguments='{ "code" : "x" }')], tokens_in=10, tokens_out=5),
        ModelTurn(text="DONE", tool_calls=[]),
    ])
    tw = _transcript(tmp_path)
    await RawRunner(provider, vision=True).run(
        "make everything", FullPayloadMCP(),
        Budget(tool_calls=5, wall_clock_s=60), tw)
    tw.close()

    events = [json.loads(line) for line in
              (tmp_path / "t.jsonl").read_text(encoding="utf-8").splitlines()]
    calls = [event for event in events if event["type"] == "llm_call"]
    assert len(calls) == 2
    assert calls[0]["request"]["messages"][0]["content"] == SYSTEM_PROMPT
    assert calls[0]["request"]["messages"][1]["content"] == "make everything"
    assert calls[0]["request"]["tools"][0]["function"]["description"] == "Run Python in Blender"
    response_call = calls[0]["response"]["tool_calls"][0]
    assert response_call == {
        "id": "call-full", "name": "execute_blender_code",
        "arguments": {"code": "x"}, "raw_arguments": '{ "code" : "x" }',
        "parse_error": None,
    }

    tool_call = next(event for event in events if event["type"] == "tool_call")
    assert tool_call["id"] == "call-full"
    assert tool_call["raw_arguments"] == '{ "code" : "x" }'
    tool_result = next(event for event in events if event["type"] == "tool_result")
    assert tool_result["tool_call_id"] == "call-full"
    assert tool_result["text"] == long_result
    # The image is pulled out to a content-addressed sidecar, not inlined.
    assert "image_b64" not in tool_result
    assert tool_result["has_image"] is True
    assert tool_result["image_ref"].startswith("screenshots/")
    assert tool_result["image_ref"].endswith(".png")

    second_messages = calls[1]["request"]["messages"]
    assistant = next(message for message in second_messages
                     if message["role"] == "assistant")
    assert assistant["tool_calls"][0]["id"] == "call-full"
    assert assistant["tool_calls"][0]["function"]["arguments"] == '{ "code" : "x" }'
    assert any(message.get("role") == "tool" and message["content"] == long_result
               for message in second_messages)
    image_message = next(message for message in second_messages
                         if isinstance(message.get("content"), list))
    # The data URL in the replayed history is replaced by the sidecar marker.
    url = image_message["content"][0]["image_url"]["url"]
    assert url.startswith("bb-image:screenshots/")
    assert url.endswith(".png")
    # Same bytes, one file: the tool_result ref and the message marker agree.
    assert tool_result["image_ref"] in url


async def test_transcript_records_failed_llm_call(tmp_path):
    class BoomProvider:
        async def chat(self, messages, tools):
            raise RuntimeError("provider exploded with full detail")

    tw = _transcript(tmp_path)
    with pytest.raises(RuntimeError, match="full detail"):
        await RawRunner(BoomProvider(), vision=False).run(
            "original prompt", FakeMCP(), Budget(tool_calls=5, wall_clock_s=60), tw)
    tw.close()

    events = [json.loads(line) for line in
              (tmp_path / "t.jsonl").read_text(encoding="utf-8").splitlines()]
    call = next(event for event in events if event["type"] == "llm_call")
    assert call["request"]["messages"][1]["content"] == "original prompt"
    assert call["response"] is None
    assert call["error"]["type"] == "builtins.RuntimeError"
    assert call["error"]["message"] == "provider exploded with full detail"


async def test_concurrent_llm_calls_keep_provider_attempts_isolated(tmp_path):
    class ConcurrentProvider:
        async def chat(self, messages, tools):
            marker = messages[0]["content"]
            record_provider_attempt({"marker": marker, "stage": "start"})
            await asyncio.sleep(0.02 if marker == "slow" else 0)
            record_provider_attempt({"marker": marker, "stage": "finish"})
            return ModelTurn(text=marker)

    provider = ConcurrentProvider()
    slow = TranscriptWriter(tmp_path / "slow.jsonl")
    fast = TranscriptWriter(tmp_path / "fast.jsonl")
    await asyncio.gather(
        recorded_chat(provider, [{"role": "user", "content": "slow"}], [], slow, 1),
        recorded_chat(provider, [{"role": "user", "content": "fast"}], [], fast, 1),
    )
    slow.close()
    fast.close()

    slow_event = json.loads((tmp_path / "slow.jsonl").read_text(encoding="utf-8"))
    fast_event = json.loads((tmp_path / "fast.jsonl").read_text(encoding="utf-8"))
    assert {attempt["marker"] for attempt in slow_event["provider_attempts"]} == {"slow"}
    assert {attempt["marker"] for attempt in fast_event["provider_attempts"]} == {"fast"}


# --- Finding 1: DONE detection must be anchored, not a bare substring check ---

async def test_done_declared_true_when_text_ends_with_done(tmp_path):
    provider = FakeProvider([
        ModelTurn(text="Everything is set up. DONE.", tool_calls=[]),
    ])
    runner = RawRunner(provider, vision=False)
    result = await runner.run("x", FakeMCP(), Budget(tool_calls=5, wall_clock_s=60),
                              _transcript(tmp_path))
    assert result.done_declared is True


async def test_done_declared_false_for_unanchored_substring(tmp_path):
    provider = FakeProvider([
        ModelTurn(text="I have NOT DONE this yet, more work needed", tool_calls=[]),
    ])
    runner = RawRunner(provider, vision=False)
    result = await runner.run("x", FakeMCP(), Budget(tool_calls=5, wall_clock_s=60),
                              _transcript(tmp_path))
    assert result.done_declared is False
    assert result.status == "ok"


# --- Finding 2: wall clock must be re-checked inside a turn's tool-call batch ---

class SlowMCP(FakeMCP):
    def __init__(self, delay):
        super().__init__()
        self._delay = delay

    async def call_tool(self, name, arguments):
        await asyncio.sleep(self._delay)
        return await super().call_tool(name, arguments)


async def test_wall_clock_checked_within_tool_batch(tmp_path):
    turn = ModelTurn(text=None, tool_calls=[
        ToolCall("1", "execute_blender_code", {"code": "a"}),
        ToolCall("2", "execute_blender_code", {"code": "b"}),
    ])
    provider = FakeProvider([turn])
    mcp = SlowMCP(delay=0.05)
    runner = RawRunner(provider, vision=False)
    result = await runner.run("x", mcp, Budget(tool_calls=10, wall_clock_s=0.01),
                              _transcript(tmp_path))
    assert result.status == "budget_exhausted"
    assert len(mcp.calls) == 1


# --- Finding 3: non-timeout exceptions from a tool call must not crash the run ---

class CrashingMCP(FakeMCP):
    async def call_tool(self, name, arguments):
        raise RuntimeError("boom")


async def test_tool_call_exception_sets_crash_status(tmp_path):
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})]),
    ])
    runner = RawRunner(provider, vision=False)
    tw = _transcript(tmp_path)
    result = await runner.run("x", CrashingMCP(),
                              Budget(tool_calls=10, wall_clock_s=60), tw)
    tw.close()
    assert result.status == "crash"
    assert any("boom" in e and "execute_blender_code" in e for e in result.errors)
    events = [json.loads(l) for l in (tmp_path / "t.jsonl").read_text().splitlines()]
    status_event = [e for e in events if e["type"] == "status"][0]
    assert status_event["status"] == "crash"
    assert "done_declared" in status_event
    tool_error = next(e for e in events if e["type"] == "tool_error")
    assert tool_error["tool_call_id"] == "1"
    assert tool_error["error"]["type"] == "builtins.RuntimeError"
    assert tool_error["error"]["message"] == "boom"


# --- Finding 4: a tool call that never returns must trip the per-call timeout ---

class HangingMCP(FakeMCP):
    async def call_tool(self, name, arguments):
        await asyncio.sleep(10)
        return await super().call_tool(name, arguments)


async def test_tool_call_hang_sets_hang_status(tmp_path):
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})]),
    ])
    runner = RawRunner(provider, vision=False, tool_call_timeout_s=0.05)
    tw = _transcript(tmp_path)
    result = await runner.run("x", HangingMCP(),
                              Budget(tool_calls=10, wall_clock_s=60), tw)
    tw.close()
    assert result.status == "hang"
    events = [json.loads(l) for l in (tmp_path / "t.jsonl").read_text().splitlines()]
    status_event = [e for e in events if e["type"] == "status"][0]
    assert status_event["status"] == "hang"
    assert "done_declared" in status_event
    tool_error = next(e for e in events if e["type"] == "tool_error")
    assert tool_error["tool_call_id"] == "1"
    assert tool_error["error"]["type"] == "builtins.TimeoutError"
    assert tool_error["timeout_s"] == 0.05


async def test_mcp_socket_timeout_is_recoverable_and_explained(tmp_path):
    # blender-mcp's own 300 s timeout returns an error while Blender keeps
    # running the code; the run must continue and the model gets a clear note.
    class SlowCallMCP(FakeMCP):
        async def call_tool(self, name, arguments):
            self.calls.append((name, arguments))
            if len(self.calls) == 1:
                return ToolResult(
                    text="Error executing tool execute_blender_code: Blender "
                         "connection timed out at localhost:9876",
                    image_b64=None, is_error=True)
            return ToolResult(text="executed", image_b64=None, is_error=False)

    provider = FakeProvider([
        ModelTurn(text=None, tool_calls=[
            ToolCall("1", "execute_blender_code", {"code": "build_village()"})]),
        ModelTurn(text=None, tool_calls=[
            ToolCall("2", "execute_blender_code", {"code": "check()"})]),
        ModelTurn(text="DONE", tool_calls=[]),
    ])
    runner = RawRunner(provider, vision=False)
    tw = _transcript(tmp_path)
    result = await runner.run("x", SlowCallMCP(),
                              Budget(tool_calls=10, wall_clock_s=60), tw)
    tw.close()

    assert result.status == "ok"
    assert result.tool_calls == 2
    events = [json.loads(l) for l in (tmp_path / "t.jsonl").read_text().splitlines()]
    first = next(e for e in events if e["type"] == "tool_result")
    assert first["is_error"] is True
    assert first["text"] == MCP_TIMEOUT_NOTICE
    assert not any(e["type"] == "tool_error" for e in events)


def test_default_watchdog_exceeds_mcp_socket_timeout():
    from blenderbench.config import load_config
    cfg = load_config(Path(__file__).parents[1] / "config.toml")
    assert cfg.tool_call_timeout_s > MCP_SOCKET_TIMEOUT_S


async def test_tool_timeout_kills_blender_before_mcp_call_is_cancelled(tmp_path):
    order = []

    class OrderedHangingMCP(FakeMCP):
        async def call_tool(self, name, arguments):
            try:
                await asyncio.Event().wait()
            finally:
                order.append("mcp-cancelled")

    provider = FakeProvider([
        ModelTurn(text=None, tool_calls=[
            ToolCall("1", "execute_blender_code", {"code": "while True: pass"})
        ]),
    ])
    control = RunControl()
    control.bind_terminator(lambda: order.append("blender-killed") or True)
    runner = RawRunner(provider, vision=False, tool_call_timeout_s=0.01)
    tw = _transcript(tmp_path)

    result = await runner.run(
        "x", OrderedHangingMCP(), Budget(tool_calls=10, wall_clock_s=60), tw,
        control=control,
    )
    tw.close()

    assert result.status == "hang"
    assert order == ["blender-killed", "mcp-cancelled"]


async def test_operator_cancel_sets_cancelled_status(tmp_path):
    started = asyncio.Event()

    class OperatorHangingMCP(FakeMCP):
        async def call_tool(self, name, arguments):
            started.set()
            await asyncio.Event().wait()

    provider = FakeProvider([
        ModelTurn(text=None, tool_calls=[
            ToolCall("1", "execute_blender_code", {"code": "slow()"})
        ]),
    ])
    control = RunControl()
    control.bind_terminator(lambda: True)
    runner = RawRunner(provider, vision=False, tool_call_timeout_s=10)
    tw = _transcript(tmp_path)
    run_task = asyncio.create_task(runner.run(
        "x", OperatorHangingMCP(), Budget(tool_calls=10, wall_clock_s=60), tw,
        control=control,
    ))

    await started.wait()
    await control.stop(OPERATOR_CANCEL)
    result = await run_task
    tw.close()

    assert result.status == "cancelled"
    assert any("cancelled by operator" in error for error in result.errors)


# --- Malformed tool arguments: feed the error back, retry up to the cap ---

def _malformed_call(call_id="m1"):
    return ToolCall(call_id, "execute_blender_code", arguments=None,
                    raw_arguments='{"code": "trunca', parse_error="Unterminated string")


async def test_malformed_tool_call_is_fed_back_and_model_recovers(tmp_path):
    seen_messages = {}

    class RecordingProvider(FakeProvider):
        async def chat(self, messages, tools):
            seen_messages["last"] = list(messages)
            return await super().chat(messages, tools)

    provider = RecordingProvider([
        ModelTurn(text=None, tool_calls=[_malformed_call()]),
        ModelTurn(text=None,
                  tool_calls=[ToolCall("2", "execute_blender_code", {"code": "x"})]),
        ModelTurn(text="DONE", tool_calls=[]),
    ])
    mcp = FakeMCP()
    runner = RawRunner(provider, vision=False)
    result = await runner.run("x", mcp, Budget(tool_calls=10, wall_clock_s=60),
                              _transcript(tmp_path))
    assert result.status == "ok"
    assert result.done_declared is True
    assert mcp.calls == [("execute_blender_code", {"code": "x"})]
    assert result.tool_calls == 1          # malformed call doesn't consume budget
    assert any("malformed tool arguments" in e for e in result.errors)
    # The model saw the error as a tool response tied to the failing call.
    error_msgs = [m for m in seen_messages["last"]
                  if m.get("role") == "tool" and m.get("tool_call_id") == "m1"]
    assert error_msgs and "valid JSON" in error_msgs[0]["content"]
    # The assistant echo kept the raw (unparseable) argument string.
    assistant = [m for m in seen_messages["last"] if m.get("role") == "assistant"
                 and m.get("tool_calls")][0]
    assert assistant["tool_calls"][0]["function"]["arguments"] == '{"code": "trunca'


async def test_malformed_tool_calls_exhaust_retries_to_model_error(tmp_path):
    provider = FakeProvider([
        ModelTurn(text=None, tool_calls=[_malformed_call("m1")]),
        ModelTurn(text=None, tool_calls=[_malformed_call("m2")]),
        ModelTurn(text=None, tool_calls=[_malformed_call("m3")]),
    ])
    runner = RawRunner(provider, vision=False)
    tw = _transcript(tmp_path)
    result = await runner.run("x", FakeMCP(),
                              Budget(tool_calls=10, wall_clock_s=60), tw)
    tw.close()
    assert result.status == "model_error"
    assert len([e for e in result.errors if "malformed" in e]) == 3
    events = [json.loads(l) for l in (tmp_path / "t.jsonl").read_text().splitlines()]
    status_event = [e for e in events if e["type"] == "status"][0]
    assert status_event["status"] == "model_error"
    assert sum(1 for e in events if e["type"] == "tool_call_malformed") == 3


# --- A provider death must not take the scene with it: the runner returns
# model_error like a tool failure does, so the caller can still save/capture. ---

class DyingProvider:
    """Serves `script` turns, then fails the way a rate-limited provider does."""

    def __init__(self, script: list[ModelTurn]):
        self._script = list(script)
        self._i = 0
        self.calls = 0

    async def chat(self, messages, tools):
        self.calls += 1
        if self._i < len(self._script):
            turn = self._script[self._i]
            self._i += 1
            return turn
        raise ProviderError("OpenRouter failed after 5 attempts: HTTP 429")


async def test_provider_error_returns_model_error_without_propagating(tmp_path):
    provider = DyingProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})]),
    ])
    mcp = FakeMCP()
    runner = RawRunner(provider, vision=False)
    tw = _transcript(tmp_path)

    result = await runner.run("x", mcp, Budget(tool_calls=10, wall_clock_s=60), tw)
    tw.close()

    assert result.status == "model_error"
    assert result.done_declared is False
    # The work done before the model dropped is still accounted for, not reset.
    assert result.tool_calls == 1
    assert result.turns == 1
    assert mcp.calls == [("execute_blender_code", {"code": "x"})]
    assert any("provider call failed" in e and "429" in e for e in result.errors)
    events = [json.loads(l) for l in (tmp_path / "t.jsonl").read_text().splitlines()]
    status_event = [e for e in events if e["type"] == "status"][0]
    assert status_event["status"] == "model_error"
    assert status_event["done_declared"] is False
    # recorded_chat still logs the failed call itself.
    failed = [e for e in events if e["type"] == "llm_call" and e["error"]]
    assert failed and "429" in failed[0]["error"]["message"]


async def test_provider_error_on_first_turn_is_still_model_error(tmp_path):
    """Nothing was built — still a clean return, not an exception."""
    runner = RawRunner(DyingProvider([]), vision=False)
    tw = _transcript(tmp_path)
    result = await runner.run("x", FakeMCP(),
                              Budget(tool_calls=10, wall_clock_s=60), tw)
    tw.close()
    assert result.status == "model_error"
    assert result.turns == 0
    assert result.tool_calls == 0


def test_system_prompt_asks_for_camera_and_presentation_image():
    lowered = SYSTEM_PROMPT.lower()
    assert "camera" in lowered
    assert "light" in lowered
    # still ends on the DONE sign-off contract
    assert "cycles" in lowered
    assert "1536x1536" in lowered
    assert "gpu" in lowered
    assert "glb" not in lowered
    assert "DONE" in SYSTEM_PROMPT


def test_harness_prompt_version_is_v3():
    from blenderbench.runners.raw import HARNESS_PROMPT_VERSION

    assert HARNESS_PROMPT_VERSION == "raw-v4"


def test_system_prompt_v3_discloses_sequential_tools_and_orbit():
    lowered = SYSTEM_PROMPT.lower()
    assert "one at a time" in lowered
    assert "no parallelism" in lowered
    assert "three-dimensional scene" in lowered
    assert "side by side" in lowered
    assert "360° camera orbit" in SYSTEM_PROMPT
    assert "glb" not in lowered
    assert "gltf" not in lowered
    assert "particles" not in lowered
    assert "hair" not in lowered
    assert "1536x1536" in lowered
    assert "cpu fallback" in lowered
    assert SYSTEM_PROMPT.rstrip().endswith("DONE and no tool calls.")


def test_system_prompt_v3_matches_canonical_text():
    expected = (
        "You are operating Blender through the provided tools. Tool calls execute "
        "one at a time, in the order you issue them, against a single live Blender "
        "instance — each call sees the state left by the previous one, and issuing "
        "several calls in one message gains no parallelism. The scene starts empty. "
        "Build what the user's prompt asks for in the current scene. Work step by "
        "step and verify your own work.\n\n"
        "You are building a real three-dimensional scene, and evaluators judge the "
        "whole scene and your final render side by side — a benchmark-generated "
        "360° camera orbit rendered in Cycles from your saved scene appears next "
        "to your presentation render, so forms that only "
        "read correctly from one angle will show. Build genuine 3D first, then "
        "present it well: before you finish, set up a camera and lighting to frame "
        "a single, well-composed presentation image of your result — a good scene "
        "that happens to have a well-placed camera and lights. The final benchmark "
        "capture overrides the scene render settings and renders in Cycles at "
        "1536x1536, 64 samples, with denoising and GPU acceleration (CPU fallback). "
        "Preview and validate materials, lighting, color management, and "
        "composition in Cycles; do not rely on EEVEE-only effects. Use whatever "
        "Blender features best serve the result."
        " When you are finished, reply with the "
        "single word DONE and no tool calls."
    )
    assert SYSTEM_PROMPT == expected


async def test_run_cost_is_unknown_once_a_turn_with_tokens_is_unpriced(tmp_path):
    # A run total must never be a silently low sum of the priced turns only.
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})],
                  tokens_in=10, tokens_out=5, cost_usd=0.01),
        ModelTurn(text=None,
                  tool_calls=[ToolCall("2", "execute_blender_code", {"code": "y"})],
                  tokens_in=12, tokens_out=5, cost_usd=None),
        ModelTurn(text="DONE", tool_calls=[], tokens_in=14, tokens_out=1, cost_usd=0.01),
    ])
    result = await RawRunner(provider, vision=False).run(
        "make a cube", FakeMCP(), Budget(tool_calls=10, wall_clock_s=60),
        _transcript(tmp_path))
    assert result.cost_usd is None
    assert result.tokens_in == 36


async def test_refusal_ends_the_run_as_refused(tmp_path):
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})],
                  tokens_in=10, tokens_out=5, cost_usd=0.01),
        # Even a sign-off word in a declined turn never counts as DONE.
        ModelTurn(text="I won't continue. DONE", tool_calls=[], tokens_in=12,
                  tokens_out=3, cost_usd=0.01, finish_reason="refusal"),
    ])
    transcript_path = tmp_path / "t.jsonl"
    result = await RawRunner(provider, vision=False).run(
        "make a cube", FakeMCP(), Budget(tool_calls=10, wall_clock_s=60),
        TranscriptWriter(transcript_path))
    assert result.status == "refused"
    assert result.done_declared is False
    assert result.turns == 2
    events = [json.loads(line) for line in transcript_path.read_text().splitlines()]
    assert events[-1] == {**events[-1], "type": "status", "status": "refused"}


async def test_turn_without_usage_does_not_poison_run_cost(tmp_path):
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})],
                  tokens_in=10, tokens_out=5, cost_usd=0.01),
        ModelTurn(text="DONE", tool_calls=[]),
    ])
    result = await RawRunner(provider, vision=False).run(
        "make a cube", FakeMCP(), Budget(tool_calls=10, wall_clock_s=60),
        _transcript(tmp_path))
    assert result.cost_usd == 0.01



def test_accumulate_cost_flag_makes_total_unknown():
    from blenderbench.providers.base import accumulate_cost
    # Review M1: no tokens and no cost, but flagged billed-without-usage.
    assert accumulate_cost(0.5, False, None, None, None, cost_unknown=True) == (None, True)
    # Without the flag the same call is still skipped as non-billable.
    assert accumulate_cost(0.5, False, None, None, None) == (0.5, False)
    # Once unknown, always unknown.
    assert accumulate_cost(None, True, 0.1, 10, 5) == (None, True)


class BilledDyingProvider(DyingProvider):
    """Fails after its script the way a direct provider does when every
    attempt returned a complete but rejected (billed) response."""

    def __init__(self, script, billed, unknown=False):
        super().__init__(script)
        self._billed, self._unknown = billed, unknown

    async def chat(self, messages, tools):
        try:
            return await super().chat(messages, tools)
        except ProviderError as exc:
            exc.billed_cost_usd, exc.billed_cost_unknown = self._billed, self._unknown
            raise


async def test_billed_cost_of_a_failed_call_reaches_the_run_total(tmp_path):
    first = ModelTurn(text=None, cost_usd=0.5, tokens_in=1, tokens_out=1,
                      tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})])
    runner = RawRunner(BilledDyingProvider([first], billed=0.25), vision=False)
    tw = _transcript(tmp_path)
    result = await runner.run("x", FakeMCP(), Budget(tool_calls=10, wall_clock_s=60), tw)
    tw.close()
    assert result.status == "model_error"
    assert result.cost_usd == 0.75


async def test_unpriceable_billed_failure_makes_the_run_total_unknown(tmp_path):
    first = ModelTurn(text=None, cost_usd=0.5, tokens_in=1, tokens_out=1,
                      tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})])
    runner = RawRunner(BilledDyingProvider([first], billed=None, unknown=True),
                       vision=False)
    tw = _transcript(tmp_path)
    result = await runner.run("x", FakeMCP(), Budget(tool_calls=10, wall_clock_s=60), tw)
    tw.close()
    assert result.cost_usd is None
