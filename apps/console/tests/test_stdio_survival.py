# User intent: the console must keep serving (plain and LAN TLS listeners) when whatever reads its stdout/stderr
# dies or stops reading -- a crashed bench-runner agent once degraded a live runner mid-eval (runner-agent-015).
import os
import socket
import ssl
import subprocess
import sys
import textwrap
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

CONSOLE_DIR = Path(__file__).resolve().parents[1]
TOKEN = "stdio-survival-token"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _get(url: str, timeout: float = 5.0) -> int:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    req = urllib.request.Request(url, headers={"X-Blender-Bench-Token": TOKEN})
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx if url.startswith("https") else None) as r:
            r.read()
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


def _wait_up(url: str, deadline: float) -> None:
    while time.monotonic() < deadline:
        try:
            if _get(url, timeout=2) == 200:
                return
        except OSError:
            pass
        time.sleep(0.2)
    raise AssertionError(f"{url} never came up")


def _run_guarded(tmp_path: Path, body: str, log_file: Path | None, close_pipes: bool) -> subprocess.CompletedProcess:
    """Runs ``body`` after stdio_guard.install() in a child whose stdout/stderr are pipes nobody reads (or that
    are closed at once, like a dead agent's)."""
    script = tmp_path / "child.py"
    done = tmp_path / "done"
    script.write_text(
        "import sys, time\n"
        f"sys.path.insert(0, {str(CONSOLE_DIR)!r})\n"
        "from console import stdio_guard\n"
        "stdio_guard.install()\n"
        "time.sleep(0.5)\n"
        + textwrap.dedent(body)
        + f"\nopen({str(done)!r}, 'w').write('ok')\n",
        encoding="utf-8",
    )
    env = dict(os.environ)
    env.pop("BENCH_CONSOLE_LOG", None)
    if log_file is not None:
        env["BENCH_CONSOLE_LOG"] = str(log_file)
    proc = subprocess.Popen([sys.executable, str(script)], env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if close_pipes:
        proc.stdout.close()
        proc.stderr.close()
    try:
        code = proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        pytest.fail("the guarded process blocked writing its output")
    assert code == 0 and done.read_text() == "ok"
    return proc


_LOTS = """
for i in range(20000):
    print("line", i, "x" * 100)
    print("err", i, file=sys.stderr)
"""

_CHILD_LOTS = """
import subprocess
subprocess.run([sys.executable, "-c", "print('blender-ish ' * 200000)"], check=True)
"""


def test_guard_with_log_file_never_blocks_on_an_unread_pipe(tmp_path):
    log = tmp_path / "console.log"
    _run_guarded(tmp_path, _LOTS + _CHILD_LOTS, log, close_pipes=False)
    text = log.read_text(encoding="utf-8", errors="replace")
    assert "line 19999" in text and "err 19999" in text
    # Children (Blender, in the real console) inherit the log file, not the pipe.
    assert "blender-ish" in text


def test_children_append_at_the_end_after_the_agent_empties_the_log(tmp_path):
    """The agent rotates console.log by copying it and emptying it in place. Children (Blender) that inherited
    the log handle must keep appending at the new end, not at their old offset behind a hole of NULs."""
    log = tmp_path / "console.log"
    body = f"""
import subprocess
print("x" * 999, flush=True)
subprocess.run([sys.executable, "-c", "print('child-before ' * 300)"], check=True)
with open({str(log)!r}, "r+b") as f:
    f.truncate(0)
subprocess.run([sys.executable, "-c", "print('child-after')"], check=True)
print("python-after", flush=True)
subprocess.run(["cmd", "/c", "echo cmd-after"], check=True)
"""
    _run_guarded(tmp_path, body, log, close_pipes=False)
    data = log.read_bytes()
    assert b"\0" not in data, f"hole of {data.count(0)} NULs"
    for line in (b"child-after", b"python-after", b"cmd-after"):
        assert line in data
    assert len(data) < 200


def test_unencodable_text_is_escaped_not_dropped(tmp_path):
    log = tmp_path / "console.log"
    env_body = """
print("snowman \\u2603 and a lone surrogate \\udc80 in one line", flush=True)
sys.stdout.buffer.write(b"raw bytes line\\n")
sys.stdout.flush()
"""
    _run_guarded(tmp_path, env_body, log, close_pipes=False)
    text = log.read_text(encoding="utf-8", errors="replace")
    assert "snowman ☃ and a lone surrogate \\udc80 in one line" in text
    assert "raw bytes line" in text


def test_guard_without_log_file_survives_a_dead_reader(tmp_path):
    # The wrapped streams still look like text streams to code that asks.
    body = "assert sys.stdout.encoding and sys.stderr.errors and sys.stdout.fileno() == 1\n" + _LOTS
    # Bytes written straight to the buffer are guarded too.
    body += "for i in range(2000):\n    sys.stdout.buffer.write(b'bytes line\\n')\n    sys.stdout.buffer.flush()\n"
    _run_guarded(tmp_path, body, None, close_pipes=True)


@pytest.fixture
def console(tmp_path):
    """A real console process (uvicorn, both listeners) whose stdout/stderr are pipes this test holds."""
    port, tls_port = _free_port(), _free_port()
    log = tmp_path / "console.log"
    env = dict(os.environ)
    env.update(
        BENCH_REPO_ROOT=str(tmp_path),
        BENCH_RUNNER_TOKEN=TOKEN,
        BENCH_LAN_TLS_PORT=str(tls_port),
        BENCH_LAN_TLS_HOST="127.0.0.1",
        BENCH_CONSOLE_LOG=str(log),
    )
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "console.app:app", "--host", "127.0.0.1", "--port", str(port)],
        cwd=CONSOLE_DIR,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    plain, tls = f"http://127.0.0.1:{port}/api/health", f"https://127.0.0.1:{tls_port}/api/health"
    try:
        deadline = time.monotonic() + 60
        _wait_up(plain, deadline)
        _wait_up(tls, deadline)
        yield proc, plain, tls, log
    finally:
        proc.kill()
        proc.wait(timeout=10)


def test_console_listeners_survive_the_agent_dying(console):
    proc, plain, tls, log = console
    # The agent dies: the read ends of the console's stdout/stderr go away.
    proc.stdout.close()
    proc.stderr.close()
    for _ in range(50):
        assert _get(plain) == 200
        assert _get(tls) == 200
    assert proc.poll() is None
    # Its output went to the log file the agent tails, not to the dead pipes.
    assert "LAN TLS listener on" in log.read_text(encoding="utf-8", errors="replace")
