import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from .control import OPERATOR_CANCEL, RunControl

BOOTSTRAP = Path(__file__).resolve().parent / "bootstrap.py"
DEFAULT_MCP_PORT = 9876


def pick_mcp_port(preferred: int = DEFAULT_MCP_PORT) -> int:
    """The addon port for one run: `preferred` if it can be bound, else a free
    OS-assigned port. Windows reserves shifting port ranges for Hyper-V/WSL
    (e.g. 9845-9944), so a fixed port fails with WinError 10013 on some boots.
    """
    for port in (preferred, 0):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.bind(("127.0.0.1", port))
                return sock.getsockname()[1]
        except OSError:
            continue
    raise OSError("no bindable localhost port for the Blender MCP addon")


class BlenderInstance:
    """One GUI Blender process with the blender-mcp addon server on `port`.

    GUI-mode only: blender-mcp refuses background mode, and screenshots need a
    live viewport. Windows has no xvfb — a window will appear.
    """

    def __init__(self, exe: Path, port: int = DEFAULT_MCP_PORT):
        self.exe = exe
        self.port = port
        self._proc: subprocess.Popen | None = None

    def launch(self, blend_file: Path | None = None) -> None:
        cmd = [str(self.exe)]
        if blend_file is not None:
            cmd.append(str(blend_file))
        # --factory-startup: user addons/preferences must not load. A
        # user-installed blender-mcp copy auto-starts a competing server on
        # 9876, and third-party addons would taint benchmark runs.
        cmd += ["--factory-startup", "--online-mode", "--python", str(BOOTSTRAP),
                "--", "--mcp-port", str(self.port)]
        self._proc = subprocess.Popen(
            cmd, start_new_session=sys.platform != "win32", env=blender_env())

    def wait_ready(self, timeout_s: int) -> bool:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=1):
                    return True
            except OSError:
                pass
            if self._proc is not None and self._proc.poll() is not None:
                return False  # Blender exited before becoming ready
            time.sleep(0.5)
        return False

    def is_running(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def exit_code(self) -> int | None:
        """The exit code once the process has ended; None while running or never launched."""
        return None if self._proc is None else self._proc.poll()

    def kill(self) -> bool:
        if self._proc is None:
            return True
        process_stopped = _kill_tree(self._proc)
        port_released = _wait_port_free(self.port, timeout_s=10)
        return process_stopped and port_released


class CrashWatch:
    """Liveness probe for one Blender instance, used while a tool call is in flight.

    Reports a problem when the process has exited, or when a Blender crash
    report (`<name>.crash.txt` in the temp directory) appeared or changed since
    the watch was created. The second signal matters on Windows: a segfaulted
    Blender can stay alive behind the OS crash dialog, so the process looks
    healthy until the hang deadline. Blender names the file after the open
    .blend (or "blender" when unsaved), so any `*.crash.txt` counts.
    """

    def __init__(self, instance, crash_dir: Path | None = None):
        self._instance = instance
        self._dir = Path(crash_dir) if crash_dir is not None else Path(tempfile.gettempdir())
        self._baseline = self._snapshot()

    def _snapshot(self) -> dict[Path, float]:
        found: dict[Path, float] = {}
        try:
            for path in self._dir.glob("*.crash.txt"):
                try:
                    found[path] = path.stat().st_mtime
                except OSError:
                    continue
        except OSError:
            pass
        return found

    def __call__(self) -> str | None:
        exit_code = getattr(self._instance, "exit_code", None)
        code = exit_code() if callable(exit_code) else None
        if code is not None:
            return f"Blender exited unexpectedly (exit code {code})"
        for path, mtime in self._snapshot().items():
            if self._baseline.get(path) != mtime:
                return f"Blender wrote a crash report ({path.name}): {_crash_headline(path)}"
        return None


def _crash_headline(path: Path) -> str:
    """The line of a Blender crash report that names the fault (e.g. EXCEPTION_ACCESS_VIOLATION)."""
    try:
        lines = [ln.strip() for ln in
                 path.read_text(encoding="utf-8", errors="replace").splitlines()[:40]
                 if ln.strip()]
    except OSError:
        return "report unreadable"
    for line in lines:
        if re.search(r"exception|signal|segmentation|access violation", line, re.IGNORECASE):
            return line[:200]
    return (lines[0] if lines else "empty report")[:200]


# Bench-only key variables, whatever route they belong to (a route added later
# with its own BLENDERBENCH_<VENDOR>_API_KEY is covered before it is listed).
_BENCH_KEY_RE = re.compile(r"^BLENDERBENCH_.*_API_KEY$", re.IGNORECASE)


def blender_env(base=None) -> dict[str, str]:
    """The environment for every Blender process the harness starts: the
    caller's, minus every provider credential (all of routing.ROUTE_KEY_ENVS,
    the credential pointers such as GOOGLE_APPLICATION_CREDENTIALS, plus any
    BLENDERBENCH_*_API_KEY). Model-written code runs inside Blender and
    could print os.environ into the transcript; nothing in Blender needs these
    keys (the bootstrap reads only BENCH_MCP_ADDON_DIR, and the official MCP
    addon reads no environment). Everything else passes through unchanged."""
    from ..providers.routing import provider_key_env_names
    source = os.environ if base is None else base
    scrubbed = {name.upper() for name in provider_key_env_names()}
    return {name: value for name, value in source.items()
            if name.upper() not in scrubbed and not _BENCH_KEY_RE.match(name)}


def _kill_tree(proc: subprocess.Popen) -> bool:
    """Kill a subprocess and its children. Windows has no process-group
    SIGKILL, so `taskkill /T` is used to reach the whole tree."""
    if proc.poll() is not None:
        return True
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                       capture_output=True)
    else:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            try:
                proc.kill()
            except ProcessLookupError:
                pass
    try:
        proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        return False
    return proc.poll() is not None


