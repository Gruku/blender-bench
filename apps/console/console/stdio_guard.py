"""User intent: the console must never depend on whoever started it reading its output.

A crashed bench-runner agent left the console writing into dead pipes and a live
runner degraded mid-eval (runner-agent-015). With ``BENCH_CONSOLE_LOG`` set (the
agent sets it), this process and every child it starts (Blender, harness tools)
write to that file instead of the inherited stdout/stderr. Either way, a write
that fails on a dead stream is dropped instead of raising into the app.
"""
from __future__ import annotations

import io
import os
import sys

LOG_ENV = "BENCH_CONSOLE_LOG"
_STD_OUTPUT_HANDLE = -11
_STD_ERROR_HANDLE = -12
_installed = False


class _SafeStream:
    """Wraps a text stream so a dead pipe never raises out of ``print``.

    Deliberately not an ``io.TextIOBase``: that base would answer ``encoding``
    and ``errors`` with None instead of passing them through.
    """

    def __init__(self, inner):
        self._inner = inner

    def write(self, s):
        try:
            return self._inner.write(s)
        except (OSError, ValueError):
            return len(s)

    def writelines(self, lines):
        for line in lines:
            self.write(line)

    def flush(self):
        try:
            self._inner.flush()
        except (OSError, ValueError):
            pass

    def writable(self):
        return True

    def isatty(self):
        try:
            return self._inner.isatty()
        except (OSError, ValueError):
            return False

    def fileno(self):
        return self._inner.fileno()

    @property
    def buffer(self):
        # Code that writes bytes (sys.stdout.buffer.write) gets the same protection.
        return _SafeStream(self._inner.buffer)

    def __getattr__(self, name):
        return getattr(self._inner, name)


def _point_std_handles_at(fd: int) -> None:
    """Make the Win32 std handles (what child processes inherit) the log file too."""
    if os.name != "nt":
        return
    import ctypes
    import msvcrt

    handle = msvcrt.get_osfhandle(fd)
    kernel32 = ctypes.windll.kernel32
    kernel32.SetStdHandle.argtypes = [ctypes.c_ulong, ctypes.c_void_p]
    for which in (_STD_OUTPUT_HANDLE, _STD_ERROR_HANDLE):
        kernel32.SetStdHandle(ctypes.c_ulong(which & 0xFFFFFFFF), ctypes.c_void_p(handle))


def _open_append(path: str) -> int:
    """An fd whose writes always land at the end of the file, for this process and every child that inherits it.

    On Windows ``os.open(O_APPEND)`` is only emulated by the C runtime on a GENERIC_WRITE handle: children that
    inherit the handle (Blender) write at the shared file pointer, so after the agent empties a rotated log they
    would leave a hole of NULs up to their old offset. A FILE_APPEND_DATA-only handle appends in the kernel.
    """
    if os.name != "nt":
        return os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT)
    import ctypes
    import msvcrt
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel32.CreateFileW
    create.restype = wintypes.HANDLE
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD,
                       wintypes.DWORD, wintypes.HANDLE]
    file_append_data, synchronize = 0x0004, 0x00100000
    share_all, open_always, attribute_normal = 0x7, 4, 0x80
    handle = create(path, file_append_data | synchronize, share_all, None, open_always, attribute_normal, None)
    if handle is None or handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return msvcrt.open_osfhandle(handle, os.O_WRONLY | os.O_APPEND)
    except OSError:
        kernel32.CloseHandle(wintypes.HANDLE(handle))
        raise


def _redirect_to(path: str) -> None:
    fd = _open_append(path)
    for std_fd, name in ((1, "stdout"), (2, "stderr")):
        stream = getattr(sys, name)
        if stream is not None:
            try:
                stream.flush()
            except (OSError, ValueError):
                pass
        os.dup2(fd, std_fd)
        if stream is None:
            setattr(sys, name, io.TextIOWrapper(io.FileIO(std_fd, "w", closefd=False), encoding="utf-8",
                                                errors="backslashreplace", line_buffering=True))
    os.close(fd)
    for name in ("stdout", "stderr"):
        try:
            # UTF-8 (the agent decodes UTF-8), and a character that can't be encoded never drops the whole line.
            getattr(sys, name).reconfigure(encoding="utf-8", errors="backslashreplace", line_buffering=True)
        except (AttributeError, OSError, ValueError):
            pass
    _point_std_handles_at(1)


def install() -> None:
    """Idempotent; called once when the console app is imported."""
    global _installed
    if _installed:
        return
    _installed = True
    path = os.environ.get(LOG_ENV, "").strip()
    if path:
        try:
            _redirect_to(path)
        except OSError as exc:
            print(f"[console] could not log to {path}: {exc}", file=sys.stderr)
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name)
        if stream is not None and not isinstance(stream, _SafeStream):
            setattr(sys, name, _SafeStream(stream))
