# User intent: a runner whose MCP server cannot start must fail fast and loudly (setup_failed, not "crash"), and a Blender that dies mid-call must end the call within seconds so crash recovery runs instead of waiting out the 360 s hang watchdog.
import asyncio
import json
import subprocess
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest

from blenderbench.blender import control as control_mod
from blenderbench.blender.control import (
    BLENDER_CRASH,
    BlenderCrashed,
    RunControl,
    call_with_watchdog,
)
from blenderbench.blender.launcher import BlenderInstance, CrashWatch
from blenderbench.mcp_client import BlenderSession, McpStartupError, ToolResult
from blenderbench.protocol import deferred_post_jobs, run_once
from blenderbench.providers.base import ModelTurn, ToolCall
from blenderbench.providers.fake import FakeProvider
from blenderbench.scene_replay import ReplayResult

from tests.test_protocol import FakeBlender, _fixtures, _orbit_ok


@pytest.fixture(autouse=True)
def fast_health_poll(monkeypatch):
    monkeypatch.setattr(control_mod, "HEALTH_POLL_S", 0.02)


# --- MCP server that fails to start -----------------------------------------

def _python(code: str) -> list[str]:
    return [sys.executable, "-c", code]


async def test_server_exiting_at_init_raises_startup_error_and_leaves_task_alive():
    command = _python(
        "import sys; sys.stderr.write('Traceback (most recent call last):\\n"
        "  File x\\nModuleNotFoundError: No module named blmcp\\n'); sys.exit(1)")
    with pytest.raises(McpStartupError) as caught:
        async with BlenderSession(command):
            pytest.fail("session must not open")
    err = caught.value
    assert err.headline == "ModuleNotFoundError: No module named blmcp"
    assert str(err) == ("Blender MCP server failed to start on this runner: "
                        "ModuleNotFoundError: No module named blmcp")
    assert "Traceback" in err.stderr_tail
    # The exit stack was closed in this task: nothing is left to cancel it later.
    current = asyncio.current_task()
    await asyncio.sleep(0.2)
    assert current.cancelling() == 0


async def test_server_headline_is_first_stderr_line_when_not_a_traceback():
    command = _python("import sys; sys.stderr.write('blender-mcp: no addon port\\nmore\\n'); sys.exit(2)")
    with pytest.raises(McpStartupError) as caught:
        await BlenderSession(command).__aenter__()
    assert caught.value.headline == "blender-mcp: no addon port"


async def test_server_command_that_does_not_exist_is_a_startup_error(tmp_path):
    with pytest.raises(McpStartupError) as caught:
        await BlenderSession([str(tmp_path / "no-such-server")]).__aenter__()
    assert "no-such-server" in str(caught.value) or "FileNotFoundError" in caught.value.headline


async def test_server_that_never_answers_times_out(monkeypatch):
    from blenderbench import mcp_client
    monkeypatch.setattr(mcp_client, "MCP_INIT_TIMEOUT_S", 0.5)
    with pytest.raises(McpStartupError) as caught:
        await BlenderSession(_python("import time; time.sleep(30)")).__aenter__()
    assert "TimeoutError" in caught.value.headline


class _CountingProvider:
    def __init__(self):
        self.calls = 0

    async def chat(self, messages, tools):
        self.calls += 1
        return ModelTurn(text="DONE", tool_calls=[])


async def test_run_with_failing_mcp_server_is_setup_failed_without_a_model_call(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)
    command = _python("import sys; sys.stderr.write('ModuleNotFoundError: No module named blmcp\\n'); sys.exit(1)")

    @asynccontextmanager
    async def real_failing_session(cfg):
        async with BlenderSession(command) as session:
            yield session

    provider = _CountingProvider()
    run_dir = await run_once(task, contestant, config, provider,
                             blender_cls=FakeBlender,
                             session_factory=real_failing_session)
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "setup_failed"
    assert provider.calls == 0
    assert metrics["tokens_in"] is None
    assert metrics["errors"][0] == (
        "Blender MCP server failed to start on this runner: "
        "ModuleNotFoundError: No module named blmcp")
    assert "blmcp" in metrics["errors"][1]
    assert metrics["setup_failure"]["stage"] == "mcp_start"
    assert "blmcp" in metrics["setup_failure"]["stderr_tail"]
    assert FakeBlender.instances[0].killed is True


# --- Blender dying / crash report while a call is in flight -----------------

class _Instance:
    def __init__(self):
        self.code = None

    def exit_code(self):
        return self.code


async def _hang():
    await asyncio.Event().wait()


def _controlled(health):
    control = RunControl()
    killed = []
    control.bind_terminator(lambda: killed.append(1) or True)
    control.bind_health(health)
    return control, killed


async def test_dead_blender_process_ends_the_call_as_crash(tmp_path):
    inst = _Instance()
    control, killed = _controlled(CrashWatch(inst, crash_dir=tmp_path))
    asyncio.get_running_loop().call_later(0.1, setattr, inst, "code", -1073741819)
    started = asyncio.get_running_loop().time()
    with pytest.raises(BlenderCrashed) as caught:
        await call_with_watchdog(_hang, timeout_s=30, control=control)
    assert asyncio.get_running_loop().time() - started < 2
    assert "exit code -1073741819" in caught.value.detail
    assert control.reason == BLENDER_CRASH
    assert killed == [1]


