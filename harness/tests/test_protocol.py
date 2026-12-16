import asyncio
import dataclasses
import json
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from blenderbench.capture import CaptureSettings
from blenderbench.blender.control import OPERATOR_CANCEL, RunControl
from blenderbench.config import Config
from blenderbench.contestants import Contestant
from blenderbench.mcp_client import ToolResult
from blenderbench.orbit_video import OrbitVideoResult
from blenderbench.protocol import run_once
from blenderbench.providers.base import ModelTurn, ToolCall
from blenderbench.providers.fake import FakeProvider
from blenderbench.providers.openrouter import ProviderError
from blenderbench.tasks import Task


class FakeBlender:
    ready = True
    instances: list["FakeBlender"] = []

    def __init__(self, exe, port=9876):
        self.killed = False
        FakeBlender.instances.append(self)

    def launch(self, blend_file=None): ...
    def wait_ready(self, timeout_s): return FakeBlender.ready
    def kill(self):
        self.killed = True
        return True


class FakeMCP:
    def __init__(self):
        self.calls = []

    async def list_tools_openai(self):
        return [{"type": "function",
                 "function": {"name": "execute_blender_code",
                              "parameters": {"type": "object"}}}]

    async def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        return ToolResult(text="ok", image_b64=None, is_error=False)


class SaveFailingMCP:
    """Behaves like FakeMCP but the save_as_mainfile call raises."""

    def __init__(self):
        self.calls = []

    async def list_tools_openai(self):
        return [{"type": "function",
                 "function": {"name": "execute_blender_code",
                              "parameters": {"type": "object"}}}]

    async def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        if "save_as_mainfile" in arguments.get("code", ""):
            raise RuntimeError("disk full")
        return ToolResult(text="ok", image_b64=None, is_error=False)


class ExplodingBlender:
    """blender_cls whose constructor raises before launch/kill can happen."""

    def __init__(self, exe, port=9876):
        raise RuntimeError("boom-init")


@asynccontextmanager
async def fake_session_factory(config):
    yield FakeMCP()


def _fixtures(tmp_path: Path):
    system = tmp_path / "_system" / "system.md"
    system.parent.mkdir(exist_ok=True)
    system.write_text(
        "id: blender-bench\ntitle: Bench\nversion: v1\n---\n"
        "You are participating in Blender-Bench.\n",
        encoding="utf-8",
    )
    category = tmp_path / "_system" / "categories" / "modeling.md"
    category.parent.mkdir()
    category.write_text(
        "id: modeling\ntitle: Modeling\nversion: v2\n---\n"
        "Modeling category addendum.\n",
        encoding="utf-8",
    )
    task = Task(id="t", title="T", category="modeling", difficulty=1,
                capture="stills", prompt="cube",
                budget_tool_calls=5, budget_wall_clock_min=1,
                deliverable="glb")  # a GLB task: these tests cover the GLB export + bake + optimize post-steps
    contestant = Contestant(slug="m/raw", model="prov/m")
    config = Config(blender_exe=Path("x"), runs_root=tmp_path,
                    tasks_root=tmp_path, mcp_command=["x"],
                    tool_call_timeout_s=5, launch_timeout_s=1,
                    capture=CaptureSettings())
    return task, contestant, config


async def test_ok_run_writes_artifacts(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})],
                  tokens_in=5, tokens_out=5, cost_usd=0.01),
        ModelTurn(text="DONE", tool_calls=[]),
    ])

    mcp_instances: list[FakeMCP] = []

    @asynccontextmanager
    async def capturing_session_factory(config):
        mcp = FakeMCP()
        mcp_instances.append(mcp)
        yield mcp

    run_dir = await run_once(task, contestant, config, provider,
                             blender_cls=FakeBlender,
                             session_factory=capturing_session_factory)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "ok"
    assert metrics["done_declared"] is True
    assert metrics["task"] == "t"
    assert metrics["harness"] == "raw"
    assert "cached_tokens" in metrics
    assert "caching_enabled" in metrics
    # FakeProvider declares no route; real providers do (see test_routing).
    assert "provider_route" in metrics and metrics["provider_route"] is None
    assert metrics["system_prompt_id"] == "blender-bench"
    assert metrics["system_prompt_version"] == "v1"
    assert metrics["category_system_prompt_id"] == "modeling"
    assert metrics["category_system_prompt_version"] == "v2"
    assert metrics["harness_prompt_version"] == "raw-v4"
    assert metrics["prompt_blocks"] == []
    assert "material_preview" not in metrics["capture"]  # the bake is legacy: no run bakes any more
    # blend save is requested via an extra execute_blender_code call
    assert (run_dir / "transcript.jsonl").exists()
    assert FakeBlender.instances[0].killed is True
    assert any("save_as_mainfile" in args.get("code", "")
               for _, args in mcp_instances[0].calls)


