import asyncio
import functools
import json
import os
import sys
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from .artifacts import RunDir, TranscriptWriter, build_metrics, make_run_id, write_metrics
from .blender.control import (
    BLENDER_CRASH,
    OPERATOR_CANCEL,
    BlenderCrashed,
    RunCancelled,
    RunControl,
    call_with_watchdog,
)
from .blender.launcher import (
    BlenderInstance,
    CrashWatch,
    pick_mcp_port,
    run_oneshot_subprocess,
)
from . import capture as capture_mod
from . import views as views_mod
from .capture import verify_output
from .config import Config
from .contestants import Contestant
from .mcp_client import BlenderSession, McpStartupError, vendored_addon_version
from .glb_optimize import optimize_run_safe
from .modes import MODE_HARNESS, validate_mode
from .outputs import TaskOutputs, outputs_for
from .orbit_video import render_orbit_video
from .providers.base import Provider, ProviderError
from .resume import (
    SOFT_FAILURE_STATUSES,
    ResumeAttempt,
    ResumeContext,
    mark_finishable_again,
    merge_resume_metrics,
    prepare_resume,
)
from .rerender import capture_headless
from .scene_replay import replay_scene
from .splat_contract import SPLAT_DIR
from .prompts import (
    compose_system_prompt,
    load_category_system_prompt,
    load_system_prompt,
)
from .runners.oneshot import HARNESS_PROMPT_VERSION as ONESHOT_PROMPT_VERSION
from .runners.oneshot import OneshotRunner, SYSTEM_PROMPT as ONESHOT_INSTRUCTIONS
from .runners.raw import HARNESS_PROMPT_VERSION as RAW_PROMPT_VERSION
from .runners.raw import Budget, RawRunner, SYSTEM_PROMPT as RAW_INSTRUCTIONS
from .runners.raw3d import HARNESS_PROMPT_VERSION as RAW3D_PROMPT_VERSION
from .runners.raw3d import SYSTEM_PROMPT as RAW3D_INSTRUCTIONS
from .task_inputs import prepare_inputs, run_refusal, user_content
from .task_variants import variant_metrics
from .tasks import Task

ONESHOT_EXEC = Path(__file__).resolve().parent / "blender" / "oneshot_exec.py"
MCP_EXIT_TIMEOUT_S = 5.0

# Statuses whose Blender session is still healthy enough to save and capture.
# A provider death ends the conversation but not the scene, so a model_error
# run is salvaged: the work built before the model dropped is preserved as
# artifacts rather than dying with the session. It stays flagged model_error
# and is excluded from voting — salvage is for inspection, not for rating.
# "refused" (the model declined mid-run) is salvaged the same way and for the
# same reason: the scene is intact, but the run must never enter voting.
# hang/crash/cancelled are left out: Blender is wedged, gone, or being torn
# down, so save and capture would fail or hang in turn. A crash the watchdog
# caught mid-call is the exception: run_once rebuilds that scene by transcript
# replay, and a recovered crash then gets the same post steps (see
# _scene_recovered).
SALVAGEABLE_STATUSES = ("ok", "model_error", "refused")

class ResumeAttemptFailed(RuntimeError):
    """A FINISH session's model loop started and then ended without a saved scene (operator cancel,
    hang, crash). The attempt is rolled back: scene, outputs and transcript are as before it, the
    attempt's cost and time are recorded in metrics (resumed[]), and the run can be finished again."""

    def __init__(self, status: str, errors: list[str]):
        super().__init__(f"the FINISH attempt ended {status} and was rolled back; the run is unchanged and "
                         "can be finished again" + (f" ({'; '.join(str(e) for e in errors)})" if errors else ""))
        self.status = status
        self.errors = errors


class ResumeNotStarted(RuntimeError):
    """A resume ended before its model loop began. ``status`` is what a fresh run would have
    been labelled (cancelled, setup_failed, hang, env_error, ...); the run itself is unchanged."""

    def __init__(self, status: str, errors: list[str], setup_failure: dict | None = None):
        super().__init__("; ".join(str(e) for e in errors) or status)
        self.status = status
        self.errors = errors
        self.setup_failure = setup_failure


# Set when the MCP server could not start: an environment fault of the runner,
# not a Blender, model or task outcome. No model call was made.
SETUP_FAILED = "setup_failed"


def _scene_recovered(status: str, capture_metrics: dict | None) -> bool:
    """A crashed run whose scene was rebuilt from the transcript and captured."""
    return (status == "crash"
            and (capture_metrics or {}).get("source_scene") == "transcript_replay")


