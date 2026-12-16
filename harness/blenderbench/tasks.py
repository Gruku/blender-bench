import json
import re
from dataclasses import dataclass
from pathlib import Path

import yaml

from .modes import normalize_task_modes
from .task_inputs import mode_error
from .views import VIEW_NAMES


# The model's working time per run when a task sets no budget.wall_clock_min (user ruling 2026-11-30: 90, up from 30,
# after think-high Fable runs hit 30 minutes mid-build and never set a camera or lights).
DEFAULT_WALL_CLOCK_MIN = 90


@dataclass(frozen=True)
class Task:
    id: str
    title: str
    category: str
    difficulty: int
    capture: str
    prompt: str
    # Suite: which eval this task belongs to. The original set — open-ended
    # scene/asset/motion briefs judged on aesthetics — is "creative"; later
    # suites (e.g. production skills: retopology, texturing, rigging) sit
    # beside it and are rated separately.
    suite: str = "creative"
    # Supported run modes. Missing frontmatter defaults to full + oneshot;
    # omitted modes are N/A rather than merely not-yet-run.
    modes: tuple[str, ...] = ("full", "oneshot")
    # Rigidity: how prescriptive the prompt is. 1 = fully open-ended,
    # 5 = highly detailed/exact spec. Orthogonal to difficulty (complexity).
    rigidity: int = 3
    # Prompt version — bump (v1 → v2 …) whenever the prompt text is revised, so
    # runs stay comparable only within the same version. Recorded in metrics.
    # One version covers the base prompt AND the 3d variant: editing either bumps.
    prompt_version: str = "v1"
    # Judged BREAKING prompt versions (frontmatter `prompt_breaking: [v2]`): each listed
    # version is a breaking change vs the one before, splitting history into compatibility
    # epochs (apps/web/lib/promptCompat.ts is the same model). None = the task was never
    # judged (key absent); () = judged, nothing breaking. Optional: absence is tolerated.
    prompt_breaking: tuple[str, ...] | None = None
    # 3d-mode prompt override (same brief, presentation language removed).
    # None → 3d runs fall back to the base prompt.
    prompt_3d: str | None = None
    # Ordered (block id, block version) pairs composed into ``prompt``.
    prompt_blocks: tuple[tuple[str, str], ...] = ()
    budget_tool_calls: int = 50
    budget_wall_clock_min: int = DEFAULT_WALL_CLOCK_MIN
    assets: tuple[str, ...] = ()
    held_out: bool = False
    start_blend: str | None = None
    # Chained task: id of the task whose result (same contestant's latest
    # status-ok scene.blend) this task starts from. See task_chain.py.
    depends_on: str | None = None
    # Task Studio grouping: creative tasks carry `brief` (oneliner | spec | open),
    # production tasks carry `skill` (references | animation | nodes | hygiene).
    # Grouping only; nothing in the runners reads them.
    brief: str | None = None
    skill: str | None = None
    # Reference images / extra .blend inputs under tasks/_assets/<id>/, paths
    # relative to tasks_root. Authoring metadata; `assets` stays asset providers.
    references: tuple[str, ...] = ()
    # Animation params, used by capture: video/geonodes tasks.
    anim_frames: int = 120
    anim_fps: int = 24
    # Geonodes showcase: exposed group-input names the harness sweeps on camera.
    geonodes_params: tuple[str, ...] = ()
    # True only when the frontmatter explicitly declares an `animation:` block,
    # so capture can tell a real moving deliverable from the 120/24 defaults.
    has_animation: bool = False
    # Lifecycle: "active" (default) is offered everywhere; "archived" is retired
    # from new runs/pairings but its history stays viewable; "calibration" is a
    # hidden sanity set — never voted, still runnable by explicit id.
    status: str = "active"
    # Optional add-on capture views (ortho, wireframe, ...) rendered after normal capture.
    views: tuple[str, ...] = ()
    # Which view the web opens first: "2d" hero render or "3d" viewer. Resolved at
    # load: the task's explicit `default_view`, else tasks/_default_views.json.
    default_view: str = "3d"
    # What the task hands in: "scene" (a Blender scene; the web's AUTO view opens its splat when one is ready) or
    # "glb" (a game-ready exported GLB; AUTO opens the GLB 3D view). Presentation only: capture ignores it.
    deliverable: str = "scene"
    # Animate variant (task_variants.py): a generated task "<base>~animate" whose start scene is a run of its base.
    # `variant` is the kind ("animate") on a generated variant and None on authored tasks; `base_task` and
    # `variant_template_version` are set with it.
    variant: str | None = None
    base_task: str | None = None
    variant_template_version: str | None = None
    variant_template_hash: str | None = None  # content hash of the template the brief was made from (task_variants)
    # Authored in a BASE task's frontmatter and read by task_variants.make_variant (all optional):
    # `animate_hint` one line saying what should move, `animate_frames` overrides the template's length,
    # `animate_prompt_version` / `animate_prompt_breaking` are the VARIANT's own version and breaking list,
    # `animate: false` opts the task out of having a variant. A generated variant carries the hint it was built with.
    animate_hint: str | None = None
    animate_frames: int | None = None
    animate_prompt_version: str = "v1"
    animate_prompt_breaking: tuple[str, ...] | None = None
    animate_enabled: bool = True

    def prompt_for_mode(self, mode: str) -> str:
        """The contestant prompt for a run mode: 3d override when authored."""
        if mode == "3d" and self.prompt_3d is not None:
            return self.prompt_3d
        return self.prompt


