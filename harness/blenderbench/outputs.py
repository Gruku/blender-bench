"""User intent: ONE place that decides which outputs a run of a task gets (video / GLB / splat / later 4D splat),
so capture, post-steps, the splat chain, the console and the vote gate all follow what the task sets up instead
of each re-deriving it. Ruled 2026-11-30 (refining the 2026-11-28 splat-first rulings): GLB only where the task
asks for it (deliverable: glb); every task with a scene gets a splat; video wherever the task captures animation.
Ruled 2026-11-30: no run is baked (scene.preview.glb) any more -- a glb task is judged on its RAW export, which a bake
would hide (and it drops animation clips); the material-preview job stays runnable by hand as a legacy option.
"""
from __future__ import annotations

import json
from dataclasses import dataclass

# The collection a glb-deliverable task's game asset goes in (the task text asks for it); capture exports only it
# to scene.glb (blender/glb_export.py).
EXPORT_COLLECTION = "export"


@dataclass(frozen=True)
class TaskOutputs:
    """What a run of a task produces. Decided by outputs_for(); read it, never re-derive it from deliverable."""

    video: bool  # an authored animation is rendered to renders/animation.webm (capture: video / animated geonodes)
    glb: bool  # raw scene.glb (+ optimize-glb companions of it) -- only deliverable: glb tasks. No material-preview bake (legacy since 2026-11-30)
    export_collection: str | None  # the collection scene.glb holds; None = whole scene (only when glb is True)
    splat: bool  # a splat of the whole Blender scene (ground and context included), from scene.blend
    splat4d: bool = False  # HOOK: animated tasks get a 4D splat instead of a static one (spike/splat-4d-video);
    # True today only for animate variants, whose video is what is judged until the 4D job lands

    @property
    def gates_vote_on_splat(self) -> bool:
        """A run enters the vote pool only once its splat is done+ok. glb tasks are judged on their GLB and video
        tasks (capture: video, animated geonodes, animate variants) on their video, so the splat is an extra view
        for them and never gates voting (ruled 2026-12-02)."""
        return self.splat and not self.glb and not self.video


def outputs_for_run(run_path, tasks_root) -> TaskOutputs | None:
    """The outputs of an existing run's task, read from its metrics.json task id. None when the
    task cannot be resolved (callers then keep the legacy behaviour rather than skip a GLB job)."""
    from pathlib import Path
    from .task_variants import resolve_task
    try:
        task_id = str(json.loads((Path(run_path) / "metrics.json").read_text(encoding="utf-8"))["task"])
        return outputs_for(resolve_task(Path(tasks_root), task_id))
    except Exception:
        return None


def outputs_for(task) -> TaskOutputs:
    """The outputs of a run of `task`. A missing task (legacy callers, crash recovery without a task file) keeps
    the pre-2026-11-30 behaviour: a whole-scene GLB, no splat decision."""
    if task is None:
        return TaskOutputs(video=False, glb=True, export_collection=None, splat=False)
    if getattr(task, "variant", None):
        # Animate variant (task_variants): its video is the deliverable. No static splat (the source run's splat already
        # shows the still scene; a splat of an animated scene is one frame at 30-60 GPU-minutes) and no GLB (the
        # export collection is not re-exported with clips). The 4D splat job will read splat4d.
        return TaskOutputs(video=True, glb=False, export_collection=None, splat=False, splat4d=True)
    glb = getattr(task, "deliverable", "scene") == "glb"
    capture = getattr(task, "capture", "stills")
    video = capture == "video" or (capture == "geonodes" and bool(getattr(task, "has_animation", False)))
    return TaskOutputs(
        video=video,
        glb=glb,
        export_collection=EXPORT_COLLECTION if glb else None,
        splat=True,
        # splat4d=video and False  # flip when the 4D splat job lands: an animated task trains one instead of splat
    )
