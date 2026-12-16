# User intent: crash recovery — when Blender dies mid-run and scene.blend can't be saved, rebuild the scene from the transcript instead of losing the run.
"""Rebuild a run's scene.blend by replaying its recorded Blender scripts.

Only `execute_blender_code` mutates the scene; every call that reached Blender
is replayed in order onto the run's start blend (or the factory scene).
Fidelity is the share of calls whose replay outcome (ok/error) matches the
recorded one — unseeded randomness or UI-only scripts can make it imperfect,
so the result is labelled as a replay, never passed off as the live scene.
"""
import json
import os
import shutil
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from .blender.launcher import run_blender_background

REPLAY_EXEC = Path(__file__).resolve().parent / "blender" / "replay_exec.py"
# A call that crashes the replay too is dropped and the replay rerun, at most
# this many times — beyond that the transcript isn't a usable recipe.
MAX_CRASH_SKIPS = 3

# Results that prove the call never reached Blender (it was already dead).
_UNREACHED_MARKERS = ("Cannot connect to Blender",)
# Results where the transport broke mid-call: the script ran, at least partly.
_TRANSPORT_MARKERS = ("Socket error communicating with Blender",
                      "Connection closed", "timed out")


@dataclass
class ReplayResult:
    ok: bool
    calls: int = 0
    matched: int = 0
    error: str | None = None
    mismatches: list[dict] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)  # calls that crashed replay

    def to_metrics(self) -> dict:
        return {
            "source": "transcript_replay",
            "ok": self.ok,
            "calls_replayed": self.calls,
            "outcomes_matched": self.matched,
            "mismatches": self.mismatches[:20],
            "skipped_crashing_calls": self.skipped,
            "error": self.error,
        }


def _tool_error(text: str) -> bool:
    return text.startswith("Error executing tool")


def _recorded_status(text: str, is_error: bool) -> str:
    if _tool_error(text) and any(m in text for m in _TRANSPORT_MARKERS):
        return "transport"
    if is_error or _tool_error(text):
        return "error"
    try:
        return "error" if json.loads(text).get("status") == "error" else "ok"
    except (ValueError, AttributeError):
        return "ok"


def replayable_calls(transcript_path: Path) -> list[dict]:
    """Recorded execute_blender_code calls that reached Blender, in order."""
    calls, results = [], {}
    with open(transcript_path, encoding="utf-8") as fh:
        for line in fh:
            try:
                event = json.loads(line)
            except ValueError:
                continue  # a torn final line from a killed writer
            if event.get("type") == "tool_call" and \
                    event.get("name") == "execute_blender_code":
                args = event.get("arguments")
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except ValueError:
                        args = {}
                code = (args or {}).get("code")
                if isinstance(code, str):
                    calls.append({"id": event.get("id"), "code": code})
            elif event.get("type") == "tool_result":
                results[event.get("tool_call_id")] = event
    out = []
    for call in calls:
        result = results.get(call["id"])
        text = str(result.get("text") or "") if result else ""
        if _tool_error(text) and any(m in text for m in _UNREACHED_MARKERS):
            continue
        call["recorded"] = (
            _recorded_status(text, bool(result.get("is_error")))
            if result else "transport")
        out.append(call)
    return out


def replay_scene(run_path: Path, blender_exe: Path, start_blend: Path | None,
                 timeout_s: float = 900) -> ReplayResult:
    """Replay the run's transcript into run_path/scene.blend (atomic install)."""
    run_path = Path(run_path)
    try:
        calls = replayable_calls(run_path / "transcript.jsonl")
    except OSError as exc:
        return ReplayResult(False, error="transcript unreadable: %s" % exc)
    if not calls:
        return ReplayResult(False, error="no execute_blender_code calls to replay")

    stage = Path(tempfile.mkdtemp(prefix=".replay-", dir=run_path))
    try:
        calls_path = stage / "calls.json"
        calls_path.write_text(json.dumps(calls), encoding="utf-8")
        out_blend = stage / "scene.blend"
        report_path = stage / "report.json"
        progress_path = stage / "progress.txt"
        log_path = stage / "replay.log"
        skip_ids: list = []
        while True:
            progress_path.unlink(missing_ok=True)
            execution = run_blender_background(
                blender_exe, start_blend, REPLAY_EXEC,
                ["--calls", str(calls_path), "--out", str(out_blend),
                 "--report", str(report_path), "--progress", str(progress_path),
                 "--skip-ids", json.dumps(skip_ids)],
                timeout_s, log_path)
            if log_path.exists():
                shutil.copy2(log_path, run_path / "replay.log")
            if execution.launch_error:
                return ReplayResult(False, len(calls), error=(
                    "Blender launch failed: " + execution.launch_error))
            if execution.timed_out:
                return ReplayResult(False, len(calls), error="replay timed out")
            if report_path.is_file() and out_blend.is_file()                     and out_blend.stat().st_size > 0:
                break
            # Blender died mid-replay: drop the call it was running and retry.
            crashed = (progress_path.read_text(encoding="utf-8").strip()
                       if progress_path.is_file() else None)
            if not crashed or crashed in skip_ids                     or len(skip_ids) >= MAX_CRASH_SKIPS:
                return ReplayResult(
                    False, len(calls),
                    error="replay produced no scene (Blender exit %s, see "
                          "replay.log)" % execution.returncode)
            skip_ids.append(crashed)
        report = json.loads(report_path.read_text(encoding="utf-8"))
        mismatches = []
        for call, replayed in zip(calls, report.get("results", [])):
            if call["recorded"] == "transport":
                continue  # the crash call: its recorded outcome is unknown
            if call["recorded"] != replayed["status"]:
                mismatches.append({"id": call["id"], "recorded": call["recorded"],
                                   "replayed": replayed["status"],
                                   "error": replayed.get("error")})
        comparable = sum(1 for c in calls if c["recorded"] != "transport")
        os.replace(out_blend, run_path / "scene.blend")
        return ReplayResult(True, len(calls), comparable - len(mismatches),
                            mismatches=mismatches, skipped=skip_ids)
    except Exception as exc:
        return ReplayResult(False, len(calls), error="replay failed: %s" % exc)
    finally:
        shutil.rmtree(stage, ignore_errors=True)