async def test_provider_route_is_recorded_in_metrics(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    provider = FakeProvider([ModelTurn(text="DONE", tool_calls=[])])
    provider.route = "anthropic"

    @asynccontextmanager
    async def session_factory(config):
        yield FakeMCP()

    run_dir = await run_once(task, contestant, config, provider,
                             blender_cls=FakeBlender, session_factory=session_factory,)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["provider_route"] == "anthropic"
    assert metrics["slug"] == contestant.slug   # identity is route-independent


async def test_env_error_when_blender_not_ready(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = False
    task, contestant, config = _fixtures(tmp_path)
    run_dir = await run_once(task, contestant, config, FakeProvider([]),
                             blender_cls=FakeBlender,
                             session_factory=fake_session_factory)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "env_error"
    assert metrics["tokens_in"] is None      # null, never 0
    assert FakeBlender.instances[0].killed is True


async def test_provider_error_maps_to_model_error(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True

    class ExplodingProvider:
        async def chat(self, messages, tools):
            raise ProviderError("boom")

    task, contestant, config = _fixtures(tmp_path)
    run_dir = await run_once(task, contestant, config, ExplodingProvider(),
                             blender_cls=FakeBlender,
                             session_factory=fake_session_factory)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "model_error"
    assert "boom" in metrics["errors"][0]
    assert FakeBlender.instances[0].killed is True


async def test_provider_death_mid_run_salvages_the_scene(tmp_path):
    """The kimi-k3 case: the model drops after building, Blender is still up.

    The scene it built is the expensive part of the run, so it must be saved
    and captured rather than dying with the session — while still being
    flagged model_error so it stays out of the vote pool.
    """
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)

    class DiesAfterBuilding:
        async def chat(self, messages, tools):
            if any(m.get("role") == "tool" for m in messages):
                raise ProviderError("HTTP 429: rate-limited upstream")
            return ModelTurn(
                text=None,
                tool_calls=[ToolCall("1", "execute_blender_code",
                                     {"code": "build()"})],
                tokens_in=5, tokens_out=5, cost_usd=0.01)

    mcp_instances: list[FakeMCP] = []

    @asynccontextmanager
    async def capturing_session_factory(config):
        mcp = FakeMCP()
        mcp_instances.append(mcp)
        yield mcp

    run_dir = await run_once(task, contestant, config, DiesAfterBuilding(),
                             blender_cls=FakeBlender,
                             session_factory=capturing_session_factory)

    metrics = json.loads((run_dir / "metrics.json").read_text())
    # Still an honest failure — salvage never launders the status.
    assert metrics["status"] == "model_error"
    assert metrics["done_declared"] is False
    assert any("429" in e for e in metrics["errors"])
    # ...but the scene it built was saved and captured rather than lost.
    assert any("save_as_mainfile" in args.get("code", "")
               for _, args in mcp_instances[0].calls)
    # The turns it did complete are still credited.
    assert metrics["tool_calls"] == 1
    assert metrics["tokens_in"] == 5
    assert FakeBlender.instances[0].killed is True


async def test_refusal_mid_run_is_refused_and_salvaged(tmp_path):
    """A model that declines after building ends "refused": never "ok" (so it
    is never voted on), but the scene is saved and captured for inspection."""
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "build()"})],
                  tokens_in=5, tokens_out=5, cost_usd=0.01),
        ModelTurn(text="I can't help with that.", tool_calls=[],
                  tokens_in=6, tokens_out=2, cost_usd=0.01, finish_reason="refusal"),
    ])
    mcp_instances: list[FakeMCP] = []

    @asynccontextmanager
    async def capturing_session_factory(config):
        mcp = FakeMCP()
        mcp_instances.append(mcp)
        yield mcp

    run_dir = await run_once(task, contestant, config, provider,
                             blender_cls=FakeBlender,
                             session_factory=capturing_session_factory)

    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "refused"
    assert metrics["done_declared"] is False
    assert any("refusal" in e for e in metrics["errors"])
    assert any("save_as_mainfile" in args.get("code", "")
               for _, args in mcp_instances[0].calls)
    assert metrics["tool_calls"] == 1
    assert metrics["cost_usd"] == pytest.approx(0.02)


