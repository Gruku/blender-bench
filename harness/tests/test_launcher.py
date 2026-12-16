import socket
import sys
import time
from pathlib import Path
from unittest.mock import MagicMock, patch

from blenderbench.blender.control import OPERATOR_CANCEL, RunControl
from blenderbench.blender.launcher import BlenderInstance, pick_mcp_port, run_oneshot_subprocess, OneshotExec
from blenderbench.capture import CaptureSettings

_SETTINGS = CaptureSettings(engine="CYCLES", resolution=64, samples=4,
                            turntable_frames=4)


def _fake_exec(tmp_path, body: str) -> Path:
    # A python script that ignores the "-- --script ..." tail and runs `body`.
    p = tmp_path / "fake_exec.py"
    p.write_text(body, encoding="utf-8")
    return p


def test_launch_builds_expected_command():
    with patch("blenderbench.blender.launcher.subprocess.Popen") as popen:
        inst = BlenderInstance(exe=Path("C:/B/blender.exe"), port=9876)
        inst.launch()
        cmd = popen.call_args.args[0]
        assert cmd[0] == str(Path("C:/B/blender.exe"))
        assert "--python" in cmd
        assert cmd[-2:] == ["--mcp-port", "9876"]
        assert "-b" not in cmd  # GUI mode only
        # Clean, reproducible environment: user addons/preferences must not
        # load (a user-installed blender-mcp copy conflicts with the vendored
        # one, and third-party addons would taint benchmark runs).
        assert "--factory-startup" in cmd
        assert cmd.index("--factory-startup") < cmd.index("--python")
        # The official Blender Lab addon checks bpy.app.online_access before
        # opening its loopback socket.
        assert "--online-mode" in cmd
        assert cmd.index("--online-mode") < cmd.index("--python")


def test_launch_includes_blend_file_before_flags():
    with patch("blenderbench.blender.launcher.subprocess.Popen") as popen:
        inst = BlenderInstance(exe=Path("C:/B/blender.exe"))
        inst.launch(blend_file=Path("C:/scenes/start.blend"))
        cmd = popen.call_args.args[0]
        assert cmd[1] == str(Path("C:/scenes/start.blend"))


def test_wait_ready_true_when_port_open():
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen(1)
    port = server.getsockname()[1]
    try:
        inst = BlenderInstance(exe=Path("x"), port=port)
        inst._proc = MagicMock()  # pretend launched
        assert inst.wait_ready(timeout_s=5) is True
    finally:
        server.close()


def test_wait_ready_false_on_timeout():
    inst = BlenderInstance(exe=Path("x"), port=1)  # nothing listens on 1
    inst._proc = MagicMock()
    assert inst.wait_ready(timeout_s=1) is False


def test_kill_is_idempotent_without_launch():
    inst = BlenderInstance(exe=Path("x"))
    assert inst.kill() is True


def test_kill_reports_port_cleanup_failure():
    inst = BlenderInstance(exe=Path("x"), port=9876)
    inst._proc = MagicMock()
    with (
        patch("blenderbench.blender.launcher._kill_tree", return_value=True),
        patch("blenderbench.blender.launcher._wait_port_free", return_value=False),
    ):
        assert inst.kill() is False


def test_run_oneshot_subprocess_success(tmp_path, monkeypatch):
    import blenderbench.blender.launcher as launcher
    monkeypatch.setattr(launcher, "_BLENDER_FLAGS", [])
    log = tmp_path / "blender_log.txt"
    exec_script = _fake_exec(tmp_path, "print('hello from fake blender')\n")
    out = launcher.run_oneshot_subprocess(
        exe=Path(sys.executable), exec_script=exec_script,
        script_path=tmp_path / "script.py", out_dir=tmp_path,
        settings=_SETTINGS, timeout_s=30, log_path=log)
    assert isinstance(out, OneshotExec)
    assert out.timed_out is False and out.returncode == 0
    assert "hello from fake blender" in log.read_text(encoding="utf-8")


def test_run_oneshot_subprocess_timeout(tmp_path, monkeypatch):
    import blenderbench.blender.launcher as launcher
    monkeypatch.setattr(launcher, "_BLENDER_FLAGS", [])
    log = tmp_path / "blender_log.txt"
    exec_script = _fake_exec(tmp_path, "import time\ntime.sleep(30)\n")
    out = launcher.run_oneshot_subprocess(
        exe=Path(sys.executable), exec_script=exec_script,
        script_path=tmp_path / "script.py", out_dir=tmp_path,
        settings=_SETTINGS, timeout_s=1, log_path=log)
    assert out.timed_out is True and out.returncode is None


def test_run_oneshot_subprocess_operator_cancel(tmp_path, monkeypatch):
    import blenderbench.blender.launcher as launcher
    monkeypatch.setattr(launcher, "_BLENDER_FLAGS", [])
    log = tmp_path / "blender_log.txt"
    exec_script = _fake_exec(tmp_path, "import time\ntime.sleep(30)\n")
    control = RunControl()
    control.request_stop(OPERATOR_CANCEL)

    started = time.monotonic()
    out = launcher.run_oneshot_subprocess(
        exe=Path(sys.executable), exec_script=exec_script,
        script_path=tmp_path / "script.py", out_dir=tmp_path,
        settings=_SETTINGS, timeout_s=30, log_path=log, control=control)

    assert out.cancelled is True
    assert out.timed_out is False
    assert time.monotonic() - started < 5


