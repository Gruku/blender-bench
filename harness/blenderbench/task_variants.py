"""Animate variants: any static task gets a generated animated version "<base>~animate".

User intent: "animate any non-animated task" without a hand-written -animate task per task. A variant is a chained task
(depends_on = its base) whose definition is synthesized from the base task plus one shared template
(tasks/_variants/animate.md) and an optional one-line hint in the base's frontmatter. It starts from a finished run of
the same contestant (task_chain), is its own vote pool (its id is its pool key) and is never written as a task file.
resolve_task is the one place every task-id lookup goes through, so a variant id works wherever a task id does.
"""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path

import yaml

from .modes import normalize_task_modes
from .tasks import (
    DEFAULT_WALL_CLOCK_MIN, Task, load_default_views_table, load_task, resolve_default_view,
)

VARIANT_SEP = "~"
VARIANT_KINDS = ("animate",)
TEMPLATES_DIRNAME = "_variants"
TITLE_SUFFIX = {"animate": " · animated"}
# Same shape as the web's TASK_ID_RE; `~` cannot appear in a task file id, so a variant id is unambiguous.
BASE_ID_RE = r"[a-z0-9][a-z0-9-]{1,40}"
_VARIANT_ID_RE = re.compile(rf"^({BASE_ID_RE})~([a-z]+)$")
_SLOT_RE = re.compile(r"\{(base_title|hint_line|frames|fps)\}")


def parse_variant_id(task_id: str) -> tuple[str, str] | None:
    """(base id, kind) of a well-formed variant id, else None (also for an unknown kind or a nested variant)."""
    match = _VARIANT_ID_RE.match(task_id or "")
    if not match or match.group(2) not in VARIANT_KINDS:
        return None
    return match.group(1), match.group(2)


def variant_id(base_id: str, kind: str = "animate") -> str:
    if kind not in VARIANT_KINDS:
        raise ValueError(f"unknown variant kind {kind!r} (known: {', '.join(VARIANT_KINDS)})")
    if not re.fullmatch(BASE_ID_RE, base_id or ""):
        raise ValueError(f"{base_id!r} is not a base task id")
    return f"{base_id}{VARIANT_SEP}{kind}"


def is_variant(task) -> bool:
    return bool(getattr(task, "variant", None))


@dataclass(frozen=True)
class VariantTemplate:
    kind: str
    version: str
    category: str
    skill: str | None
    capture: str
    modes: tuple[str, ...]
    anim_frames: int
    anim_fps: int
    budget_tool_calls: int
    budget_wall_clock_min: int
    body: str
    # sha256 prefix of the template file (line endings and outer whitespace normalised): what a run records so a later
    # edit that forgot to bump the version is noticed (variant_drift).
    content_hash: str = ""


def _hash(text: str) -> str:
    return hashlib.sha256(text.replace("\r\n", "\n").strip().encode("utf-8")).hexdigest()[:16]


def template_path(tasks_root: Path, kind: str = "animate") -> Path:
    return Path(tasks_root) / TEMPLATES_DIRNAME / f"{kind}.md"


def load_template(tasks_root: Path, kind: str = "animate") -> VariantTemplate:
    if kind not in VARIANT_KINDS:
        raise ValueError(f"unknown variant kind {kind!r} (known: {', '.join(VARIANT_KINDS)})")
    path = template_path(tasks_root, kind)
    raw = path.read_text(encoding="utf-8")
    parts = raw.split("\n---\n", 1)
    if len(parts) != 2:
        raise ValueError(f"{path}: missing '---' frontmatter separator")
    meta = yaml.safe_load(parts[0]) or {}
    if meta.get("kind", kind) != kind:
        raise ValueError(f"{path}: kind is {meta.get('kind')!r}, expected {kind!r}")
    animation = meta.get("animation") or {}
    budget = meta.get("budget") or {}
    return VariantTemplate(
        kind=kind,
        version=str(meta.get("template_version") or "v1"),
        category=str(meta["category"]),
        skill=str(meta["skill"]) if meta.get("skill") else None,
        capture=str(meta.get("capture", "video")),
        modes=normalize_task_modes(meta.get("modes") or ["full"]),
        anim_frames=int(animation.get("frames", 120)),
        anim_fps=int(animation.get("fps", 24)),
        budget_tool_calls=int(budget.get("tool_calls", 200)),
        budget_wall_clock_min=int(budget.get("wall_clock_min", DEFAULT_WALL_CLOCK_MIN)),
        body=parts[1].strip(),
        content_hash=_hash(raw),
    )