async def test_constructor_failure_still_writes_metrics(tmp_path):
    task, contestant, config = _fixtures(tmp_path)
    run_dir = await run_once(task, contestant, config, FakeProvider([]),
                             blender_cls=ExplodingBlender,
                             session_factory=fake_session_factory)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "crash"
    assert any("boom-init" in e for e in metrics["errors"])


async def test_hang_kills_blender_before_mcp_session_exit(tmp_path):
    events = []

    class OrderedBlender(FakeBlender):
        def kill(self):
            events.append("blender-killed")
            return super().kill()

    class HangingMCP(FakeMCP):
        async def call_tool(self, name, arguments):
            await asyncio.Event().wait()

    @asynccontextmanager
    async def ordered_session_factory(config):
        try:
            yield HangingMCP()
        finally:
            events.append("session-exit")

    task, contestant, config = _fixtures(tmp_path)
    object.__setattr__(config, "tool_call_timeout_s", 0.01)
    provider = FakeProvider([
        ModelTurn(text=None, tool_calls=[
            ToolCall("1", "execute_blender_code", {"code": "while True: pass"})
        ]),
    ])

    run_dir = await run_once(
        task, contestant, config, provider, blender_cls=OrderedBlender,
        session_factory=ordered_session_factory,
    )
    metrics = json.loads((run_dir / "metrics.json").read_text())

    assert metrics["status"] == "hang"
    assert events.index("blender-killed") < events.index("session-exit")


async def test_operator_cancel_is_preserved_in_metrics(tmp_path):
    started = asyncio.Event()

    class HangingMCP(FakeMCP):
        async def call_tool(self, name, arguments):
            started.set()
            await asyncio.Event().wait()

    @asynccontextmanager
    async def hanging_session_factory(config):
        yield HangingMCP()

    task, contestant, config = _fixtures(tmp_path)
    provider = FakeProvider([
        ModelTurn(text=None, tool_calls=[
            ToolCall("1", "execute_blender_code", {"code": "slow()"})
        ]),
    ])
    control = RunControl()
    run_task = asyncio.create_task(run_once(
        task, contestant, config, provider, blender_cls=FakeBlender,
        session_factory=hanging_session_factory, control=control,
    ))

    await started.wait()
    await control.stop(OPERATOR_CANCEL)
    run_dir = await run_task
    metrics = json.loads((run_dir / "metrics.json").read_text())

    assert metrics["status"] == "cancelled"
    assert any("cancelled by operator" in error for error in metrics["errors"])


async def test_cleanup_verification_failure_is_recorded(tmp_path):
    class CleanupFailingBlender(FakeBlender):
        def kill(self):
            self.killed = True
            return False

    task, contestant, config = _fixtures(tmp_path)
    provider = FakeProvider([ModelTurn(text="DONE", tool_calls=[])])

    run_dir = await run_once(
        task, contestant, config, provider, blender_cls=CleanupFailingBlender,
        session_factory=fake_session_factory,
    )
    metrics = json.loads((run_dir / "metrics.json").read_text())

    assert any("Blender cleanup failed" in error for error in metrics["errors"])


async def test_final_save_timeout_is_a_hang(tmp_path):
    class SaveHangingMCP(FakeMCP):
        async def call_tool(self, name, arguments):
            await asyncio.Event().wait()

    @asynccontextmanager
    async def save_hanging_session(config):
        yield SaveHangingMCP()

    task, contestant, config = _fixtures(tmp_path)
    object.__setattr__(config, "tool_call_timeout_s", 0.01)
    provider = FakeProvider([ModelTurn(text="DONE", tool_calls=[])])

    run_dir = await run_once(
        task, contestant, config, provider, blender_cls=FakeBlender,
        session_factory=save_hanging_session,
    )
    metrics = json.loads((run_dir / "metrics.json").read_text())

    assert metrics["status"] == "hang"
    assert "blend save timed out" in metrics["errors"]