def test_run_oneshot_subprocess_launch_error(tmp_path):
    log = tmp_path / "blender_log.txt"
    out = run_oneshot_subprocess(
        exe=Path("C:/no/such/blender.exe"), exec_script=tmp_path / "x.py",
        script_path=tmp_path / "script.py", out_dir=tmp_path,
        settings=_SETTINGS, timeout_s=5, log_path=log)
    assert out.launch_error is not None
    assert out.returncode is None

def test_run_rerender_subprocess_loads_blend_and_passes_gpu_contract(
        tmp_path):
    import blenderbench.blender.launcher as launcher
    log = tmp_path / "rerender.log"
    with patch("blenderbench.blender.launcher.subprocess.Popen") as popen:
        popen.return_value.wait.return_value = 0
        out = launcher.run_rerender_subprocess(
            exe=Path("C:/B/blender.exe"),
            exec_script=Path("C:/bench/rerender_exec.py"),
            blend_path=Path("C:/runs/r1/scene.blend"),
            out_dir=tmp_path,
            settings=CaptureSettings(),
            timeout_s=30,
            log_path=log,
        )
    cmd = popen.call_args.args[0]
    assert out.returncode == 0
    blend_arg = str(Path("C:/runs/r1/scene.blend"))
    assert cmd.index("--factory-startup") < cmd.index(blend_arg)
    assert cmd[cmd.index("--engine") + 1] == "CYCLES"
    assert cmd[cmd.index("--resolution") + 1] == "1536"
    assert cmd[cmd.index("--device") + 1] == "GPU"
    assert cmd[cmd.index("--compute-backend") + 1] == "AUTO"


def test_pick_mcp_port_prefers_requested_port_when_free():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        free = probe.getsockname()[1]
    assert pick_mcp_port(free) == free


def test_pick_mcp_port_falls_back_when_preferred_is_unbindable():
    with socket.socket() as held:
        held.bind(("127.0.0.1", 0))
        held.listen()
        taken = held.getsockname()[1]
        port = pick_mcp_port(taken)
    assert port != taken and 0 < port < 65536



# --- review M7: Blender never inherits provider keys -------------------------

from blenderbench.blender.launcher import blender_env  # noqa: E402
from blenderbench.providers.routing import (  # noqa: E402
    CREDENTIAL_POINTER_ENVS, ROUTE_KEY_ENVS)


def _env_with_every_key():
    env = {name: f"secret-{name}" for names in ROUTE_KEY_ENVS.values() for name in names}
    env.update({name: f"secret-{name}" for name in CREDENTIAL_POINTER_ENVS})
    env.update({"PATH": "C:/bin", "BENCH_MCP_ADDON_DIR": "C:/addon",
                "BENCH_REPO_ROOT": "C:/repo", "BLENDERBENCH_IT": "1",
                "BLENDERBENCH_FUTURE_API_KEY": "secret-future",
                "blenderbench_lower_api_key": "secret-lower"})
    return env


def test_blender_env_drops_every_route_key_and_nothing_else():
    env = blender_env(_env_with_every_key())
    # Pinned to the routing table: a route added there is scrubbed here.
    for names in ROUTE_KEY_ENVS.values():
        for name in names:
            assert name not in env, name
    assert {"OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY",
            "BLENDERBENCH_ANTHROPIC_API_KEY", "BLENDERBENCH_OPENAI_API_KEY",
            "BLENDERBENCH_GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"} <= {
        n for names in ROUTE_KEY_ENVS.values() for n in names}
    # A service-account key file path is a credential too.
    assert "GOOGLE_APPLICATION_CREDENTIALS" not in env
    assert "BLENDERBENCH_FUTURE_API_KEY" not in env
    assert "blenderbench_lower_api_key" not in env
    assert not any(value.startswith("secret-") for value in env.values())
    # What Blender does need passes through untouched.
    assert env == {"PATH": "C:/bin", "BENCH_MCP_ADDON_DIR": "C:/addon",
                   "BENCH_REPO_ROOT": "C:/repo", "BLENDERBENCH_IT": "1"}


def test_every_blender_launch_gets_the_scrubbed_env(tmp_path, monkeypatch):
    for name, value in _env_with_every_key().items():
        monkeypatch.setenv(name, value)
    with patch("blenderbench.blender.launcher.subprocess.Popen") as popen:
        BlenderInstance(exe=Path("C:/B/blender.exe"), port=9876).launch()
    env = popen.call_args.kwargs["env"]
    assert "OPENAI_API_KEY" not in env and "BENCH_MCP_ADDON_DIR" in env

    from blenderbench.blender import launcher
    seen = []

    class FakeProc:
        pid = 1

        def wait(self, timeout=None):
            return 0

        def poll(self):
            return 0

    def fake_popen(cmd, **kwargs):
        seen.append(kwargs.get("env"))
        return FakeProc()

    monkeypatch.setattr(launcher.subprocess, "Popen", fake_popen)
    launcher.run_oneshot_subprocess(Path("blender"), tmp_path / "x.py", tmp_path / "s.py",
                                    tmp_path, _SETTINGS, 5, tmp_path / "log.txt")
    launcher.run_rerender_subprocess(Path("blender"), tmp_path / "x.py", tmp_path / "s.blend",
                                     tmp_path, _SETTINGS, 5, tmp_path / "log2.txt")
    assert len(seen) == 2
    for env in seen:
        assert env is not None
        assert not any(name in env for names in ROUTE_KEY_ENVS.values() for name in names)
        assert "BENCH_MCP_ADDON_DIR" in env
