"""User intent: every queued non-eval job runs in its own process tree that the console can kill
within seconds (an eval preempting a maintenance job, the operator pressing cancel), and that
dies with the console, so a restarted console never finds an orphaned Blender or node still
writing into a run it has just requeued (runner-workhorse-007).
"""
from __future__ import annotations

import os
import signal
import subprocess
import sys
import threading
from pathlib import Path

from blenderbench.blender.launcher import _kill_tree, blender_env

_WINDOWS = sys.platform == "win32"

if _WINDOWS:
    import ctypes
    from ctypes import wintypes

    _JobObjectExtendedLimitInformation = 9
    _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000

    class _IO_COUNTERS(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

    class _BASIC_LIMIT(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class _EXTENDED_LIMIT(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _BASIC_LIMIT),
            ("IoInfo", _IO_COUNTERS),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    _kernel32.CreateJobObjectW.argtypes = (wintypes.LPVOID, wintypes.LPCWSTR)
    _kernel32.SetInformationJobObject.restype = wintypes.BOOL
    _kernel32.SetInformationJobObject.argtypes = (
        wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD)
    _kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
    _kernel32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    _kernel32.TerminateJobObject.restype = wintypes.BOOL
    _kernel32.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
    _kernel32.CloseHandle.restype = wintypes.BOOL
    _kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)

    def _kill_on_close_job(proc: subprocess.Popen):
        """A job object holding proc (and every process it starts later) that the OS
        terminates when its last handle closes, i.e. when the console process ends."""
        job = _kernel32.CreateJobObjectW(None, None)
        if not job:
            return None
        info = _EXTENDED_LIMIT()
        info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok = _kernel32.SetInformationJobObject(
            job, _JobObjectExtendedLimitInformation, ctypes.byref(info), ctypes.sizeof(info))
        if ok and _kernel32.AssignProcessToJobObject(job, int(proc._handle)):
            return job
        _kernel32.CloseHandle(job)
        return None


class JobProcess:
    """One job process: output to log_path, its tree killable, gone when the console is."""

    def __init__(self, argv: list[str], log_path: Path, cwd: Path | None = None):
        log_path.parent.mkdir(parents=True, exist_ok=True)
        self._job = None
        self._lock = threading.Lock()  # the job handle is closed by wait() and used by kill()
        with open(log_path, "wb") as log:
            kwargs: dict = {}
            if _WINDOWS:
                # No console window flashes up on the runner, and Blender/node started by
                # the job inherit the hidden console instead of opening their own.
                kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
            else:
                kwargs["start_new_session"] = True
            self.proc = subprocess.Popen(
                argv, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                cwd=str(cwd) if cwd else None, env=blender_env(), **kwargs)
        if _WINDOWS:
            self._job = _kill_on_close_job(self.proc)

    @property
    def pid(self) -> int:
        return self.proc.pid

    @property
    def contained(self) -> bool:
        """True when the OS will kill the whole tree if the console dies (Windows job object)."""
        return self._job is not None

    def wait(self) -> int:
        try:
            return self.proc.wait()
        finally:
            self.close()

    def kill(self) -> bool:
        """Kill the process and everything it started. True once it has exited."""
        if self.proc.poll() is not None:
            return True
        with self._lock:
            job = self._job
            if job is not None:
                _kernel32.TerminateJobObject(job, 1)
        if job is not None:
            try:
                self.proc.wait(timeout=15)
                return True
            except subprocess.TimeoutExpired:
                pass
        if not _WINDOWS:
            try:
                os.killpg(os.getpgid(self.proc.pid), signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        return _kill_tree(self.proc)

    def close(self) -> None:
        """Release the job handle once the process has exited (anything it left behind in
        the job is killed with it)."""
        with self._lock:
            if self._job is not None and self.proc.poll() is not None:
                _kernel32.CloseHandle(self._job)
                self._job = None


def prune_logs(directory: Path, keep: int = 200, max_age_days: float = 7.0) -> int:
    """Failed jobs keep their process log under .runner/jobs/; bound that folder: drop logs
    (and stray result files) older than max_age_days, then all but the newest `keep`."""
    import time
    try:
        files = [(p.stat().st_mtime, p) for p in directory.iterdir()
                 if p.is_file() and p.suffix in (".log", ".json", ".tmp")]
    except OSError:
        return 0
    files.sort(reverse=True)
    cutoff = time.time() - max_age_days * 86400
    removed = 0
    for rank, (mtime, path) in enumerate(files):
        if rank >= keep or mtime < cutoff:
            try:
                path.unlink()
                removed += 1
            except OSError:
                pass
    return removed


def log_tail(path: Path, max_chars: int = 1500) -> str:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    lines = [line for line in text.strip().splitlines() if line.strip()]
    tail = "\n".join(lines[-12:])
    return tail[-max_chars:]