async def _bounded_session_exit(context, exit_args, errors: list[str],
                                control: RunControl) -> None:
    # The MCP session's anyio cancel scopes belong to THIS task (it ran
    # __aenter__), so the close must also run in this task. Closing from a
    # sibling task makes anyio cancel the owner task at every await until the
    # scope exits — which it never can, since the exit code lives in the
    # sibling. Observed live: Blender left running, terminate() cancelled
    # mid-cleanup, a finished run reported as a transport failure.
    # asyncio.timeout() provides the hang bound with same-task cancellation,
    # which anyio scopes unwind correctly.
    try:
        async with asyncio.timeout(MCP_EXIT_TIMEOUT_S):
            await context.__aexit__(*exit_args)
        return
    except TimeoutError:
        # Blender termination must not depend on a cooperative MCP close.
        await control.terminate()
        errors.append(
            f"MCP session teardown exceeded {MCP_EXIT_TIMEOUT_S:g} seconds")
    except asyncio.CancelledError as exc:
        # A stray anyio cancel-scope delivery during close must not destroy a
        # completed run; genuine cancellation (no scope signature) re-raises.
        if "cancel scope" not in str(exc).lower():
            raise
        current = asyncio.current_task()
        if current is not None and current.cancelling():
            current.uncancel()
        errors.append("MCP session teardown failed: cancel-scope leak absorbed")
    except BaseException as exc:
        errors.append(f"MCP session teardown failed: {type(exc).__name__}: {exc}")


class _SupervisedMCP:
    """Narrow capture proxy that applies the run's external watchdog."""

    def __init__(self, mcp, control: RunControl, timeout_s: float):
        self._mcp = mcp
        self._control = control
        self._timeout_s = timeout_s

    async def call_tool(self, name: str, arguments: dict):
        return await call_with_watchdog(
            lambda: self._mcp.call_tool(name, arguments),
            timeout_s=self._timeout_s,
            control=self._control,
        )


def _stopped_status(control: RunControl) -> tuple[str, str]:
    if control.reason == OPERATOR_CANCEL:
        return "cancelled", "run cancelled by operator"
    return "hang", f"Blender operation stopped: {control.reason or 'unknown'}"


def _glb_optimize_metrics(run_path: Path, optimizer) -> dict:
    """Build web-optimized GLB companions on the machine that produced the run so they
    sync back with it. Non-fatal: any failure lands in this
    payload (and the run's glb_optimize.json), never in status or errors[]."""
    try:
        result = optimizer(run_path)
    except Exception as exc:
        return {"status": "failed", "error": f"{type(exc).__name__}: {exc}"}
    payload = {"status": result.status}
    if result.outputs:
        payload["outputs"] = result.outputs
    if result.error:
        payload["error"] = result.error
    return payload


