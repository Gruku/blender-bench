import asyncio
import json
import re
import time
from dataclasses import dataclass, field, replace

from ..artifacts import TranscriptWriter
from ..mcp_client import ToolResult
from ..blender.control import (
    BLENDER_CRASH,
    OPERATOR_CANCEL,
    BlenderCrashed,
    RunCancelled,
    RunControl,
    call_with_watchdog,
)
from ..providers.base import (
    Provider,
    accumulate_cost,
    recorded_chat,
    tool_call_record,
)
from ..providers.base import ProviderError

SYSTEM_PROMPT = (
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
HARNESS_PROMPT_VERSION = "raw-v4"

SCREENSHOT_TOOL = "get_screenshot_of_window_as_image"

# How many malformed tool calls (unparseable JSON arguments) the model may
# correct before the run fails as model_error.
MALFORMED_RETRIES = 2

# DONE is only recognized as an explicit sign-off: the final word of the
# assistant's message, optionally followed by punctuation/whitespace. A bare
# substring match would also fire on "I have NOT DONE this yet".
_DONE_RE = re.compile(r"\bDONE\b[\s.!]*$")


@dataclass
class Budget:
    tool_calls: int
    wall_clock_s: int


@dataclass
class ResumeState:
    """A budget-exhausted run picked up again (see blenderbench.resume): the provider history
    rebuilt from its transcript, the last model call's index, and the payload of the "resume"
    transcript event that replaces the system_prompt/user events of a fresh run."""
    messages: list[dict]
    last_call_index: int
    event: dict


@dataclass
class RunResult:
    status: str
    done_declared: bool
    tool_calls: int
    turns: int
    # Seconds this session spent in the model/tool loop (a resume adds it to the run's total).
    loop_s: float = 0.0
    # done | time | tool_calls | no_tool_calls | error: why the loop ended (metrics stop_reason).
    stop_reason: str | None = None
    tokens_in: int | None = None
    tokens_out: int | None = None
    cost_usd: float | None = None
    # The part of cost_usd spent on attempts that broke in transit (see ModelTurn.failed_attempts_cost_usd).
    failed_attempts_cost_usd: float | None = None
    cached_tokens: int | None = None
    caching_enabled: bool = True
    errors: list[str] = field(default_factory=list)
    images_delivered: int = 0


def _add(total: int | float | None, value: int | float | None):
    if value is None:
        return total
    return value if total is None else total + value


# blender-mcp v1.0.0 hard-codes a 300 s socket timeout and reports it with this
# text while Blender keeps executing the code; the next call queues behind it.
# The harness watchdog (tool_call_timeout_s) must exceed it so slow-but-healthy
# calls get this recoverable error instead of a Blender kill.
MCP_SOCKET_TIMEOUT_S = 300
_MCP_TIMEOUT_MARKER = "Blender connection timed out"
MCP_TIMEOUT_NOTICE = (
    f"This tool call ran longer than the {MCP_SOCKET_TIMEOUT_S}-second reply "
    "limit, so its result was not returned. Blender has not crashed: it is "
    "still executing the code in the background, and your next tool call will "
    "run once that finishes. Do not assume the code took effect; inspect the "
    "scene to check. Split long work (heavy geometry generation, preview "
    "renders) into smaller calls so each one finishes within the limit."
)


def _explain_mcp_timeout(tool_result: ToolResult) -> ToolResult:
    if tool_result.is_error and _MCP_TIMEOUT_MARKER in tool_result.text:
        return replace(tool_result, text=MCP_TIMEOUT_NOTICE)
    return tool_result


def assistant_message(turn) -> dict:
    """The history entry for one model turn that issued tool calls."""
    message = {
        "role": "assistant",
        "content": turn.text,
        "tool_calls": [{
            "id": tc.id, "type": "function",
            "function": {"name": tc.name,
                         "arguments": tc.raw_arguments
                         if tc.raw_arguments is not None
                         else json.dumps(tc.arguments)},
        } for tc in turn.tool_calls],
    }
    if turn.provider_content is not None:
        # Native blocks (e.g. signed thinking) the provider must replay
        # verbatim on the next call; history stays append-only.
        message["provider_content"] = turn.provider_content
    return message


def malformed_tool_message(tool_call_id: str, parse_error) -> dict:
    return {
        "role": "tool", "tool_call_id": tool_call_id,
        "content": (
            "Error: the arguments of this tool call were not "
            f"valid JSON ({parse_error}). Re-send the call "
            "with valid JSON arguments."),
    }


def image_message(image_b64: str) -> dict:
    """The user message that carries a tool's screenshot to a vision model."""
    return {"role": "user", "content": [{
        "type": "image_url",
        "image_url": {"url": "data:image/png;base64," + image_b64},
    }]}


class RawRunner:
    def __init__(self, provider: Provider, vision: bool,
                 tool_call_timeout_s: float = 360,
                 system_prompt: str = SYSTEM_PROMPT):
        self._provider = provider
        self._vision = vision
        self._timeout_s = tool_call_timeout_s
        self._system_prompt = system_prompt

    @staticmethod
    def _over_wall_clock(started: float, budget: Budget) -> bool:
        return time.monotonic() - started > budget.wall_clock_s

    async def run(self, prompt: str, mcp, budget: Budget,
                  transcript: TranscriptWriter,
                  control: RunControl | None = None,
                  user_content=None,
                  resume: ResumeState | None = None) -> RunResult:
        started = time.monotonic()
        result = await self._run(prompt, mcp, budget, transcript, control,
                                 user_content, resume)
        result.loop_s = round(time.monotonic() - started, 1)
        if result.stop_reason is None:  # an early return (provider error, cancel, crash, hang)
            result.stop_reason = "error"
        return result

    async def _run(self, prompt: str, mcp, budget: Budget,
                   transcript: TranscriptWriter,
                   control: RunControl | None = None,
                   user_content=None,
                   resume: ResumeState | None = None) -> RunResult:
        """``user_content`` overrides the opening user turn's content (text +
        labelled reference images); ``prompt`` stays the logged task text.
        ``resume`` continues a saved conversation instead of opening one: its history
        replaces the system/user turns and ``budget`` is what remains."""
        control = control or RunControl()
        tools = await mcp.list_tools_openai()
        if not self._vision:
            tools = [t for t in tools
                     if t["function"]["name"] != SCREENSHOT_TOOL]

        if resume is not None:
            messages: list[dict] = list(resume.messages)
            call_offset = resume.last_call_index
            transcript.event("resume", **resume.event)
        else:
            messages = [
                {"role": "system", "content": self._system_prompt},
                {"role": "user",
                 "content": user_content if user_content is not None else prompt},
            ]
            call_offset = 0
            transcript.event("system_prompt", text=self._system_prompt)
            if user_content is None:
                transcript.event("user", text=prompt)
            else:
                transcript.event("user", text=prompt, content=user_content)

        result = RunResult(status="ok", done_declared=False, tool_calls=0, turns=0)
        started = time.monotonic()
        malformed = 0
        cost_unknown = False

        while True:
            if control.reason == OPERATOR_CANCEL:
                result.status = "cancelled"
                result.errors.append("run cancelled by operator")
                break
            if self._over_wall_clock(started, budget):
                result.status = "budget_exhausted"
                result.stop_reason = "time"
                break

            try:
                turn = await recorded_chat(
                    self._provider, messages, tools, transcript,
                    call_offset + result.turns + 1)
            except ProviderError as exc:
                # Responses the provider received but rejected were billed.
                result.cost_usd, cost_unknown = accumulate_cost(
                    result.cost_usd, cost_unknown, exc.billed_cost_usd, None, None,
                    exc.billed_cost_unknown)
                result.failed_attempts_cost_usd = _add(
                    result.failed_attempts_cost_usd, exc.failed_attempts_cost_usd)
                # The scene so far is still live in Blender, and it is the
                # expensive part of the run. Fail like a tool error does —
                # return rather than propagate — so the caller can still save
                # and capture it instead of losing it with the session.
                result.status = "model_error"
                result.errors.append(f"provider call failed: {exc}")
                transcript.event("status", status="model_error",
                                 done_declared=result.done_declared)
                return result
            result.turns += 1
            result.tokens_in = _add(result.tokens_in, turn.tokens_in)
            result.tokens_out = _add(result.tokens_out, turn.tokens_out)
            result.cost_usd, cost_unknown = accumulate_cost(
                result.cost_usd, cost_unknown, turn.cost_usd,
                turn.tokens_in, turn.tokens_out, turn.cost_unknown)
            result.failed_attempts_cost_usd = _add(
                result.failed_attempts_cost_usd, turn.failed_attempts_cost_usd)
            result.cached_tokens = _add(result.cached_tokens, turn.cached_tokens)
            transcript.event("assistant", text=turn.text,
                             tool_calls=[tool_call_record(tc)
                                         for tc in turn.tool_calls])

            if turn.finish_reason == "refusal":
                # A safety decline ends the run with its own status: never
                # "ok" (so it stays out of voting), but the scene built so far
                # is still saved and captured for inspection.
                result.status = "refused"
                result.errors.append("model declined the request (finish_reason=refusal)")
                break

            if not turn.tool_calls:
                if turn.text and _DONE_RE.search(turn.text.strip()):
                    result.done_declared = True
                result.stop_reason = "done" if result.done_declared else "no_tool_calls"
                break

            messages.append(assistant_message(turn))

            for tc in turn.tool_calls:
                if result.tool_calls >= budget.tool_calls or self._over_wall_clock(
                        started, budget):
                    result.status = "budget_exhausted"
                    result.stop_reason = ("tool_calls" if result.tool_calls >= budget.tool_calls
                                          else "time")
                    break
                if tc.parse_error:
                    malformed += 1
                    result.errors.append(
                        f"malformed tool arguments for {tc.name} "
                        f"({malformed}/{MALFORMED_RETRIES + 1}): {tc.parse_error}")
                    transcript.event("tool_call_malformed", id=tc.id, name=tc.name,
                                     arguments=tc.arguments,
                                     raw_arguments=tc.raw_arguments,
                                     error=tc.parse_error)
                    if malformed > MALFORMED_RETRIES:
                        result.status = "model_error"
                        transcript.event("status", status="model_error",
                                         tool=tc.name,
                                         done_declared=result.done_declared)
                        return result
                    messages.append(malformed_tool_message(tc.id, tc.parse_error))
                    continue
                result.tool_calls += 1
                transcript.event("tool_call", id=tc.id, name=tc.name,
                                 arguments=tc.arguments,
                                 raw_arguments=tc.raw_arguments)
                try:
                    tool_result = await call_with_watchdog(
                        lambda: mcp.call_tool(tc.name, tc.arguments),
                        timeout_s=self._timeout_s,
                        control=control,
                    )
                except RunCancelled:
                    result.status = "cancelled"
                    result.errors.append("run cancelled by operator")
                    transcript.event(
                        "tool_error", tool_call_id=tc.id, name=tc.name,
                        error={
                            "type": (
                                "blenderbench.blender.control.RunCancelled"
                            ),
                            "message": "run cancelled by operator",
                            "repr": "RunCancelled('operator_cancel')",
                        },
                        reason=OPERATOR_CANCEL)
                    transcript.event("status", status="cancelled", tool=tc.name,
                                     done_declared=result.done_declared)
                    return result
                except BlenderCrashed as exc:
                    result.status = "crash"
                    result.errors.append(
                        f"Blender crashed during tool call {tc.name}: {exc.detail}")
                    transcript.event(
                        "tool_error", tool_call_id=tc.id, name=tc.name,
                        error={
                            "type": "blenderbench.blender.control.BlenderCrashed",
                            "message": exc.detail,
                            "repr": repr(exc),
                        },
                        reason=BLENDER_CRASH)
                    transcript.event("status", status="crash", tool=tc.name,
                                     done_declared=result.done_declared)
                    return result
                except asyncio.TimeoutError:
                    result.status = "hang"
                    result.errors.append(f"tool call timed out: {tc.name}")
                    transcript.event(
                        "tool_error", tool_call_id=tc.id, name=tc.name,
                        error={
                            "type": "builtins.TimeoutError",
                            "message": f"tool call exceeded {self._timeout_s} seconds",
                            "repr": "TimeoutError()",
                        },
                        timeout_s=self._timeout_s)
                    transcript.event("status", status="hang", tool=tc.name,
                                     done_declared=result.done_declared)
                    return result
                except Exception as exc:
                    result.status = "crash"
                    result.errors.append(f"tool call failed: {tc.name}: {exc}")
                    transcript.event(
                        "tool_error", tool_call_id=tc.id, name=tc.name,
                        error={
                            "type": f"{type(exc).__module__}.{type(exc).__qualname__}",
                            "message": str(exc),
                            "repr": repr(exc),
                        })
                    transcript.event("status", status="crash", tool=tc.name,
                                     done_declared=result.done_declared)
                    return result
                tool_result = _explain_mcp_timeout(tool_result)
                transcript.event("tool_result", tool_call_id=tc.id, name=tc.name,
                                 text=tool_result.text,
                                 is_error=tool_result.is_error,
                                 has_image=tool_result.image_b64 is not None,
                                 image_b64=tool_result.image_b64)
                messages.append({"role": "tool", "tool_call_id": tc.id,
                                 "content": tool_result.text})
                if tool_result.image_b64 and self._vision:
                    result.images_delivered += 1
                    transcript.event("image", tool=tc.name)
                    messages.append(image_message(tool_result.image_b64))
            if result.status == "budget_exhausted":
                break

        if result.stop_reason is None:
            result.stop_reason = "error" if result.status != "ok" else "no_tool_calls"
        transcript.event("status", status=result.status,
                         done_declared=result.done_declared, stop_reason=result.stop_reason)
        return result
