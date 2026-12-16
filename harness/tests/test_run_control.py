import asyncio

import pytest

from blenderbench.blender.control import (
    OPERATOR_CANCEL,
    TOOL_TIMEOUT,
    RunCancelled,
    RunControl,
    call_with_watchdog,
)


async def test_first_stop_reason_wins_and_terminator_runs_once():
    calls = []
    control = RunControl()
    assert control.bind_terminator(lambda: calls.append("kill") or True) is False

    accepted, duplicate = await asyncio.gather(
        control.stop(OPERATOR_CANCEL),
        control.stop(TOOL_TIMEOUT),
    )

    assert sorted((accepted, duplicate)) == [False, True]
    assert control.reason == OPERATOR_CANCEL
    assert calls == ["kill"]
    assert control.cleanup_ok is True


async def test_stop_before_binding_is_honored_when_process_attaches():
    control = RunControl()
    assert control.request_stop(OPERATOR_CANCEL) is True
    assert control.bind_terminator(lambda: True) is True
    assert await control.terminate() is True


async def test_watchdog_kills_before_cancelling_non_returning_call():
    order = []
    started = asyncio.Event()
    control = RunControl()
    control.bind_terminator(lambda: order.append("kill") or True)

    async def hanging_call():
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            order.append("cancel")

    with pytest.raises(asyncio.TimeoutError):
        await call_with_watchdog(hanging_call, timeout_s=0.01, control=control)

    assert started.is_set()
    assert order == ["kill", "cancel"]
    assert control.reason == TOOL_TIMEOUT


async def test_operator_stop_cancels_supervised_call():
    started = asyncio.Event()
    control = RunControl()
    control.bind_terminator(lambda: True)

    async def hanging_call():
        started.set()
        await asyncio.Event().wait()

    task = asyncio.create_task(
        call_with_watchdog(hanging_call, timeout_s=10, control=control)
    )
    await started.wait()
    assert await control.stop(OPERATOR_CANCEL) is True

    with pytest.raises(RunCancelled):
        await task


async def test_natural_completion_does_not_mark_or_terminate_control():
    calls = []
    control = RunControl()
    control.bind_terminator(lambda: calls.append("kill") or True)

    result = await call_with_watchdog(
        lambda: asyncio.sleep(0, result="ok"), timeout_s=1, control=control
    )

    assert result == "ok"
    assert control.reason is None
    assert calls == []