async def test_capture_timeout_is_a_hang(tmp_path):
    class CaptureHangingMCP(FakeMCP):
        def __init__(self):
            super().__init__()
            self.call_count = 0

        async def call_tool(self, name, arguments):
            self.call_count += 1
            if self.call_count == 1:
                return ToolResult(text="saved", image_b64=None, is_error=False)
            await asyncio.Event().wait()

    @asynccontextmanager
    async def capture_hanging_session(config):
        yield CaptureHangingMCP()

    task, contestant, config = _fixtures(tmp_path)
    object.__setattr__(task, "budget_wall_clock_min", 0.0002)
    object.__setattr__(config, "tool_call_timeout_s", 0.01)
    provider = FakeProvider([ModelTurn(text="DONE", tool_calls=[])])

    run_dir = await run_once(
        task, contestant, config, provider, blender_cls=FakeBlender,
        session_factory=capture_hanging_session,
    )
    metrics = json.loads((run_dir / "metrics.json").read_text())

    assert metrics["status"] == "hang"
    assert "capture timed out" in metrics["errors"]


async def test_mcp_session_exit_is_bounded(tmp_path, monkeypatch):
    import blenderbench.protocol as protocol

    @asynccontextmanager
    async def slow_exit_session(config):
        try:
            yield FakeMCP()
        finally:
            await asyncio.sleep(10)

    monkeypatch.setattr(protocol, "MCP_EXIT_TIMEOUT_S", 0.01)
    task, contestant, config = _fixtures(tmp_path)
    provider = FakeProvider([ModelTurn(text="DONE", tool_calls=[])])

    run_dir = await run_once(
        task, contestant, config, provider, blender_cls=FakeBlender,
        session_factory=slow_exit_session,
    )
    metrics = json.loads((run_dir / "metrics.json").read_text())

    assert any(
        "MCP session teardown exceeded" in error
        for error in metrics["errors"]
    )


def _two_turn_provider():
    return FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})],
                  tokens_in=5, tokens_out=5, cost_usd=0.01),
        ModelTurn(text="DONE", tool_calls=[]),
    ])


async def test_session_close_runs_in_the_task_that_opened_it(tmp_path):
    """The MCP session's anyio cancel scopes belong to the task that entered
    them; closing from a sibling task makes anyio cancel the owner at every
    await until the (never-reachable) scope exit — observed live as Blender
    left running and a finished run reported as a transport failure."""
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)

    class TaskRecordingContext:
        enter_task = None
        exit_task = None

        async def __aenter__(self):
            TaskRecordingContext.enter_task = asyncio.current_task()
            return FakeMCP()

        async def __aexit__(self, *exc):
            TaskRecordingContext.exit_task = asyncio.current_task()
            return False

    await run_once(task, contestant, config, _two_turn_provider(),
                   blender_cls=FakeBlender,
                   session_factory=lambda config: TaskRecordingContext())

    assert TaskRecordingContext.enter_task is not None
    assert TaskRecordingContext.exit_task is TaskRecordingContext.enter_task


async def test_cancel_scope_leak_at_session_close_keeps_run_ok(tmp_path):
    """A stray anyio cancel-scope delivery during session close must not
    destroy a finished run — metrics still get written with status ok."""
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)

    class LeakySessionContext:
        async def __aenter__(self):
            return FakeMCP()

        async def __aexit__(self, *exc):
            current = asyncio.current_task()
            assert current is not None
            current.cancel(
                "Cancelled via cancel scope deadbeef by <Task pending "
                "coro=<_AsyncGeneratorContextManager.__aexit__()>>"
            )
            await asyncio.sleep(0)
            return False

    run_dir = await run_once(task, contestant, config, _two_turn_provider(),
                             blender_cls=FakeBlender,
                             session_factory=lambda config: LeakySessionContext())
    metrics = json.loads((run_dir / "metrics.json").read_text())

    assert metrics["status"] == "ok"
    assert FakeBlender.instances[-1].killed is True
    current = asyncio.current_task()
    assert current is not None and current.cancelling() == 0


async def test_genuine_cancellation_at_session_close_still_propagates(tmp_path):
    """Cancellation without the anyio scope signature (e.g. shutdown) must not
    be swallowed by the teardown guard."""
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)

    class CancelledCloseContext:
        async def __aenter__(self):
            return FakeMCP()

        async def __aexit__(self, *exc):
            raise asyncio.CancelledError()

    with pytest.raises(asyncio.CancelledError):
        await run_once(task, contestant, config, _two_turn_provider(),
                       blender_cls=FakeBlender,
                       session_factory=lambda config: CancelledCloseContext())


async def test_blend_save_failure_keeps_ok_status(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})],
                  tokens_in=5, tokens_out=5, cost_usd=0.01),
        ModelTurn(text="DONE", tool_calls=[]),
    ])

    @asynccontextmanager
    async def save_fail_session_factory(config):
        yield SaveFailingMCP()

    run_dir = await run_once(task, contestant, config, provider,
                             blender_cls=FakeBlender,
                             session_factory=save_fail_session_factory)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "ok"
    assert any("blend save failed" in e for e in metrics["errors"])


