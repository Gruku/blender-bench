"""Repo path resolution for the Run Console.

All helpers read the environment on every call so tests can point the app at a
fixture repo via ``BENCH_REPO_ROOT`` without reimporting the module.
"""
import os
from pathlib import Path

from blenderbench.config import load_config


def repo_root() -> Path:
    """Repo root. Override with env ``BENCH_REPO_ROOT``; else infer from layout
    (apps/console/console/paths.py -> parents[3] == repo root)."""
    override = os.environ.get("BENCH_REPO_ROOT")
    if override:
        return Path(override).resolve()
    return Path(__file__).resolve().parents[3]


def harness_config_path() -> Path:
    return repo_root() / "harness" / "config.toml"


def contestants_path() -> Path:
    return repo_root() / "harness" / "contestants.yaml"


def tasks_dir() -> Path:
    return repo_root() / "tasks"


def data_dir() -> Path:
    return repo_root() / "data"


def runner_state_dir() -> Path:
    """Local runner-only state which must never be copied into an archive."""
    return repo_root() / ".runner"


def openrouter_secret_path() -> Path:
    """Current-user DPAPI blob containing the runner''s OpenRouter key."""
    return runner_state_dir() / "openrouter-key.dpapi"


def anthropic_secret_path() -> Path:
    """Current-user DPAPI blob containing the runner's Anthropic key."""
    return runner_state_dir() / "anthropic-key.dpapi"


def openai_secret_path() -> Path:
    """Current-user DPAPI blob containing the runner's OpenAI key."""
    return runner_state_dir() / "openai-key.dpapi"


def google_secret_path() -> Path:
    """Current-user DPAPI blob containing the runner's Gemini API key."""
    return runner_state_dir() / "google-key.dpapi"


def published_runs_path() -> Path:
    return data_dir() / "published-runs.json"


def runs_root() -> Path:
    """Runs output root, read from the loaded harness config."""
    return load_config(harness_config_path()).runs_root
