"""Run modes — the judging dimension of a benchmark run.

A mode is orthogonal to contestant identity (model + reasoning only). ``full``
and ``3d`` use the agentic ``raw`` mechanism; ``oneshot`` uses the headless
single-script mechanism. Metrics keep both dimensions for compatibility.
"""

MODES: tuple[str, ...] = ("full", "oneshot", "3d")
DEFAULT_TASK_MODES: tuple[str, ...] = ("full", "oneshot")
MODE_HARNESS: dict[str, str] = {
    "full": "raw",
    "3d": "raw",
    "oneshot": "oneshot",
}


def validate_mode(mode: str) -> str:
    if mode not in MODES:
        raise ValueError(
            f"unknown run mode {mode!r}; expected one of {', '.join(MODES)}"
        )
    return mode


def normalize_task_modes(raw) -> tuple[str, ...]:
    """Return a validated, order-preserving tuple from task frontmatter."""
    if raw is None:
        return DEFAULT_TASK_MODES
    items = (
        [item.strip() for item in raw.split(",")]
        if isinstance(raw, str)
        else [str(item).strip() for item in raw]
    )
    items = [item for item in items if item]
    if not items:
        raise ValueError("task modes: must not be empty")
    seen: list[str] = []
    for mode in items:
        validate_mode(mode)
        if mode not in seen:
            seen.append(mode)
    return tuple(seen)