class _FakeBlender:
    def __init__(self, *a, **k):
        pass

    def launch(self, blend_file=None):
        pass

    def wait_ready(self, timeout):
        return True

    def kill(self):
        pass


class _FakeSession:
    """execute_blender_code succeeds but writes NO files — simulates a save
    that the MCP layer reports ok while nothing lands on disk."""

    async def list_tools_openai(self):
        return [{"type": "function",
                 "function": {"name": "execute_blender_code",
                              "description": "", "parameters": {"type": "object"}}}]

    async def call_tool(self, name, arguments):
        return ToolResult(text="{}", image_b64=None, is_error=False)


def _config(tmp_path):
    system = tmp_path / "tasks" / "_system" / "system.md"
    system.parent.mkdir(parents=True, exist_ok=True)
    system.write_text(
        "id: blender-bench\ntitle: Bench\nversion: v1\n---\n"
        "You are participating in Blender-Bench.\n",
        encoding="utf-8",
    )
    return Config(
        blender_exe=tmp_path / "blender.exe",
        runs_root=tmp_path / "runs",
        tasks_root=tmp_path / "tasks",
        mcp_command=["uvx", "blender-mcp"],
        tool_call_timeout_s=60,
        launch_timeout_s=30,
        capture=CaptureSettings(),
    )


def _task():
    return Task(id="t", title="T", category="smoke", difficulty=1,
                capture="none", prompt="make a cube",
                budget_tool_calls=5, budget_wall_clock_min=5,
                deliverable="glb")  # exercises the GLB capture path; scene tasks: tests/test_task_outputs.py


async def test_missing_scene_blend_appends_error(tmp_path):
    config = _config(tmp_path)
    (config.runs_root).mkdir(parents=True, exist_ok=True)
    contestant = Contestant(slug="fake/raw", model="fake/model")
    provider = FakeProvider([ModelTurn(text="DONE", tool_calls=[])])

    @asynccontextmanager
    async def factory(cfg):
        yield _FakeSession()

    run_dir = await run_once(_task(), contestant, config, provider,
                             blender_cls=_FakeBlender, session_factory=factory)
    metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    assert any("scene.blend" in e for e in metrics["errors"])


class _FakeSessionWithCapture:
    """Writes scene.blend on the save call and the capture artifacts on the
    capture call, so metrics['capture'] is fully populated."""

    def __init__(self, run_root):
        self._run_root = run_root

    async def list_tools_openai(self):
        return [{"type": "function",
                 "function": {"name": "execute_blender_code",
                              "description": "", "parameters": {"type": "object"}}}]

    async def call_tool(self, name, arguments):
        code = arguments["code"]
        # locate the single run dir under run_root
        run_dirs = [d for d in self._run_root.iterdir() if d.is_dir()]
        run_dir = run_dirs[0]
        if "save_as_mainfile" in code:
            (run_dir / "scene.blend").write_bytes(b"BLENDER-data")
        elif "CAPTURE_PARAMS" in code:
            renders = run_dir / "renders"
            renders.mkdir(parents=True, exist_ok=True)
            (renders / "hero.png").write_bytes(b"PNG")
            for i in range(4):
                (renders / f"turn_{i:02d}.png").write_bytes(b"PNG")
            (run_dir / "scene.glb").write_bytes(b"glTF")
            import json as _j
            (renders / "capture_result.json").write_text(_j.dumps(
                {"camera": "model", "hero": True, "turntable": 4,
                 "glb": True, "error": None}))
        from blenderbench.mcp_client import ToolResult
        return ToolResult(text="ok", image_b64=None, is_error=False)


class _FakeSessionWithProvenance(_FakeSessionWithCapture):
    """Like _FakeSessionWithCapture but the capture sidecar also carries a
    blender_version (fakes the bpy channel) and the session reports a
    server_version (fakes the MCP initialize handshake)."""

    server_version = "1.2.0"

    async def call_tool(self, name, arguments):
        code = arguments["code"]
        run_dirs = [d for d in self._run_root.iterdir() if d.is_dir()]
        run_dir = run_dirs[0]
        if "save_as_mainfile" in code:
            (run_dir / "scene.blend").write_bytes(b"BLENDER-data")
        elif "CAPTURE_PARAMS" in code:
            renders = run_dir / "renders"
            renders.mkdir(parents=True, exist_ok=True)
            (renders / "hero.png").write_bytes(b"PNG")
            for i in range(4):
                (renders / f"turn_{i:02d}.png").write_bytes(b"PNG")
            (run_dir / "scene.glb").write_bytes(b"glTF")
            (renders / "capture_result.json").write_text(json.dumps(
                {"camera": "model", "hero": True, "turntable": 4,
                 "glb": True, "error": None, "blender_version": "5.1.0"}))
        from blenderbench.mcp_client import ToolResult
        return ToolResult(text="ok", image_b64=None, is_error=False)