def variant_unavailable_reason(base: Task, kind: str = "animate") -> str | None:
    """Why `base` has no variant of `kind`, or None when it has one."""
    if kind not in VARIANT_KINDS:
        return f"unknown variant kind {kind!r}"
    if VARIANT_SEP in base.id or getattr(base, "variant", None):
        return f"'{base.id}' is itself a variant; a variant of a variant is not offered"
    if base.status not in ("active", "archived"):
        return f"task '{base.id}' is {base.status}; it has no animate variant"
    if base.capture == "video" or base.has_animation:
        return f"task '{base.id}' is already animated"
    if not base.animate_enabled:
        return f"task '{base.id}' opts out of an animate variant (animate: false)"
    return None


def has_variant(base: Task, kind: str = "animate") -> bool:
    return variant_unavailable_reason(base, kind) is None


def _fill(body: str, slots: dict[str, str]) -> str:
    """Fill {slot} placeholders; an empty slot on its own line leaves no extra blank lines behind."""
    text = _SLOT_RE.sub(lambda m: slots[m.group(1)], body)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def make_variant(base: Task, template: VariantTemplate, *, default_views: dict | None = None) -> Task:
    """The generated variant of `base`: one chained, agentic, video task built from the template."""
    reason = variant_unavailable_reason(base, template.kind)
    if reason:
        raise ValueError(reason)
    frames = base.animate_frames or template.anim_frames
    hint = base.animate_hint
    prompt = _fill(template.body, {
        "base_title": base.title,
        "hint_line": f"What should move: {hint}" if hint else "",
        "frames": str(frames),
        "fps": str(template.anim_fps),
    })
    return Task(
        id=variant_id(base.id, template.kind),
        title=base.title + TITLE_SUFFIX[template.kind],
        category=template.category,
        difficulty=base.difficulty,
        capture=template.capture,
        prompt=prompt,
        suite=base.suite,
        modes=template.modes,
        rigidity=base.rigidity,
        prompt_version=base.animate_prompt_version,
        prompt_breaking=base.animate_prompt_breaking,
        budget_tool_calls=template.budget_tool_calls,
        budget_wall_clock_min=template.budget_wall_clock_min,
        held_out=base.held_out,
        depends_on=base.id,
        skill=template.skill,
        anim_frames=frames,
        anim_fps=template.anim_fps,
        has_animation=True,
        status=base.status,  # an archived base gives an archived variant: history stays viewable, no new launches
        default_view=resolve_default_view(default_views or {}, template.capture, template.category),
        deliverable="scene",
        variant=template.kind,
        base_task=base.id,
        variant_template_version=template.version,
        variant_template_hash=template.content_hash or None,
        animate_hint=hint,
        animate_frames=base.animate_frames,
        animate_prompt_version=base.animate_prompt_version,
        animate_prompt_breaking=base.animate_prompt_breaking,
    )