TASK_STATUSES = ("active", "calibration", "archived")
DEFAULT_VIEWS = ("2d", "3d")
DELIVERABLES = ("scene", "glb")
DEFAULT_VIEWS_FILE = "_default_views.json"


def resolve_default_view(table: dict, capture: str, category: str,
                         declared: str | None = None) -> str:
    """Explicit declaration wins, then capture, then category, then the fallback.

    Mirrored by resolveDefaultView in apps/web/lib/tasksData.ts; both read the
    same tasks/_default_views.json and are pinned by the same fixtures.
    """
    if declared:
        return declared
    return (table.get("capture", {}).get(capture)
            or table.get("category", {}).get(category)
            or table.get("fallback", "3d"))


def load_default_views_table(tasks_root: Path) -> dict:
    """The shared table; a missing file means all-3d, a malformed one raises."""
    path = tasks_root / DEFAULT_VIEWS_FILE
    if not path.exists():
        return {}
    table = json.loads(path.read_text(encoding="utf-8"))
    values = [table.get("fallback", "3d"),
              *table.get("capture", {}).values(), *table.get("category", {}).values()]
    bad = [v for v in values if v not in DEFAULT_VIEWS]
    if bad:
        raise ValueError(f"{path}: values must be one of {', '.join(DEFAULT_VIEWS)}, got {bad!r}")
    return table

# Default capture mode per category; anything unlisted captures stills.
CAPTURE_BY_CATEGORY = {
    "animation": "video",
    "geonodes": "geonodes",
}


@dataclass(frozen=True)
class PromptBlock:
    id: str
    title: str
    version: str
    scope: str  # "selected" | "all"
    default_position: str  # "start" | "end"
    body: str


def _load_block(path: Path) -> PromptBlock:
    text = path.read_text(encoding="utf-8")
    parts = text.split("\n---\n", 1)
    if len(parts) != 2:
        raise ValueError(f"{path}: missing '---' frontmatter separator")
    meta = yaml.safe_load(parts[0])
    pos = meta.get("default_position", "start")
    if pos not in ("start", "end"):
        raise ValueError(f"{path}: default_position must be 'start' or 'end', got {pos!r}")
    scope = meta.get("scope", "selected")
    if scope not in ("selected", "all"):
        raise ValueError(f"{path}: scope must be 'selected' or 'all', got {scope!r}")
    return PromptBlock(
        id=meta["id"],
        title=meta.get("title", meta["id"]),
        version=str(meta.get("version", "v1")),
        scope=scope,
        default_position=pos,
        body=parts[1].strip(),
    )


def _parse_block_refs(raw) -> list[tuple[str, str | None]]:
    """`blocks:` header → [(block_id, position|None)]. Accepts a comma string or YAML list."""
    if not raw:
        return []
    items = [s.strip() for s in raw.split(",")] if isinstance(raw, str) else [str(s).strip() for s in raw]
    refs: list[tuple[str, str | None]] = []
    for item in items:
        if not item:
            continue
        if "@" in item:
            block_id, pos = item.split("@", 1)
            if pos not in ("start", "end"):
                raise ValueError(f"block ref {item!r}: position must be 'start' or 'end'")
            refs.append((block_id.strip(), pos))
        else:
            refs.append((item, None))
    return refs