async def test_new_crash_report_ends_the_call_while_process_stays_alive(tmp_path):
    inst = _Instance()  # the process lives on behind the Windows crash dialog
    (tmp_path / "old.crash.txt").write_text("Exception: OLD")  # predates the run
    control, killed = _controlled(CrashWatch(inst, crash_dir=tmp_path))

    def write_report():
        (tmp_path / "blender.crash.txt").write_text(
            "# Blender 5.3.0\n\nException: EXCEPTION_ACCESS_VIOLATION\n# backtrace\n")

    asyncio.get_running_loop().call_later(0.1, write_report)
    with pytest.raises(BlenderCrashed) as caught:
        await call_with_watchdog(_hang, timeout_s=30, control=control)
    assert "EXCEPTION_ACCESS_VIOLATION" in caught.value.detail
    assert "blender.crash.txt" in caught.value.detail
    assert killed == [1]


async def test_preexisting_crash_report_does_not_trip_the_watch(tmp_path):
    (tmp_path / "blender.crash.txt").write_text("Exception: LAST WEEK")
    watch = CrashWatch(_Instance(), crash_dir=tmp_path)
    assert watch() is None


async def test_call_failing_because_blender_died_is_classified_as_crash(tmp_path):
    inst = _Instance()
    control, killed = _controlled(CrashWatch(inst, crash_dir=tmp_path))

    async def socket_dies():
        inst.code = 3
        raise ConnectionError("Socket error communicating with Blender")

    with pytest.raises(BlenderCrashed):
        await call_with_watchdog(socket_dies, timeout_s=30, control=control)
    assert killed == [1]


async def test_ordinary_failure_with_healthy_blender_is_not_a_crash(tmp_path):
    control, killed = _controlled(CrashWatch(_Instance(), crash_dir=tmp_path))

    async def tool_error():
        raise ValueError("bad arguments")

    with pytest.raises(ValueError):
        await call_with_watchdog(tool_error, timeout_s=30, control=control)
    assert killed == [] and control.reason is None


async def test_healthy_call_and_hang_deadline_are_unchanged(tmp_path):
    control, _ = _controlled(CrashWatch(_Instance(), crash_dir=tmp_path))

    async def slow_ok():
        await asyncio.sleep(0.1)
        return "done"

    assert await call_with_watchdog(slow_ok, timeout_s=5, control=control) == "done"
    with pytest.raises(asyncio.TimeoutError):
        await call_with_watchdog(_hang, timeout_s=0.1, control=control)
    assert control.reason == "tool_timeout"


def test_blender_instance_exit_code_reports_real_process_exit():
    inst = BlenderInstance(Path("x"))
    assert inst.exit_code() is None
    inst._proc = subprocess.Popen([sys.executable, "-c", "import sys; sys.exit(7)"])
    inst._proc.wait(timeout=20)
    assert inst.exit_code() == 7


# --- run_once: crash mid-call is recovered, not recorded as a hang ----------

class _HangingMCP:
    def __init__(self):
        self.calls = []

    async def list_tools_openai(self):
        return [{"type": "function",
                 "function": {"name": "execute_blender_code",
                              "parameters": {"type": "object"}}}]

    async def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        await asyncio.Event().wait()
        return ToolResult(text="unreachable", image_b64=None, is_error=False)


async def test_blender_crash_mid_call_runs_transcript_recovery(tmp_path):
    FakeBlender.instances.clear()
    FakeBlender.ready = True
    task, contestant, config = _fixtures(tmp_path)  # hang deadline is 5 s
    mcp = _HangingMCP()
    polls = []

    def crash_after_a_few_polls(blender):
        def check():
            polls.append(1)
            return "Blender wrote a crash report (blender.crash.txt): Exception: X" \
                if len(polls) > 3 else None
        return check

    @asynccontextmanager
    async def session(cfg):
        yield mcp

    seen = {}

    def replayer(run_path, exe, start_blend, timeout_s):
        seen["replay"] = True
        (run_path / "scene.blend").write_bytes(b"BLENDER")
        return ReplayResult(True, calls=1, matched=0)

    def capturer(run_path, cfg, t, timeout_s):
        captured = SimpleNamespace(
            to_metrics=lambda: {"ok": True, "hero": "renders/hero.png"},
            blender_version="5.3.0")
        return SimpleNamespace(ok=True, error=None), captured

    provider = FakeProvider([
        ModelTurn(text=None,
                  tool_calls=[ToolCall("1", "execute_blender_code", {"code": "boom"})],
                  tokens_in=5, tokens_out=5, cost_usd=0.01),
    ])
    started = asyncio.get_running_loop().time()
    run_dir = await run_once(task, contestant, config, provider,
                             blender_cls=FakeBlender, session_factory=session,
                             orbit_generator=lambda p, *a, **k: _orbit_ok(p),
                             scene_replayer=replayer, headless_capturer=capturer,
                             crash_watch_factory=crash_after_a_few_polls,
                             defer_post_steps=True)
    assert asyncio.get_running_loop().time() - started < 4  # well under the 5 s deadline
    metrics = json.loads((run_dir / "metrics.json").read_text())
    assert metrics["status"] == "crash"
    assert seen == {"replay": True}
    assert any("Blender crashed during tool call execute_blender_code" in e
               for e in metrics["errors"])
    assert any("rebuilt by replaying" in e for e in metrics["errors"])
    assert metrics["capture"]["source_scene"] == "transcript_replay"
    assert not any("save_as_mainfile" in a.get("code", "") for _, a in mcp.calls)
    # The recovered scene gets the same post steps as a salvaged run.
    assert deferred_post_jobs(run_dir, orbit_enabled=True)[:1] == ["orbit-video"]
    events = [json.loads(l) for l in
              (run_dir / "transcript.jsonl").read_text().splitlines()]
    assert any(e.get("type") == "status" and e.get("status") == "crash" for e in events)