def patch_capture_metrics(run_path: Path, key: str, payload: dict) -> None:
    """Set metrics['capture'][key] (tmp + os.replace), never raising. Post-step jobs that
    run after the eval (console child jobs) record themselves here, as the inline steps did."""
    metrics_path = run_path / "metrics.json"
    tmp = run_path / f"metrics.json.{key}-tmp"
    try:
        metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
        capture = metrics.get("capture")
        if not isinstance(capture, dict):
            capture = {}
            metrics["capture"] = capture
        capture[key] = payload
        tmp.write_text(json.dumps(metrics, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, metrics_path)
    except Exception:
        tmp.unlink(missing_ok=True)


def _patch_glb_optimize_metrics(run_path: Path, payload: dict) -> None:
    """Record the optimizer outcome in metrics.json (tmp + os.replace), never raising."""
    patch_capture_metrics(run_path, "glb_optimize", payload)


# Post-steps a console runs as child jobs after the eval (runner-workhorse-007), in order.
# Names are harness job types (jobs.JOBS). views stay inline: they are part of capture.
# The material-preview bake is no longer one of them (2026-11-30): it stays a job type to run by hand (legacy).
DEFERRED_POST_STEPS = ("orbit-video", "optimize-glb")
# Where each post-step records itself in metrics.json["capture"] (same keys as inline).
POST_STEP_METRICS_KEY = {"orbit-video": "orbit", "optimize-glb": "glb_optimize"}


def deferred_post_jobs(run_path: Path, orbit_enabled: bool,
                       outputs: TaskOutputs | None = None) -> list[str]:
    """The post-step job types a finished run needs when run_once/run_once_oneshot ran with
    defer_post_steps=True: the same conditions under which the inline path runs them.
    `outputs` (outputs.outputs_for(task)) drops the GLB step (optimize) for a task that asks for no GLB;
    None keeps it (task unknown). The material-preview bake is never chained (legacy, run by hand)."""
    glb_wanted = outputs is None or outputs.glb
    try:
        metrics = json.loads((run_path / "metrics.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    status = metrics.get("status")
    oneshot = metrics.get("mode") == "oneshot" or metrics.get("harness") == "oneshot"
    salvageable = (status in SALVAGEABLE_STATUSES
                   or (not oneshot and _scene_recovered(status, metrics.get("capture"))))
    out = []
    # Orbit: agentic runs when salvageable, one-shot runs only when ok.
    if ((status == "ok") if oneshot else salvageable) and orbit_enabled:
        out.append("orbit-video")
    # GLB companions: both modes when salvageable and a scene.glb exists
    # (_optimize_after_metrics).
    if glb_wanted and salvageable and (run_path / "scene.glb").is_file():
        out.append("optimize-glb")
    return out


def splat_chain_wanted(run_path: Path, outputs: TaskOutputs) -> bool:
    """Whether a finished eval should chain a splat job (splat-first-002): a status-ok run of a task that
    gets a splat (outputs.outputs_for(task).splat: every task with a scene, glb tasks included) whose hero
    is not blank and that has no finished splat yet. A queued or running splat job for the run is the
    caller's check (it owns the queue)."""
    if not outputs.splat:
        return False
    try:
        metrics = json.loads((run_path / "metrics.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(metrics, dict) or metrics.get("status") != "ok":
        return False
    if capture_mod.run_hero_is_blank(run_path):
        return False
    try:
        splat_status = json.loads((run_path / SPLAT_DIR / "status.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        splat_status = None
    stage = splat_status.get("stage") if isinstance(splat_status, dict) else None
    return stage not in ("done", "blank")


async def _optimize_after_metrics(run_path: Path, status: str, optimizer,
                                  scene_recovered: bool = False,
                                  glb_wanted: bool = True) -> None:
    """The eval result is already on disk; GLB companions are a bounded, advisory extra
    (the optimizer enforces its own overall budget) that must never hold the result back.
    A task that asks for no GLB (glb_wanted False) has no companions to build."""
    if (not glb_wanted
            or (status not in SALVAGEABLE_STATUSES and not scene_recovered)
            or not (run_path / "scene.glb").is_file()):
        return
    payload = await asyncio.to_thread(
        _glb_optimize_metrics, run_path, optimizer or optimize_run_safe)
    _patch_glb_optimize_metrics(run_path, payload)


def _orbit_metrics(run_path: Path, settings, blender_exe: Path, *,
                   neutral_lighting: bool, final_frame: int | None,
                   orbit_generator) -> dict:
    """Render the presentation orbit video and return a non-fatal nested payload.

    An orbit failure is captured entirely
    inside this payload — it never changes the run's status, duration, or
    ``errors[]``. Disabled orbit short-circuits without launching anything, so an
    injected generator is not even consulted (matching ``render_orbit_video``'s
    own contract).
    """
    if not settings.orbit_enabled:
        return {"status": "disabled"}
    try:
        result = orbit_generator(
            run_path, blender_exe, settings,
            neutral_lighting=neutral_lighting, final_frame=final_frame)
    except Exception as exc:
        return {"status": "failed", "error": f"{type(exc).__name__}: {exc}"}
    return result.to_metrics()
STREAM_PROGRESS_NAME = "stream_progress.json"


def _stream_progress_writer(run_dir_path: Path):
    """Return a provider progress sink that mirrors live streaming to a file.

    The console tails this for a heartbeat while an llm_call is in flight (the
    transcript only gains the event on completion). It is deliberately NOT a run
    artifact: deploy/publish-runs.sh copies via an allowlist, so it never ships,
    and a finished call deletes it so a stale file can't mask the honest wait.
    """
    target = run_dir_path / STREAM_PROGRESS_NAME
    tmp = run_dir_path / (STREAM_PROGRESS_NAME + ".tmp")

    def write(payload: dict) -> None:
        if payload.get("finished"):
            target.unlink(missing_ok=True)
            return
        data = {
            "updated_at": datetime.now(timezone.utc).isoformat(),
            "tokens_out": payload.get("tokens_out"),
            "tokens_estimate": payload.get("tokens_estimate"),
            "chunks": payload.get("chunks"),
            "started_at": payload.get("started_at"),
        }
        tmp.write_text(json.dumps(data), encoding="utf-8")
        os.replace(tmp, target)

    return write


def _wire_stream_progress(provider: Provider, run_dir: RunDir) -> None:
    """Attach the stream-progress writer once the run dir exists."""
    setter = getattr(provider, "set_progress_cb", None)
    if callable(setter):
        setter(_stream_progress_writer(run_dir.path))


def _recover_crashed_scene(run_dir, config, task, start_blend, errors,
                           scene_replayer, headless_capturer):
    """Replay the transcript into scene.blend and capture it headlessly.

    Returns (recovered, capture_metrics, blender_version). Every outcome is
    recorded in `errors` so a replayed scene is never mistaken for a live save.
    """
    timeout_s = max(900, task.budget_wall_clock_min * 60)
    replay = scene_replayer(run_dir.path, config.blender_exe, start_blend,
                            timeout_s=timeout_s)
    if not replay.ok:
        errors.append(f"scene recovery failed: {replay.error}")
        return False, {}, None
    comparable = replay.matched + len(replay.mismatches)
    errors.append(
        "Blender crashed; scene.blend rebuilt by replaying "
        f"{replay.calls} recorded execute_blender_code calls "
        f"({replay.matched}/{comparable} outcomes matched the live run)")
    result, captured = headless_capturer(
        run_dir.path, config, task,
        capture_mod.capture_timeout_s(config.capture, task, timeout_s))
    if not result.ok or captured is None:
        errors.append(f"headless capture of recovered scene failed: {result.error}")
        return False, {"recovery": replay.to_metrics()}, None
    capture_metrics = captured.to_metrics()
    capture_metrics["source_scene"] = "transcript_replay"
    capture_metrics["recovery"] = replay.to_metrics()
    return True, capture_metrics, captured.blender_version


@asynccontextmanager
async def _default_session_factory(config: Config, mcp_port: int | None = None):
    async with BlenderSession(config.mcp_command, port=mcp_port) as session:
        yield session



def _provider_key_slot(provider) -> dict | None:
    """The runner key slot a console tagged on the provider ({"id", "name"}),
    recorded as metrics provider_key; None for CLI runs and older consoles."""
    slot = getattr(provider, "key_slot", None)
    return dict(slot) if isinstance(slot, dict) else None

async def run_once(task: Task, contestant: Contestant, config: Config,
                   provider: Provider, rep: int = 1, mode: str = "full",
                   blender_cls=BlenderInstance,
                   session_factory=None,
                   orbit_generator=render_orbit_video,
                   glb_optimizer=None,
                   control: RunControl | None = None,
                   scene_replayer=replay_scene,
                   headless_capturer=capture_headless,
                   upstream_run_id: str | None = None,
                   defer_post_steps: bool = False,
                   crash_watch_factory=None,
                   resume: ResumeContext | None = None) -> Path:
    """``upstream_run_id`` pins a chained task's start scene to one upstream run.

    ``resume`` (resume.prepare_resume) continues a budget-exhausted run instead of starting one:
    the saved scene.blend is reopened by the same launch path, the conversation is rebuilt from
    the transcript, the loop runs on the remaining budget, and the session is merged into the
    run's metrics. A resume that never reached the model loop leaves the run untouched and raises
    ResumeNotStarted.

    ``defer_post_steps`` (the runner console) skips the orbit video and GLB optimization here; the caller queues them as child jobs from
    ``deferred_post_jobs`` once metrics.json is written. The CLI keeps them inline."""
    validate_mode(mode)
    if mode not in ("full", "3d"):
        raise ValueError(f"run_once handles full/3d, not {mode!r}")
    if mode == "3d":
        instructions = RAW3D_INSTRUCTIONS
        harness_prompt_version = RAW3D_PROMPT_VERSION
    else:
        instructions = RAW_INSTRUCTIONS
        harness_prompt_version = RAW_PROMPT_VERSION
    neutral_capture = mode == "3d"
    # A resumed run's chained upstream result was needed to start it, not to continue it.
    refusal = run_refusal(task, contestant, mode, config.tasks_root,
                          None if resume else config.runs_root, source_run_id=upstream_run_id)
    if refusal:
        raise ValueError(refusal)  # before any run dir or Blender exists
    prepared_inputs = None
    session_factory = session_factory or _default_session_factory
    run_id = resume.run_id if resume else make_run_id(task.id, contestant.slug, rep, datetime.now())
    run_dir = RunDir(config.runs_root, run_id)
    _wire_stream_progress(provider, run_dir)
    transcript = TranscriptWriter(run_dir.transcript_path,
                                  media_dir=run_dir.screenshots_dir)
    started = time.monotonic()
    started_at = datetime.now(timezone.utc).isoformat()

    status, done, errors = "env_error", False, []
    run_result = None
    setup_failure = None
    crashed = False
    recovered = False
    save_failed = False  # a FINISH session whose scene could not be saved (it is undone, never replayed)
    capture_metrics: dict = {}
    # Environment provenance (web-launch-020), filled in as the run proceeds.
    blender_version = None
    mcp_addon_version = None
    mcp_server_version = None
    shared_prompt = None
    category_prompt = None
    control = control or RunControl()

    blender = None
    terminator = None
    try:
        if resume:
            # The conversation already carries the run's own system prompt and inputs; its
            # metrics keep the prompt versions it ran under.
            system_prompt = resume.state.messages[0]["content"]
            start_blend = resume.scene
        else:
            shared_prompt = load_system_prompt(config.tasks_root)
            category_prompt = load_category_system_prompt(
                config.tasks_root, task.category)
            system_prompt = compose_system_prompt(
                shared_prompt, instructions, category_prompt)
            prepared_inputs = prepare_inputs(
                task, config.tasks_root, run_dir.path,
                runs_root=config.runs_root, slug=contestant.slug,
                upstream_run_id=upstream_run_id)
            start_blend = prepared_inputs.start_blend_copy  # run-dir copy, never the shared original
        mcp_port = pick_mcp_port()
        if session_factory is _default_session_factory:
            session_factory = functools.partial(
                _default_session_factory, mcp_port=mcp_port)
        blender = blender_cls(config.blender_exe, port=mcp_port)
        terminator = blender.kill
        pending_stop = control.bind_terminator(terminator)
        if pending_stop:
            await control.terminate()
            status, message = _stopped_status(control)
            errors.append(message)
        else:
            blender.launch(blend_file=start_blend)
            control.bind_health((crash_watch_factory or CrashWatch)(blender))
            ready = await asyncio.to_thread(
                blender.wait_ready, config.launch_timeout_s)
            if not ready:
                if control.stopped:
                    status, message = _stopped_status(control)
                    errors.append(message)
                else:
                    errors.append("Blender/MCP addon did not become ready")
            else:
                session_context = session_factory(config)
                mcp = await session_context.__aenter__()
                exit_args = (None, None, None)
                try:
                # MCP-layer provenance: the addon this harness bootstraps into
                # Blender, and the version the MCP server self-reports.
                    mcp_addon_version = vendored_addon_version()
                    mcp_server_version = getattr(mcp, "server_version", None)
                    runner = RawRunner(
                        provider, vision=contestant.vision,
                        tool_call_timeout_s=config.tool_call_timeout_s,
                        system_prompt=system_prompt)
                    if resume:
                        budget = Budget(
                            tool_calls=resume.remaining.tool_calls,
                            wall_clock_s=resume.remaining.wall_clock_s)
                        run_result = await runner.run(
                            task.prompt_for_mode(mode), mcp, budget, transcript,
                            control=control, resume=resume.state)
                    else:
                        budget = Budget(
                            tool_calls=task.budget_tool_calls,
                            wall_clock_s=task.budget_wall_clock_min * 60)
                        run_result = await runner.run(
                            task.prompt_for_mode(mode), mcp, budget, transcript,
                            control=control,
                            user_content=user_content(
                                task.prompt_for_mode(mode), prepared_inputs))
                    status = (
                        "ok" if run_result.status == "budget_exhausted"
                        else run_result.status)
                    done = run_result.done_declared
                    errors.extend(run_result.errors)
                    # A crashed FINISH session is rolled back rather than rebuilt by replay: no scene of it
                    # was saved, and the run's scene must keep matching the conversation that continues it.
                    crashed = (status == "crash"
                               and control.reason == BLENDER_CRASH and not resume)
                    # A FINISH session builds its scene and outputs in the attempt's staging dir; only a session
                    # that made a tool call has anything to save.
                    work = resume.attempt.staging if resume else run_dir
                    can_save = (status in SALVAGEABLE_STATUSES
                                and not (resume and run_result.tool_calls < 1))
                    if can_save:
                        save_path = str(work.blend_path).replace("\\", "/")
                        try:
                            await call_with_watchdog(
                                lambda: mcp.call_tool(
                                    "execute_blender_code", {
                                        "code": (
                                            "import bpy; "
                                            "bpy.ops.wm.save_as_mainfile("
                                            f"filepath=r'{save_path}')")
                                    }),
                                timeout_s=config.tool_call_timeout_s,
                                control=control,
                            )
                        except RunCancelled:
                            status = "cancelled"
                            errors.append("run cancelled by operator")
                        except asyncio.TimeoutError:
                            status = "hang"
                            errors.append("blend save timed out")
                        except BlenderCrashed as exc:
                            status, crashed = "crash", True
                            errors.append(
                                f"Blender crashed during blend save: {exc.detail}")
                        except Exception as exc:
                            errors.append(f"blend save failed: {exc}")

                    recovery_start = resume.start_blend if resume else start_blend
                    if crashed:
                        # The watchdog saw Blender die mid-run: there is no live
                        # scene to save, so rebuild it from the transcript.
                        recovered, recovery_metrics, recovered_version = (
                            await asyncio.to_thread(
                                _recover_crashed_scene, run_dir, config,
                                task, recovery_start, errors,
                                scene_replayer, headless_capturer))
                        if recovered:
                            capture_metrics = recovery_metrics
                            blender_version = recovered_version
                    elif can_save and status in SALVAGEABLE_STATUSES:
                        save_err = verify_output(
                            work.blend_path, "scene.blend")
                        if save_err and resume:
                            errors.append(save_err)
                            save_failed = True  # the attempt is undone; a replayed scene would not match the run
                        elif save_err:
                            errors.append(save_err)
                            # Blender died (or can't save): rebuild the scene
                            # from the transcript and capture it headless.
                            recovered, recovery_metrics, recovered_version = (
                                await asyncio.to_thread(
                                    _recover_crashed_scene, run_dir, config,
                                    task, recovery_start, errors,
                                    scene_replayer, headless_capturer))
                            if recovered:
                                capture_metrics = recovery_metrics
                                blender_version = recovered_version
                    if (can_save and status in SALVAGEABLE_STATUSES
                            and not recovered and not save_failed):
                        capture_timeout = capture_mod.capture_timeout_s(
                            config.capture, task,
                            max(config.tool_call_timeout_s,
                                task.budget_wall_clock_min * 60))
                        supervised_mcp = _SupervisedMCP(
                            mcp, control, capture_timeout)
                        try:
                            capture_result = await capture_mod.run(
                                supervised_mcp, work, config.capture, task,
                                neutral_capture=neutral_capture)
                        except RunCancelled:
                            status = "cancelled"
                            errors.append("run cancelled by operator")
                        except asyncio.TimeoutError:
                            status = "hang"
                            errors.append("capture timed out")
                        except BlenderCrashed as exc:
                            status = "crash"
                            errors.append(
                                f"Blender crashed during capture: {exc.detail}")
                        else:
                            capture_metrics = capture_result.to_metrics()
                            blender_version = capture_result.blender_version
                except BaseException:
                    exit_args = sys.exc_info()
                    raise
                finally:
                    await _bounded_session_exit(
                        session_context, exit_args, errors, control)
    except ProviderError as exc:
        status = "model_error"
        errors.append(str(exc))
    except McpStartupError as exc:
        # The MCP server never came up, so no model call was made. This is the
        # runner's fault, not the task's: its own status, and the server's
        # stderr kept for whoever has to fix the runner.
        status = SETUP_FAILED
        errors.append(str(exc))
        if exc.stderr_tail:
            errors.append("MCP server stderr (tail): " + exc.stderr_tail)
        setup_failure = {"stage": "mcp_start", "headline": exc.headline,
                         "stderr_tail": exc.stderr_tail}
    except Exception as exc:  # unexpected harness/Blender failure
        status = "crash"
        errors.append(f"{type(exc).__name__}: {exc}")
    finally:
        if blender is not None:
            cleanup_ok = await control.terminate()
            if cleanup_ok is False and not any(
                    "Blender cleanup failed" in error for error in errors):
                detail = (
                    f": {control.cleanup_error}"
                    if control.cleanup_error else
                    ": process or MCP port still active"
                )
                errors.append("Blender cleanup failed" + detail)
        if terminator is not None:
            control.unbind_terminator(terminator)
        transcript.close()

    scene_changed = True  # a fresh run always has a new scene
    if resume:
        scene_changed = _settle_resume_attempt(resume, run_result, status, errors, setup_failure,
                                               save_failed, _provider_key_slot(provider))

    # Presentation post-processing must not inflate the evaluator's duration or
    # finished timestamp, and never changes its authoritative status/errors.
    evaluation_duration_s = round(time.monotonic() - started, 1)
    evaluation_finished_at = datetime.now(timezone.utc).isoformat()
    scene_recovered = crashed and recovered
    if (status in SALVAGEABLE_STATUSES or scene_recovered) and scene_changed:
        capture_metrics = dict(capture_metrics)
        if defer_post_steps:
            if not config.capture.orbit_enabled:
                capture_metrics["orbit"] = {"status": "disabled"}
        else:
            capture_metrics["orbit"] = _orbit_metrics(
                run_dir.path, config.capture, config.blender_exe,
                neutral_lighting=(mode == "3d"),
                final_frame=task.anim_frames if task.has_animation else None,
                orbit_generator=orbit_generator)
        # Blocking Blender subprocesses (up to minutes): off the event loop so
        # the console UI, queue and cancel stay responsive.
        views_payload = await asyncio.to_thread(
            views_mod.views_metrics, run_dir.path, config, task)
        if views_payload is not None:
            capture_metrics["views"] = views_payload

    metrics = build_metrics(
        run_id=run_id, task=task.id, suite=task.suite,
        prompt_version=task.prompt_version,
        prompt_blocks=[{"id": block_id, "version": version}
                       for block_id, version in task.prompt_blocks],
        system_prompt_id=shared_prompt.id if shared_prompt else None,
        system_prompt_version=shared_prompt.version if shared_prompt else None,
        category_system_prompt_id=(category_prompt.id
                                   if category_prompt else None),
        category_system_prompt_version=(category_prompt.version
                                        if category_prompt else None),
        harness_prompt_version=harness_prompt_version,
        slug=contestant.slug,
        model=contestant.model, harness=MODE_HARNESS[mode], mode=mode, rep=rep,
        provider_route=getattr(provider, "route", None),
        provider_backend=getattr(provider, "backend", None),
        provider_key=_provider_key_slot(provider),
        reasoning=contestant.reasoning, status=status, done_declared=done,
        tool_calls=run_result.tool_calls if run_result else None,
        turns=run_result.turns if run_result else None,
        tokens_in=run_result.tokens_in if run_result else None,
        tokens_out=run_result.tokens_out if run_result else None,
        cost_usd=run_result.cost_usd if run_result else None,
        failed_attempts_cost_usd=run_result.failed_attempts_cost_usd if run_result else None,
        cached_tokens=run_result.cached_tokens if run_result else None,
        caching_enabled=run_result.caching_enabled if run_result else None,
        duration_s=evaluation_duration_s,
        errors=errors,
        vision_used=contestant.vision,
        images_delivered=run_result.images_delivered if run_result else None,
        asset_providers=list(task.assets),
        capture=capture_metrics,
        blender_version=blender_version,
        started_at=started_at,
        finished_at=evaluation_finished_at,
        mcp_addon_version=mcp_addon_version,
        mcp_server_version=mcp_server_version,
        inputs=prepared_inputs.provenance() if prepared_inputs else None,
        variant=variant_metrics(task, prepared_inputs),
        setup_failure=setup_failure,
        model_time_s=run_result.loop_s if run_result else None,
        stop_reason=run_result.stop_reason if run_result else "error",
        budget={"wall_clock_min": task.budget_wall_clock_min, "tool_calls": task.budget_tool_calls},
    )
    if resume:
        # The attempt committed (see _settle_resume_attempt). A provider error after the session's work was
        # saved and captured leaves the run as it was, finishable from its last call.
        soft = run_result.status if run_result.status in SOFT_FAILURE_STATUSES else None
        metrics = merge_resume_metrics(resume, metrics, loop_s=run_result.loop_s, soft_failure=soft,
                                       scene_changed=scene_changed)
        if soft:
            mark_finishable_again(run_dir.path, soft)
    write_metrics(run_dir.metrics_path, metrics)
    if resume:
        resume.attempt.commit()
    if not defer_post_steps and scene_changed:
        await _optimize_after_metrics(
            run_dir.path, status, glb_optimizer, scene_recovered=scene_recovered,
            glb_wanted=outputs_for(task).glb)
    return run_dir.path


def _settle_resume_attempt(resume: ResumeContext, run_result, status: str, errors: list, setup_failure,
                           save_failed: bool, provider_key) -> bool:
    """Decide a FINISH attempt once its Blender session is gone; True when the scene changed.

    It commits (the staged scene and outputs replace the run's) only when the loop made at least one tool
    call and the scene was saved and captured. A model that simply answers without touching the scene
    (done, or out of time) commits with the scene and outputs as they were. Every other ending undoes the
    attempt exactly (resume.restore_attempt) and raises."""
    attempt = resume.attempt
    if run_result is None:
        # The loop never produced a result. If it never wrote to the transcript nothing ran at all.
        if _file_size(resume.run_path / "transcript.jsonl") <= resume.transcript_size_before:
            attempt.abort("not_started")
            raise ResumeNotStarted(status, errors, setup_failure)
        outcome = status if status in ROLLBACK_OUTCOMES else "crash"
        attempt.abort(outcome, errors, {}, provider_key)
        raise ResumeAttemptFailed(outcome, errors)
    if run_result.tool_calls >= 1 and status in SALVAGEABLE_STATUSES and not save_failed:
        attempt.swap_in()
        return True
    if run_result.tool_calls == 0 and run_result.status in ("ok", "budget_exhausted"):
        return False
    if run_result.status in ROLLBACK_OUTCOMES or run_result.status == "model_error":
        outcome = run_result.status
    elif status in ROLLBACK_OUTCOMES:
        outcome = status  # the capture was cancelled, hung or crashed after a good loop
    elif save_failed:
        outcome = "save_failed"
    else:
        outcome = "no_progress"  # it made no tool call: nothing to keep
    stats = {"cost_usd": run_result.cost_usd, "tool_calls": run_result.tool_calls, "turns": run_result.turns,
             "tokens_in": run_result.tokens_in, "tokens_out": run_result.tokens_out, "loop_s": run_result.loop_s}
    attempt.abort(outcome, errors, stats, provider_key)
    raise ResumeAttemptFailed(outcome, errors)


ROLLBACK_OUTCOMES = ("cancelled", "hang", "crash")


def _file_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


async def resume_run(run_path: Path, task: Task, contestant: Contestant, config: Config,
                     provider: Provider, runner: str | None = None, **kwargs) -> Path:
    """Continue a budget-exhausted run on the rest of its budget (run_once's resume path).
    Raises resume.ResumeError when the run cannot be resumed, ResumeNotStarted when the
    session ended before the model loop began; other kwargs go to run_once."""
    ctx = prepare_resume(Path(run_path), task, contestant, runner=runner)
    ctx.attempt = ResumeAttempt(ctx)
    ctx.attempt.begin()  # from here the run is only changed through the attempt, which commits or is undone
    try:
        return await run_once(task, contestant, config, provider, rep=ctx.rep, mode=ctx.mode,
                              resume=ctx, **kwargs)
    except BaseException as exc:
        # Anything not settled by _settle_resume_attempt (a bug, a task cancel): undo the attempt.
        if ctx.attempt.open:
            stats = {} if _file_size(ctx.run_path / "transcript.jsonl") > ctx.transcript_size_before else None
            ctx.attempt.abort("crash", [f"{type(exc).__name__}: {exc}"], stats, _provider_key_slot(provider))
        raise


def oneshot_export_kwargs(task) -> dict:
    """The one-shot runner's GLB kwargs (outputs.outputs_for): export_collection for a
    glb-deliverable task, export_glb=False for a task that asks for no GLB. A run with no task
    keeps the legacy whole-scene GLB and passes nothing."""
    outputs = outputs_for(task)
    if outputs.export_collection:
        return {"export_collection": outputs.export_collection}
    return {} if outputs.glb else {"export_glb": False}


async def run_once_oneshot(task: Task, contestant: Contestant, config: Config,
                           provider: Provider, rep: int = 1,
                           subprocess_runner=run_oneshot_subprocess,
                           orbit_generator=render_orbit_video,
                           glb_optimizer=None,
                           control: RunControl | None = None,
                           defer_post_steps: bool = False) -> Path:
    refusal = run_refusal(task, contestant, "oneshot", config.tasks_root)
    if refusal:
        raise ValueError(refusal)
    run_id = make_run_id(task.id, contestant.slug, rep, datetime.now())
    run_dir = RunDir(config.runs_root, run_id)
    _wire_stream_progress(provider, run_dir)
    transcript = TranscriptWriter(run_dir.transcript_path,
                                  media_dir=run_dir.screenshots_dir)
    started = time.monotonic()
    started_at = datetime.now(timezone.utc).isoformat()

    status, done, errors = "env_error", False, []
    gen = None
    capture_metrics: dict = {}
    # One-shot is headless with no MCP layer, so mcp_* stay null (honest — no
    # addon/server bridged this run). blender_version still comes from capture.
    blender_version = None
    shared_prompt = None
    category_prompt = None
    control = control or RunControl()
    # One-shot renders with the same engine as agentic capture (EEVEE by default)
    # so hero images are directly comparable in cross-mode voting. EEVEE renders
    # headless on Windows (blender -b provides a GL context); on Linux hosted
    # compute that lacks one, capture_bpy's guarded CYCLES branch is the fallback.
    capture_settings = config.capture

    try:
        shared_prompt = load_system_prompt(config.tasks_root)
        category_prompt = load_category_system_prompt(
            config.tasks_root, task.category)
        system_prompt = compose_system_prompt(
            shared_prompt, ONESHOT_INSTRUCTIONS, category_prompt)
        gen = await OneshotRunner(provider, system_prompt=system_prompt).generate(
            task.prompt, transcript)
        if gen.refused:
            # Nothing is executed from a declined completion, so there is no
            # scene to capture; the run is kept, flagged, and never votable.
            status = "refused"
            errors.extend(gen.errors)
        elif gen.script is None:
            status = "model_error"
            errors.extend(gen.errors)
        else:
            script_path = run_dir.path / "script.py"
            script_path.write_text(gen.script, encoding="utf-8")
            exec_out = await asyncio.to_thread(
                subprocess_runner,
                exe=config.blender_exe, exec_script=ONESHOT_EXEC,
                script_path=script_path, out_dir=run_dir.path,
                settings=capture_settings,
                timeout_s=task.budget_wall_clock_min * 60,
                log_path=run_dir.path / "blender_log.txt",
                control=control,
                **oneshot_export_kwargs(task))

            marker = run_dir.path / "oneshot_result.json"
            if exec_out.cancelled:
                status = "cancelled"
                errors.append("run cancelled by operator")
            elif exec_out.launch_error is not None:
                status = "env_error"
                errors.append(f"blender launch failed: {exec_out.launch_error}")
            elif exec_out.timed_out:
                status = "hang"
                errors.append("blender subprocess exceeded wall-clock budget")
            elif not marker.exists():
                status = "env_error"
                errors.append(
                    f"blender produced no result marker (returncode "
                    f"{exec_out.returncode})")
            else:
                data = json.loads(marker.read_text(encoding="utf-8"))
                status = "ok"
                done = data.get("script_error") is None
                if data.get("script_error"):
                    errors.append("script raised: "
                                  + str(data["script_error"])[:2000])
                save_err = verify_output(run_dir.blend_path, "scene.blend")
                if save_err:
                    errors.append(save_err)
                capture_result = capture_mod.collect_result(
                    run_dir, capture_settings, glb_wanted=outputs_for(task).glb)
                capture_metrics = capture_result.to_metrics()
                blender_version = capture_result.blender_version
    except ProviderError as exc:
        status = "model_error"
        errors.append(str(exc))
    except Exception as exc:
        status = "crash"
        errors.append(f"{type(exc).__name__}: {exc}")
    finally:
        transcript.event("status", status=status, done_declared=done)
        transcript.close()

    evaluation_duration_s = round(time.monotonic() - started, 1)
    evaluation_finished_at = datetime.now(timezone.utc).isoformat()
    if status == "ok":
        capture_metrics = dict(capture_metrics)
        if defer_post_steps:
            if not capture_settings.orbit_enabled:
                capture_metrics["orbit"] = {"status": "disabled"}
        else:
            # One-shot scenes are authored-lit, so orbit uses authored lighting.
            capture_metrics["orbit"] = _orbit_metrics(
                run_dir.path, capture_settings, config.blender_exe,
                neutral_lighting=False,
                final_frame=task.anim_frames if task.has_animation else None,
                orbit_generator=orbit_generator)
        # Blocking Blender subprocesses (up to minutes): off the event loop so
        # the console UI, queue and cancel stay responsive.
        views_payload = await asyncio.to_thread(
            views_mod.views_metrics, run_dir.path, config, task)
        if views_payload is not None:
            capture_metrics["views"] = views_payload

    metrics = build_metrics(
        run_id=run_id, task=task.id, suite=task.suite,
        prompt_version=task.prompt_version,
        prompt_blocks=[{"id": block_id, "version": version}
                       for block_id, version in task.prompt_blocks],
        system_prompt_id=shared_prompt.id if shared_prompt else None,
        system_prompt_version=shared_prompt.version if shared_prompt else None,
        category_system_prompt_id=(category_prompt.id
                                   if category_prompt else None),
        category_system_prompt_version=(category_prompt.version
                                        if category_prompt else None),
        harness_prompt_version=ONESHOT_PROMPT_VERSION,
        slug=contestant.slug,
        model=contestant.model, harness="oneshot", mode="oneshot", rep=rep,
        provider_route=getattr(provider, "route", None),
        provider_backend=getattr(provider, "backend", None),
        provider_key=_provider_key_slot(provider),
        reasoning=contestant.reasoning, status=status, done_declared=done,
        tool_calls=None, turns=None, images_delivered=None,
        tokens_in=gen.tokens_in if gen else None,
        tokens_out=gen.tokens_out if gen else None,
        cost_usd=gen.cost_usd if gen else None,
        failed_attempts_cost_usd=gen.failed_attempts_cost_usd if gen else None,
        duration_s=evaluation_duration_s,
        errors=errors, vision_used=False,
        asset_providers=list(task.assets), capture=capture_metrics,
        blender_version=blender_version,
        started_at=started_at,
        finished_at=evaluation_finished_at,
    )
    write_metrics(run_dir.metrics_path, metrics)
    if not defer_post_steps:
        await _optimize_after_metrics(run_dir.path, status, glb_optimizer,
                                      glb_wanted=outputs_for(task).glb)
    return run_dir.path