def _compose_prompt(
    body: str, refs: list[tuple[str, str | None]], blocks_dir: Path
) -> tuple[str, tuple[tuple[str, str], ...]]:
    """Compose global + selected blocks and return prompt plus version audit.

    Composition mirrors apps/web (start blocks alphabetical, body, end blocks
    alphabetical). Blocks with ``scope: all`` apply to every task. An explicit
    task ref de-duplicates a global block and may override its position.

    Unlike the website (which renders a warning), an unknown block here RAISES —
    a run must never execute with a silently altered prompt.
    """
    available: dict[str, PromptBlock] = {}
    if blocks_dir.is_dir():
        for block_path in sorted(blocks_dir.glob("*.md")):
            block = _load_block(block_path)
            available[block.id] = block

    enabled: dict[str, tuple[PromptBlock, str]] = {
        block.id: (block, block.default_position)
        for block in available.values()
        if block.scope == "all"
    }
    for block_id, pos in refs:
        block = available.get(block_id)
        if block is None:
            block_path = blocks_dir / f"{block_id}.md"
            raise ValueError(f"unknown prompt block {block_id!r} (expected {block_path})")
        enabled[block_id] = (block, pos or block.default_position)

    starts = sorted(
        (block for block, pos in enabled.values() if pos == "start"),
        key=lambda b: b.id,
    )
    ends = sorted(
        (block for block, pos in enabled.values() if pos == "end"),
        key=lambda b: b.id,
    )
    segments = [b.body for b in starts] + [body] + [b.body for b in ends]
    audit = tuple((b.id, b.version) for b in starts + ends)
    return "\n\n".join(s for s in segments if s), audit


def _parse_views(path: Path, raw) -> tuple[str, ...]:
    if not raw:
        return ()
    items = ([s.strip() for s in raw.split(",")] if isinstance(raw, str)
             else [str(s).strip() for s in raw])
    names = tuple(dict.fromkeys(i for i in items if i))
    unknown = [n for n in names if n not in VIEW_NAMES]
    if unknown:
        raise ValueError(
            f"{path}: unknown view(s) {', '.join(map(repr, unknown))} "
            f"(expected: {', '.join(VIEW_NAMES)})")
    return names


_VERSION_RE = re.compile(r"^v([1-9]\d*)$")


def _version_number(version: object) -> int | None:
    match = _VERSION_RE.match(str(version).strip()) if version is not None else None
    return int(match.group(1)) if match else None


def _parse_prompt_breaking(meta: dict, key: str = "prompt_breaking") -> tuple[str, ...] | None:
    """Tolerant parse: key absent -> None (unjudged); present -> sorted unique valid `vN`."""
    if key not in meta:
        return None
    raw = meta[key]
    if isinstance(raw, str):
        raw = [part for part in raw.strip("[] ").split(",")]
    elif not isinstance(raw, (list, tuple)):
        raw = []
    numbers = {n for item in raw if (n := _version_number(item)) is not None}
    return tuple(f"v{n}" for n in sorted(numbers))


def prompt_epoch(breaking: tuple[str, ...], version: object) -> int:
    """Number of breaking versions <= `version`; unknown/unparseable versions are epoch 0."""
    number = _version_number(version)
    if number is None:
        return 0
    return sum(1 for item in breaking if (_version_number(item) or 0) <= number)


def prompts_compatible(breaking: tuple[str, ...] | None, ran: object, current: object) -> bool:
    """Run on `ran` still counts as current for `current`: identical, or (task judged) same epoch.

    An unjudged task (breaking is None) keeps strict version equality so its older runs
    stay stale and get re-queued; only an explicit prompt_breaking key enables epochs.
    """
    if ran == current:
        return True
    return breaking is not None and prompt_epoch(breaking, ran) == prompt_epoch(breaking, current)