def variant_metrics(task, prepared) -> dict | None:
    """The metrics.json `variant` block of a run of an animate variant: which run it animated and from which brief."""
    upstream = getattr(prepared, "upstream", None)
    if not getattr(task, "variant", None) or not upstream:
        return None
    return {
        "kind": task.variant,
        "base_task": task.base_task,
        "source_run_id": upstream["run_id"],
        "source_scene_sha256": prepared.start_blend_sha256,
        "source_finished_at": getattr(prepared, "upstream_finished_at", None),
        "template_version": task.variant_template_version,
        # What the brief was made from: the drift check compares these with the current template and composed prompt.
        "template_hash": task.variant_template_hash,
        "prompt_hash": _hash(task.prompt),
        "hint": task.animate_hint,
    }


def variant_drift(task, runs_root: Path) -> dict | None:
    """A warning when the variant's wording changed without a new prompt version, else None.

    The newest run of this variant recorded at the CURRENT prompt_version carries the template and composed-prompt hashes it
    was made with; if the template or the composed brief now hash differently, someone edited the wording (the template, a
    hint, a frame count or a title) without minting a version, so runs under one version would not share a brief. Runs
    from before hashes were recorded are not compared (no evidence either way)."""
    if not getattr(task, "variant", None):
        return None
    root = Path(runs_root)
    if not root.is_dir():
        return None
    for run_dir in sorted(root.glob(f"{task.id}__*"), reverse=True):
        try:
            metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        block = metrics.get("variant")
        if (metrics.get("task") != task.id or not isinstance(block, dict)
                or str(metrics.get("prompt_version") or "") != task.prompt_version
                or not (block.get("template_hash") or block.get("prompt_hash"))):
            continue
        now = {"template_hash": task.variant_template_hash, "prompt_hash": _hash(task.prompt)}
        changed = [name for name, value in now.items() if block.get(name) and value and block[name] != value]
        if not changed:
            return None
        what = "the shared template" if changed == ["template_hash"] else "the composed brief (hint, frames, title or template)"
        return {
            "run_id": run_dir.name, "prompt_version": task.prompt_version, "changed": changed,
            "message": f"{task.id}@{task.prompt_version}: {what} changed since run {run_dir.name} without a new prompt version; "
                       "save the change in Task Studio so it mints one, or its runs are not on the same brief",
        }
    return None


def resolve_task(tasks_root: Path, task_id: str) -> Task:
    """The task for an id: an authored task file, or the generated variant for `<base>~<kind>`.

    Raises FileNotFoundError for an unknown base and ValueError for a malformed or unavailable variant id.
    Every caller that used load_task(root / f"{id}.md") goes through here.
    """
    tasks_root = Path(tasks_root)
    if VARIANT_SEP not in task_id:
        return load_task(tasks_root / f"{task_id}.md")
    parsed = parse_variant_id(task_id)
    if parsed is None:
        raise ValueError(
            f"'{task_id}' is not a task id: a variant id is '<task>{VARIANT_SEP}<kind>' "
            f"with kind one of {', '.join(VARIANT_KINDS)}")
    base_id, kind = parsed
    base = load_task(tasks_root / f"{base_id}.md")
    return make_variant(base, load_template(tasks_root, kind),
                        default_views=load_default_views_table(tasks_root))


def list_tasks(tasks_root: Path, include_variants: bool = False, *, skip_invalid: bool = False) -> list[Task]:
    """Authored tasks in file-name order, each followed by its variant when `include_variants`.

    A task file that does not parse raises, unless `skip_invalid` (the console lists what it can)."""
    tasks_root = Path(tasks_root)
    template = None
    views = None
    out: list[Task] = []
    for path in sorted(tasks_root.glob("*.md")):
        if not re.fullmatch(BASE_ID_RE, path.stem):
            continue  # CONVENTIONS.md and other notes beside the task files
        try:
            task = load_task(path)
            variant = None
            if include_variants and has_variant(task):
                if template is None:
                    template = load_template(tasks_root)
                    views = load_default_views_table(tasks_root)
                variant = make_variant(task, template, default_views=views)
        except Exception:
            if not skip_invalid:
                raise
            continue
        out.append(task)
        if variant is not None:
            out.append(variant)
    return out
