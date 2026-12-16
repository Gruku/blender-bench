from dataclasses import dataclass
from pathlib import Path
import re

import yaml


SYSTEM_PROMPT_PATH = Path("_system") / "system.md"
CATEGORY_PROMPTS_PATH = Path("_system") / "categories"
CATEGORY_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")


@dataclass(frozen=True)
class SystemPrompt:
    id: str
    title: str
    version: str
    body: str


def _load_prompt_file(path: Path) -> SystemPrompt:
    text = path.read_text(encoding="utf-8")
    parts = text.split("\n---\n", 1)
    if len(parts) != 2:
        raise ValueError(f"{path}: missing '---' frontmatter separator")
    meta = yaml.safe_load(parts[0]) or {}
    for key in ("id", "version"):
        if not meta.get(key):
            raise ValueError(f"{path}: missing {key}")
    body = parts[1].strip()
    if not body:
        raise ValueError(f"{path}: system prompt body is empty")
    return SystemPrompt(
        id=str(meta["id"]),
        title=str(meta.get("title", meta["id"])),
        version=str(meta["version"]),
        body=body,
    )


def load_system_prompt(tasks_root: Path) -> SystemPrompt:
    """Load the mandatory, versioned benchmark-wide system prompt."""
    return _load_prompt_file(tasks_root / SYSTEM_PROMPT_PATH)


def load_category_system_prompt(
    tasks_root: Path, category: str
) -> SystemPrompt | None:
    """Load a category addendum, or ``None`` when that category has none.

    A present but malformed file raises. This prevents a run from silently
    dropping instructions while allowing most categories to use only the core.
    """
    if not CATEGORY_RE.fullmatch(category):
        raise ValueError(f"invalid task category {category!r}")
    path = tasks_root / CATEGORY_PROMPTS_PATH / f"{category}.md"
    if not path.exists():
        return None
    return _load_prompt_file(path)


def list_category_system_prompts(
    tasks_root: Path,
) -> list[tuple[str, SystemPrompt]]:
    """List every configured category addendum, sorted by category."""
    root = tasks_root / CATEGORY_PROMPTS_PATH
    if not root.is_dir():
        return []
    return [
        (path.stem, _load_prompt_file(path))
        for path in sorted(root.glob("*.md"))
        if CATEGORY_RE.fullmatch(path.stem)
    ]


def compose_system_prompt(
    shared: SystemPrompt,
    harness_instructions: str,
    category: SystemPrompt | None = None,
) -> str:
    """Compose core, optional category addendum, then harness execution rules."""
    segments = [shared.body]
    if category is not None:
        segments.append(f"## Category Addendum\n\n{category.body}")
    segments.append(f"## Harness Instructions\n\n{harness_instructions.strip()}")
    return "\n\n".join(segments)