def _port_is_free(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.2):
            return False
    except OSError:
        return True


def _wait_port_free(port: int, timeout_s: float) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if _port_is_free(port):
            return True
        time.sleep(0.1)
    return _port_is_free(port)


_BLENDER_FLAGS = ["-b", "--factory-startup", "--python"]


@dataclass
class OneshotExec:
    returncode: int | None
    timed_out: bool
    launch_error: str | None = None
    cancelled: bool = False


def run_oneshot_subprocess(exe: Path, exec_script: Path, script_path: Path,
                           out_dir: Path, settings, timeout_s: float,
                           log_path: Path,
                           control: RunControl | None = None,
                           export_collection: str | None = None,
                           export_glb: bool = True) -> OneshotExec:
    """Run the model's one-shot script in headless Blender under a wall-clock
    budget. stdout+stderr -> log_path. Kills the tree on timeout."""
    cmd = [str(exe), *_BLENDER_FLAGS, str(exec_script), "--",
           "--script", str(script_path), "--out", str(out_dir),
           "--engine", settings.engine,
           "--resolution", str(settings.resolution),
           "--samples", str(settings.samples),
           "--device", settings.device,
           "--compute-backend", settings.compute_backend,
           "--turntable-frames", str(settings.turntable_frames)]
    if export_collection:
        cmd += ["--export-collection", export_collection]
    if not export_glb:
        cmd += ["--no-glb"]
    try:
        log = open(log_path, "wb")
    except OSError as exc:
        return OneshotExec(returncode=None, timed_out=False, launch_error=str(exc))
    try:
        try:
            proc = subprocess.Popen(
                cmd, stdout=log, stderr=subprocess.STDOUT,
                start_new_session=sys.platform != "win32", env=blender_env())
        except OSError as exc:
            return OneshotExec(returncode=None, timed_out=False,
                               launch_error=str(exc))
        terminator = lambda: _kill_tree(proc)
        if control is not None:
            control.bind_terminator(terminator)
        try:
            deadline = time.monotonic() + timeout_s
            while True:
                if control is not None and control.stopped:
                    _kill_tree(proc)
                    return OneshotExec(
                        returncode=None,
                        timed_out=control.reason != OPERATOR_CANCEL,
                        cancelled=control.reason == OPERATOR_CANCEL,
                    )
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    _kill_tree(proc)
                    return OneshotExec(returncode=None, timed_out=True)
                try:
                    rc = proc.wait(timeout=min(0.2, remaining))
                except subprocess.TimeoutExpired:
                    continue
                if control is not None and control.reason == OPERATOR_CANCEL:
                    return OneshotExec(
                        returncode=None, timed_out=False, cancelled=True)
                return OneshotExec(returncode=rc, timed_out=False)
        finally:
            if control is not None:
                control.unbind_terminator(terminator)
    finally:
        log.close()

def run_rerender_subprocess(exe: Path, exec_script: Path, blend_path: Path,
                            out_dir: Path, settings, timeout_s: float,
                            log_path: Path, *, video_mode: bool = False,
                            anim_frames: int = 0, anim_fps: int = 0,
                            geonodes_mode: bool = False, sweep_params=(),
                            sweep_frames: int = 0,
                            export_collection: str | None = None,
                            export_glb: bool = True) -> OneshotExec:
    """Load an existing blend and capture it headlessly into a staging dir."""
    script_args = [
        "--out", str(out_dir),
        "--engine", settings.engine,
        "--resolution", str(settings.resolution),
        "--samples", str(settings.samples),
        "--device", settings.device,
        "--compute-backend", settings.compute_backend,
        "--turntable-frames", str(settings.turntable_frames),
        "--video-mode", "1" if video_mode else "0",
        "--anim-frames", str(anim_frames),
        "--anim-fps", str(anim_fps),
        "--video-width", str(settings.video_width),
        "--video-height", str(settings.video_height),
        "--video-samples", str(settings.video_samples),
        "--geonodes-mode", "1" if geonodes_mode else "0",
        "--sweep-params", json.dumps(list(sweep_params)),
        "--sweep-frames", str(sweep_frames),
    ]
    if export_collection:
        script_args += ["--export-collection", export_collection]
    if not export_glb:
        script_args += ["--no-glb"]
    return run_blender_background(exe, blend_path, exec_script, script_args,
                                  timeout_s, log_path)


def run_blender_background(exe: Path, blend_path: Path | None,
                           exec_script: Path, script_args: list[str],
                           timeout_s: float, log_path: Path) -> OneshotExec:
    """Run `exec_script` in headless factory-startup Blender, optionally on a
    blend file. stdout+stderr -> log_path; kills the tree on timeout."""
    cmd = [str(exe), "-b", "--factory-startup"]
    if blend_path is not None:
        cmd.append(str(blend_path))
    cmd += ["--python", str(exec_script), "--", *script_args]
    try:
        log = open(log_path, "wb")
    except OSError as exc:
        return OneshotExec(returncode=None, timed_out=False, launch_error=str(exc))
    try:
        try:
            proc = subprocess.Popen(
                cmd, stdout=log, stderr=subprocess.STDOUT,
                start_new_session=sys.platform != "win32", env=blender_env())
        except OSError as exc:
            return OneshotExec(returncode=None, timed_out=False,
                               launch_error=str(exc))
        try:
            return OneshotExec(returncode=proc.wait(timeout=timeout_s),
                               timed_out=False)
        except subprocess.TimeoutExpired:
            _kill_tree(proc)
            return OneshotExec(returncode=None, timed_out=True)
    finally:
        log.close()