async def test_provenance_fields_recorded(tmp_path):
    config = _config(tmp_path)
    config.runs_root.mkdir(parents=True, exist_ok=True)
    contestant = Contestant(slug="fake/raw", model="fake/model")
    provider = FakeProvider([ModelTurn(text="DONE", tool_calls=[])])

    @asynccontextmanager
    async def factory(cfg):
        yield _FakeSessionWithProvenance(config.runs_root)

    run_dir = await run_once(_task(), contestant, config, provider,
                             blender_cls=_FakeBlender, session_factory=factory)
    metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["blender_version"] == "5.1.0"
    assert metrics["mcp_server_version"] == "1.2.0"
    # Addon version parsed from the vendored addon file — dotted digits.
    assert isinstance(metrics["mcp_addon_version"], str)
    assert all(p.isdigit() for p in metrics["mcp_addon_version"].split("."))
    # ISO-8601 timestamps, finished no earlier than started.
    from datetime import datetime
    started = datetime.fromisoformat(metrics["started_at"])
    finished = datetime.fromisoformat(metrics["finished_at"])
    assert finished >= started


async def test_capture_metrics_populated_on_success(tmp_path):
    config = _config(tmp_path)
    config.runs_root.mkdir(parents=True, exist_ok=True)
    contestant = Contestant(slug="fake/raw", model="fake/model")
    provider = FakeProvider([ModelTurn(text="DONE", tool_calls=[])])

    @asynccontextmanager
    async def factory(cfg):
        yield _FakeSessionWithCapture(config.runs_root)

    run_dir = await run_once(_task(), contestant, config, provider,
                             blender_cls=_FakeBlender, session_factory=factory)
    metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["capture"]["ok"] is True
    assert metrics["capture"]["camera"] == "model"
    assert metrics["capture"]["glb"] == "scene.glb"
    assert not any("scene.blend" in e for e in metrics["errors"])  # save succeeded