def load_task(path: Path) -> Task:
    text = path.read_text(encoding="utf-8")
    parts = text.split("\n---\n", 1)
    if len(parts) != 2:
        raise ValueError(f"{path}: missing '---' frontmatter separator")
    meta = yaml.safe_load(parts[0])
    budget = meta.get("budget") or {}
    animation = meta.get("animation") or {}
    geonodes = meta.get("geonodes") or {}
    category = meta["category"]
    body = parts[1]
    # An empty `status:` parses to None; treat it as absent (active).
    status = str(meta.get("status") or "active")
    if status not in TASK_STATUSES:
        raise ValueError(
            f"{path}: status must be one of {', '.join(TASK_STATUSES)}, got {status!r}")
    declared = str(meta["default_view"]).strip().lower() if meta.get("default_view") else None
    if declared and declared not in DEFAULT_VIEWS:
        raise ValueError(
            f"{path}: default_view must be one of {', '.join(DEFAULT_VIEWS)}, got {declared!r}")
    deliverable = str(meta["deliverable"]).split("#")[0].strip().lower() if meta.get("deliverable") else "scene"
    if deliverable not in DELIVERABLES:
        raise ValueError(
            f"{path}: deliverable must be one of {', '.join(DELIVERABLES)}, got {deliverable!r}")
    refs = _parse_block_refs(meta.get("blocks"))
    task_modes = normalize_task_modes(meta.get("modes"))
    depends_on = str(meta["depends_on"]).strip() if meta.get("depends_on") else None
    if depends_on and meta.get("start_blend"):
        raise ValueError(
            f"{path}: declares both start_blend and depends_on; a chained task "
            "starts from its upstream result, not a fixed scene")
    if depends_on == meta.get("id"):
        raise ValueError(f"{path}: a task cannot depend on itself")
    if meta.get("modes") is None and (meta.get("references") or meta.get("start_blend")
                                      or depends_on):
        task_modes = ("full",)  # supplied inputs are agentic-only (task_inputs)
    # Optional 3d-mode prompt variant after a line that is exactly `--- 3d ---`.
    # Both bodies compose with the same blocks so envelopes stay identical.
    # Tolerate surrounding spaces/tabs on the marker line — the web parser
    # trims before comparing, and the two must split identically.
    body_parts = re.split(
        r"^[ \t]*--- 3d ---[ \t]*$", body, maxsplit=1, flags=re.MULTILINE)
    prompt = body_parts[0].strip()
    prompt, prompt_blocks = _compose_prompt(prompt, refs, path.parent / "_blocks")
    prompt_3d = None
    if len(body_parts) == 2:
        if "3d" not in task_modes:
            raise ValueError(
                f"{path}: has a '--- 3d ---' prompt section but does not list "
                "'3d' in its modes")
        raw_3d = body_parts[1].strip()
        if not raw_3d:
            raise ValueError(f"{path}: '--- 3d ---' prompt section is empty")
        prompt_3d, _ = _compose_prompt(raw_3d, refs, path.parent / "_blocks")
    task = Task(
        id=meta["id"],
        title=meta["title"],
        category=category,
        difficulty=int(meta["difficulty"]),
        capture=meta.get("capture", CAPTURE_BY_CATEGORY.get(category, "stills")),
        suite=str(meta.get("suite", "creative")),
        modes=task_modes,
        prompt=prompt,
        rigidity=int(meta.get("rigidity", 3)),
        prompt_version=str(meta.get("prompt_version", "v1")),
        prompt_breaking=_parse_prompt_breaking(meta),
        prompt_3d=prompt_3d,
        prompt_blocks=prompt_blocks,
        budget_tool_calls=int(budget.get("tool_calls", 50)),
        budget_wall_clock_min=int(budget.get("wall_clock_min", DEFAULT_WALL_CLOCK_MIN)),
        assets=tuple(meta.get("assets") or ()),
        held_out=bool(meta.get("held_out", False)),
        start_blend=meta.get("start_blend"),
        depends_on=depends_on,
        brief=str(meta["brief"]) if meta.get("brief") else None,
        skill=str(meta["skill"]) if meta.get("skill") else None,
        references=tuple(
            str(x) for x in (
                [meta["references"]] if isinstance(meta.get("references"), str)
                else (meta.get("references") or ())
            )
        ),
        anim_frames=int(animation.get("frames", 120)),
        anim_fps=int(animation.get("fps", 24)),
        geonodes_params=tuple(str(x) for x in (geonodes.get("params") or ())),
        has_animation="animation" in meta,
        status=status,
        deliverable=deliverable,
        animate_hint=(str(meta["animate_hint"]).strip() or None) if meta.get("animate_hint") else None,
        animate_frames=int(meta["animate_frames"]) if meta.get("animate_frames") else None,
        animate_prompt_version=str(meta.get("animate_prompt_version") or "v1"),
        animate_prompt_breaking=_parse_prompt_breaking(meta, "animate_prompt_breaking"),
        animate_enabled=meta.get("animate") is not False,
        views=_parse_views(path, meta.get("views")),
        default_view=resolve_default_view(
            load_default_views_table(path.parent),
            meta.get("capture", CAPTURE_BY_CATEGORY.get(category, "stills")),
            category, declared),
    )
    err = mode_error(task)
    if err:
        raise ValueError(f"{path}: {err}")
    return task
