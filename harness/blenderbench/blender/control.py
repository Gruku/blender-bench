"""Out-of-process cancellation and deadline control for one Blender run."""

from __future__ import annotations

import asyncio
import threading
from collections.abc import Awaitable, Callable
from typing import TypeVar


OPERATOR_CANCEL = "operator_cancel"
TOOL_TIMEOUT = "tool_timeout"
MEMORY_LIMIT = "memory_limit"
BLENDER_CRASH = "blender_crash"

# How often an in-flight tool call asks whether Blender is still alive.
HEALTH_POLL_S = 1.0

_T = TypeVar("_T")


class RunCancelled(Exception):
    """A supervised Blender operation was explicitly stopped."""

    def __init__(self, reason: str = OPERATOR_CANCEL):
        self.reason = reason
        super().__init__(reason)


class BlenderCrashed(Exception):
    """Blender died, or wrote a crash report, while a supervised call was in flight."""

    def __init__(self, detail: str = "Blender crashed"):
        self.detail = detail
        super().__init__(detail)


class RunControl:
    """Thread-safe stop state shared by the harness and console.

    The first stop reason is authoritative. A process terminator can be bound
    after a stop was requested; bind_terminator returns whether the caller
    must immediately honor that pending request.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._reason: str | None = None
        self._terminator: Callable[[], bool | None] | None = None
        self._termination_started = False
        self._termination_done = threading.Event()
        self._cleanup_ok: bool | None = None
        self._cleanup_error: str | None = None
        self._health_check: Callable[[], str | None] | None = None
        self._crash_detail: str | None = None

    def bind_health(self, check: Callable[[], str | None] | None) -> None:
        """Attach a liveness probe. It returns a description of what is wrong
        with Blender (exited, crash report written) or None while it is fine;
        call_with_watchdog polls it for as long as a call is in flight."""
        with self._lock:
            self._health_check = check

    @property
    def health_check(self) -> Callable[[], str | None] | None:
        with self._lock:
            return self._health_check

    @property
    def crash_detail(self) -> str | None:
        with self._lock:
            return self._crash_detail

    def note_crash(self, detail: str) -> bool:
        """Record that Blender crashed (first stop reason wins)."""
        with self._lock:
            if self._crash_detail is None:
                self._crash_detail = detail
        return self.request_stop(BLENDER_CRASH)

    @property
    def reason(self) -> str | None:
        with self._lock:
            return self._reason

    @property
    def stopped(self) -> bool:
        return self._stop_event.is_set()

    @property
    def cancellable(self) -> bool:
        with self._lock:
            return (
                self._terminator is not None
                and self._reason is None
                and not self._termination_started
            )

    @property
    def cleanup_ok(self) -> bool | None:
        with self._lock:
            return self._cleanup_ok

    @property
    def cleanup_error(self) -> str | None:
        with self._lock:
            return self._cleanup_error

    def request_stop(self, reason: str) -> bool:
        """Record the first stop reason. Returns whether this call won."""
        if not reason:
            raise ValueError("stop reason must be non-empty")
        with self._lock:
            if self._reason is not None:
                return False
            self._reason = reason
            self._stop_event.set()
            return True

    def bind_terminator(self, terminator: Callable[[], bool | None]) -> bool:
        """Attach the current process and report an already-pending stop."""
        with self._lock:
            if self._terminator is not None and self._terminator is not terminator:
                raise RuntimeError("a Blender process terminator is already bound")
            self._terminator = terminator
            return self._reason is not None

    def unbind_terminator(
        self, terminator: Callable[[], bool | None] | None = None
    ) -> None:
        with self._lock:
            if terminator is None or self._terminator is terminator:
                self._terminator = None

    async def wait_stopped(self, poll_s: float = 0.05) -> str:
        """Wait without tying an executor thread up on Event.wait."""
        while not self._stop_event.is_set():
            await asyncio.sleep(poll_s)
        return self.reason or OPERATOR_CANCEL

    async def terminate(self) -> bool | None:
        """Run the bound process terminator once, outside the event loop."""
        wait_for_existing = False
        with self._lock:
            terminator = self._terminator
            if terminator is None:
                return self._cleanup_ok
            if self._termination_started:
                wait_for_existing = True
            else:
                self._termination_started = True

        if wait_for_existing:
            await asyncio.to_thread(self._termination_done.wait)
            return self.cleanup_ok

        ok = False
        error = None
        try:
            result = await asyncio.to_thread(terminator)
            # Existing fake/process terminators historically returned None.
            ok = True if result is None else bool(result)
        except BaseException as exc:
            error = f"{type(exc).__name__}: {exc}"
        finally:
            with self._lock:
                self._cleanup_ok = ok
                self._cleanup_error = error
                self._termination_done.set()
        return ok

    async def stop(self, reason: str) -> bool:
        """Record a stop and initiate termination. Returns first-request win."""
        accepted = self.request_stop(reason)
        await self.terminate()
        return accepted


def _consume_task(task: asyncio.Task) -> None:
    try:
        task.result()
    except BaseException:
        pass


async def _cancel_bounded(task: asyncio.Task, grace_s: float = 0.5) -> None:
    if not task.done():
        task.cancel()
    done, _ = await asyncio.wait({task}, timeout=grace_s)
    if done:
        _consume_task(task)
    else:
        # Blender is already being killed. Do not let a transport that ignores
        # cancellation hold the supervisor; consume it if it eventually exits.
        task.add_done_callback(_consume_task)


def _raise_for_stop(control: RunControl) -> None:
    reason = control.reason
    if reason == OPERATOR_CANCEL:
        raise RunCancelled(reason)
    if reason == BLENDER_CRASH:
        raise BlenderCrashed(control.crash_detail or "Blender crashed")
    raise asyncio.TimeoutError()


async def _probe_health(control: RunControl) -> str | None:
    check = control.health_check
    if check is None:
        return None
    try:
        return await asyncio.to_thread(check)
    except Exception:
        return None  # a broken probe must never end a healthy run


async def _watch_health(control: RunControl, poll_s: float) -> str:
    """Resolve with a description as soon as the health probe reports a problem."""
    while True:
        await asyncio.sleep(poll_s)
        detail = await _probe_health(control)
        if detail:
            return detail


async def call_with_watchdog(
    call: Callable[[], Awaitable[_T]],
    *,
    timeout_s: float,
    control: RunControl,
) -> _T:
    """Race one async operation against its deadline and run stop control.

    External process termination completes (or fails) before the MCP task is
    cancelled. Blender cancellation therefore never depends on its busy main
    thread.
    """
    if control.stopped:
        await control.terminate()
        _raise_for_stop(control)

    call_task = asyncio.create_task(call())
    deadline_task = asyncio.create_task(asyncio.sleep(max(0.0, timeout_s)))
    stop_task = asyncio.create_task(control.wait_stopped())
    helpers = [deadline_task, stop_task]
    waiting = {call_task, deadline_task, stop_task}
    health_task = None
    if control.health_check is not None:
        health_task = asyncio.create_task(_watch_health(control, HEALTH_POLL_S))
        helpers.append(health_task)
        waiting.add(health_task)

    try:
        done, _ = await asyncio.wait(waiting, return_when=asyncio.FIRST_COMPLETED)

        # A concurrent operator stop takes precedence over a transport error
        # caused by that same process termination.
        if stop_task in done or control.stopped:
            await control.terminate()
            await _cancel_bounded(call_task)
            _raise_for_stop(control)

        if health_task is not None and health_task in done \
                and call_task not in done:
            # Blender is gone or wrote a crash report while the call waits on
            # it (a Windows crash dialog keeps the process alive): end the call
            # now instead of idling until the hang deadline.
            control.note_crash(health_task.result())
            await control.terminate()
            await _cancel_bounded(call_task)
            _raise_for_stop(control)

        if deadline_task in done:
            control.request_stop(TOOL_TIMEOUT)
            await control.terminate()
            await _cancel_bounded(call_task)
            _raise_for_stop(control)

        try:
            return await call_task
        except Exception:
            # A call that fails because Blender just died is a crash, not an
            # ordinary tool error: classify it so the scene can be recovered.
            detail = await _probe_health(control)
            if detail:
                control.note_crash(detail)
                await control.terminate()
                _raise_for_stop(control)
            raise
    finally:
        for helper in helpers:
            if not helper.done():
                helper.cancel()
        await asyncio.gather(*helpers, return_exceptions=True)