async def test_full_mode_records_mode_and_rep(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    provider = FakeProvider([ModelTurn(text="DONE", tool_calls=[])])

    run_dir = await run_once(
        task,
        contestant,
        config,
        provider,
        rep=3,
        mode="full",
        blender_cls=FakeBlender,
        session_factory=fake_session_factory,
    )
    metrics = json.loads((run_dir / "metrics.json").read_text())
    from blenderbench.runners.raw import HARNESS_PROMPT_VERSION as raw_version

    assert metrics["mode"] == "full"
    assert metrics["rep"] == 3
    assert metrics["harness"] == "raw"
    assert metrics["harness_prompt_version"] == raw_version


async def test_3d_mode_uses_3d_prompt_and_neutral_capture(tmp_path, monkeypatch):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    captured = {}

    async def fake_capture_run(mcp, run_dir, settings, task, neutral_capture=False):
        captured["neutral"] = neutral_capture
        from blenderbench.capture import CaptureResult

        return CaptureResult(
            ok=True,
            engine=settings.engine,
            resolution=settings.resolution,
            samples=settings.samples,
            hero="renders/hero.png",
            glb="scene.glb",
            blender_version="5.1.0",
            neutral_capture=neutral_capture,
        )

    import blenderbench.protocol as protocol

    monkeypatch.setattr(protocol.capture_mod, "run", fake_capture_run)
    provider = FakeProvider([
        ModelTurn(
            text=None,
            tool_calls=[ToolCall("1", "execute_blender_code", {"code": "x"})],
        ),
        ModelTurn(text="DONE", tool_calls=[]),
    ])

    run_dir = await run_once(
        task,
        contestant,
        config,
        provider,
        mode="3d",
        blender_cls=FakeBlender,
        session_factory=fake_session_factory,
    )
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert captured["neutral"] is True
    assert metrics["mode"] == "3d"
    assert metrics["harness"] == "raw"
    assert metrics["harness_prompt_version"] == "raw-3d-v2"
    assert "judged purely as three-dimensional work" in (
        run_dir / "transcript.jsonl"
    ).read_text()


async def test_run_once_rejects_unknown_mode(tmp_path):
    task, contestant, config = _fixtures(tmp_path)
    import pytest

    with pytest.raises(ValueError, match="unknown run mode"):
        await run_once(
            task,
            contestant,
            config,
            FakeProvider([]),
            mode="turbo",
            blender_cls=FakeBlender,
            session_factory=fake_session_factory,
        )


# --- Orbit-video post-processing (Task 3) ------------------------------------
#
# Orbit generation is presentation-only: like material preview it runs after the
# evaluation duration is frozen, only on ok runs, and its outcome lands under
# metrics["capture"]["orbit"] without ever touching the run's status or errors[].

def _orbit_ok(run_path):
    return OrbitVideoResult(
        status="ok", run_id=run_path.name, video="renders/orbit.webm",
        report=run_path / "orbit-video.json", frames_rendered=60,
        frames_expected=60, fps=15, resolution=768, samples=16,
        camera="model-seeded")


async def test_orbit_metrics_attached_on_ok_run(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    called = {}

    def orbit_gen(run_path, blender_exe, settings, *,
                  neutral_lighting=False, final_frame=None):
        called["run_path"] = run_path
        return _orbit_ok(run_path)

    run_dir = await run_once(
        task, contestant, config, _two_turn_provider(),
        blender_cls=FakeBlender, session_factory=fake_session_factory, orbit_generator=orbit_gen)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "ok"
    assert metrics["capture"]["orbit"] == {
        "status": "ok",
        "video": "renders/orbit.webm",
        "frames_rendered": 60,
        "frames_expected": 60,
        "fps": 15,
        "resolution": 768,
        "samples": 16,
        "camera": "model-seeded",
        "report": "orbit-video.json",
    }
    assert called["run_path"] == run_dir


async def test_orbit_full_mode_authored_lighting_and_no_final_frame(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    seen = {}

    def orbit_gen(run_path, blender_exe, settings, *,
                  neutral_lighting=False, final_frame=None):
        seen["neutral"] = neutral_lighting
        seen["final_frame"] = final_frame
        return _orbit_ok(run_path)

    await run_once(
        task, contestant, config, _two_turn_provider(), mode="full",
        blender_cls=FakeBlender, session_factory=fake_session_factory, orbit_generator=orbit_gen)
    assert seen["neutral"] is False
    assert seen["final_frame"] is None


async def test_orbit_3d_mode_passes_neutral_lighting(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    seen = {}

    def orbit_gen(run_path, blender_exe, settings, *,
                  neutral_lighting=False, final_frame=None):
        seen["neutral"] = neutral_lighting
        return _orbit_ok(run_path)

    await run_once(
        task, contestant, config, _two_turn_provider(), mode="3d",
        blender_cls=FakeBlender, session_factory=fake_session_factory, orbit_generator=orbit_gen)
    assert seen["neutral"] is True


async def test_orbit_passes_final_frame_for_animation_task(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    task = dataclasses.replace(task, has_animation=True, anim_frames=90)
    seen = {}

    def orbit_gen(run_path, blender_exe, settings, *,
                  neutral_lighting=False, final_frame=None):
        seen["final_frame"] = final_frame
        return _orbit_ok(run_path)

    await run_once(
        task, contestant, config, _two_turn_provider(),
        blender_cls=FakeBlender, session_factory=fake_session_factory, orbit_generator=orbit_gen)
    assert seen["final_frame"] == 90


async def test_orbit_generator_exception_is_nonfatal(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)

    def boom_orbit(run_path, blender_exe, settings, *,
                   neutral_lighting=False, final_frame=None):
        raise RuntimeError("orbit blender crashed")

    run_dir = await run_once(
        task, contestant, config, _two_turn_provider(),
        blender_cls=FakeBlender, session_factory=fake_session_factory, orbit_generator=boom_orbit)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "ok"
    assert metrics["capture"]["orbit"] == {
        "status": "failed",
        "error": "RuntimeError: orbit blender crashed",
    }
    assert not any("orbit blender crashed" in e for e in metrics["errors"])


async def test_orbit_failed_result_does_not_touch_status_or_errors(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)

    def timed_out_orbit(run_path, blender_exe, settings, *,
                        neutral_lighting=False, final_frame=None):
        return OrbitVideoResult(
            status="failed", run_id=run_path.name,
            error="Blender timed out after 600s")

    run_dir = await run_once(
        task, contestant, config, _two_turn_provider(),
        blender_cls=FakeBlender, session_factory=fake_session_factory, orbit_generator=timed_out_orbit)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "ok"
    assert metrics["capture"]["orbit"] == {
        "status": "failed",
        "error": "Blender timed out after 600s",
    }
    assert not any("timed out" in e for e in metrics["errors"])


async def test_orbit_not_needed_shape(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)

    def orbit_gen(run_path, blender_exe, settings, *,
                  neutral_lighting=False, final_frame=None):
        return OrbitVideoResult(
            status="not_needed", run_id=run_path.name,
            report=run_path / "orbit-video.json")

    run_dir = await run_once(
        task, contestant, config, _two_turn_provider(),
        blender_cls=FakeBlender, session_factory=fake_session_factory, orbit_generator=orbit_gen)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["capture"]["orbit"] == {
        "status": "not_needed",
        "report": "orbit-video.json",
    }


async def test_orbit_disabled_setting_short_circuits(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    object.__setattr__(
        config, "capture",
        dataclasses.replace(config.capture, orbit_enabled=False))

    def must_not_orbit(*_a, **_k):
        raise AssertionError("orbit generator must not run when disabled")

    run_dir = await run_once(
        task, contestant, config, _two_turn_provider(),
        blender_cls=FakeBlender, session_factory=fake_session_factory, orbit_generator=must_not_orbit)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["capture"]["orbit"] == {"status": "disabled"}


async def test_orbit_skipped_when_run_not_ok(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = False
    task, contestant, config = _fixtures(tmp_path)

    def must_not_orbit(*_a, **_k):
        raise AssertionError("orbit must not run for a non-ok run")

    run_dir = await run_once(
        task, contestant, config, FakeProvider([]),
        blender_cls=FakeBlender, session_factory=fake_session_factory,
        orbit_generator=must_not_orbit)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "env_error"
    assert "orbit" not in metrics["capture"]


class _SavingBlender:
    """Records the file Blender was launched on and overwrites it, like a model
    calling save_mainfile() on the open scene."""
    launched: list = []

    def __init__(self, *a, **k):
        pass

    def launch(self, blend_file=None):
        type(self).launched.append(blend_file)
        Path(blend_file).write_bytes(b"MODEL-SAVED-OVER-IT")

    def wait_ready(self, timeout):
        return True

    def kill(self):
        pass


async def test_run_opens_a_copy_of_start_blend_not_the_original(tmp_path):
    import hashlib
    config = _config(tmp_path)
    config.runs_root.mkdir(parents=True, exist_ok=True)
    original = config.tasks_root / "_assets" / "t" / "room.blend"
    original.parent.mkdir(parents=True)
    original.write_bytes(b"BLENDER-original")
    before = hashlib.sha256(original.read_bytes()).hexdigest()
    task = Task(id="t", title="T", category="smoke", difficulty=1,
                capture="none", prompt="tidy", modes=("full",),
                start_blend="_assets/t/room.blend",
                budget_tool_calls=5, budget_wall_clock_min=5)
    _SavingBlender.launched = []

    @asynccontextmanager
    async def factory(cfg):
        yield _FakeSession()

    run_dir = await run_once(task, Contestant(slug="fake/raw", model="fake/model"),
                             config, FakeProvider([ModelTurn(text="DONE", tool_calls=[])]),
                             blender_cls=_SavingBlender, session_factory=factory)
    opened = Path(_SavingBlender.launched[0]).resolve()
    assert opened != original.resolve()
    assert opened.is_relative_to(Path(run_dir).resolve())
    assert hashlib.sha256(original.read_bytes()).hexdigest() == before



def test_provider_key_slot_is_recorded_only_as_a_plain_slot_tag():
    """A console tags the provider with the runner key slot that billed the run
    ({id, name}, never the key); CLI runs and mocks record nothing."""
    from unittest.mock import MagicMock

    from blenderbench.artifacts import build_metrics
    from blenderbench.protocol import _provider_key_slot

    tagged = type("P", (), {"key_slot": {"id": "anthropic-200-ab12cd", "name": "Anthropic 200"}})()
    assert _provider_key_slot(tagged) == {"id": "anthropic-200-ab12cd", "name": "Anthropic 200"}
    assert _provider_key_slot(object()) is None
    assert _provider_key_slot(MagicMock()) is None
    assert build_metrics(provider_key=None)["provider_key"] is None
