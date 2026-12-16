"""Chained tasks: a task that starts from the contestant's own result for another task.

User intent: some tasks are steps of one pipeline (build the robotic arm, then
animate that same arm). A dependent task declares `depends_on: <task-id>`; its
run opens the same contestant's latest finished scene for the upstream task,
so the later step is judged on the model's own earlier work. The upstream run
is recorded so the result stays attributable.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

SCENE_NAME = "scene.blend"


@dataclass(frozen=True)
class UpstreamRun:
    task: str
    run_id: str
    blend: Path
    prompt_version: str | None
    mode: str | None
    finished_at: str


PREFERRED_MODE = "full"  # chained tasks are agentic; prefer an agentic upstream


def _hero_blank(run_dir: Path) -> bool:
    from .capture import run_hero_is_blank  # lazy: keep this module import-light
    return run_hero_is_blank(run_dir)


def find_upstream_run(runs_root: Path, task_id: str, slug: str,
                      run_id: str | None = None) -> UpstreamRun | None:
    """The upstream result a chained run of ``slug`` starts from, or None.

    A status-ok run of ``task_id`` by ``slug`` that saved a non-empty scene
    and did not render blank. ``run_id`` pins one run (the upstream job of the
    same batch); otherwise a full-mode run is preferred, then the newest.
    Archived runs live under ``runs/_archive`` and are never chosen.
    """
    if not runs_root.is_dir():
        return None
    best: UpstreamRun | None = None
    for run_dir in runs_root.iterdir():
        if not run_dir.is_dir() or run_dir.name.startswith(("_", ".")):
            continue
        if run_id is not None and run_dir.name != run_id:
            continue
        try:
            metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if (not isinstance(metrics, dict) or metrics.get("task") != task_id
                or metrics.get("slug") != slug or metrics.get("status") != "ok"):
            continue
        blend = run_dir / SCENE_NAME
        try:
            if blend.stat().st_size == 0:
                continue
        except OSError:
            continue
        if _hero_blank(run_dir):
            continue
        finished = str(metrics.get("finished_at") or metrics.get("started_at") or "")
        rank = (metrics.get("mode") == PREFERRED_MODE, finished, run_dir.name)
        if best is None or rank > (best.mode == PREFERRED_MODE, best.finished_at,
                                   best.run_id):
            best = UpstreamRun(task_id, run_dir.name, blend,
                               metrics.get("prompt_version"), metrics.get("mode"),
                               finished)
    return best


def source_run_problem(runs_root: Path, run_id: str, task_id: str, slug: str) -> str | None:
    """Why the pinned run `run_id` cannot be the start scene of a chained run of `slug` (an animate variant's
    source run), or None when it can. Mirrors find_upstream_run's checks, one reason at a time."""
    run_dir = runs_root / run_id
    if not run_dir.is_dir() or run_id.startswith(("_", ".")) or run_dir.parent != runs_root:
        if (runs_root / "_archive" / run_id).is_dir():
            return f"run {run_id} is archived; an archived run cannot be animated"
        return f"run {run_id} was not found on this runner"
    try:
        metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return f"run {run_id} has no readable metrics.json"
    if not isinstance(metrics, dict):
        return f"run {run_id} has no readable metrics.json"
    if metrics.get("task") != task_id:
        return f"run {run_id} is a run of '{metrics.get('task')}', not of '{task_id}'"
    if metrics.get("slug") != slug:
        return (f"run {run_id} was made by '{metrics.get('slug')}', not '{slug}'; "
                "the model that built the scene is the one that animates it")
    if metrics.get("status") != "ok":
        return f"run {run_id} ended with status '{metrics.get('status')}', not ok"
    try:
        has_scene = (run_dir / SCENE_NAME).stat().st_size > 0
    except OSError:
        has_scene = False
    if not has_scene:
        return f"run {run_id} saved no scene.blend"
    if _hero_blank(run_dir):
        return f"run {run_id} rendered a blank hero image"
    return None


def missing_upstream_error(task, slug: str, run_id: str | None = None) -> str:
    if run_id is not None:
        return (f"task '{task.id}' was queued to build on run {run_id}, which "
                "is not a status-ok run with a saved, non-blank scene")
    return (f"task '{task.id}' builds on the contestant's own result for task "
            f"'{task.depends_on}', but '{slug}' has no status-ok "
            f"'{task.depends_on}' run with a saved, non-blank scene; run "
            f"'{task.depends_on}' for this contestant first")
