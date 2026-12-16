"""Windows-only secret persistence for a portable LAN runner.

The browser sends a provider API key (OpenRouter, Anthropic, OpenAI or Google)
over the authenticated runner connection. This module protects it with Windows
DPAPI for the current user and only then updates the live process environment.
The plaintext is never placed in a command line, file, response, or exception.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from .paths import (
    anthropic_secret_path,
    google_secret_path,
    openai_secret_path,
    openrouter_secret_path,
)


class SecretValidationError(ValueError):
    """The submitted value is not a plausible single-line API key."""


class SecretStorageError(RuntimeError):
    """The current machine could not protect or persist the secret."""


@dataclass(frozen=True)
class ProviderCredential:
    """Where one provider route keeps its key: env var + DPAPI blob path."""

    label: str
    env_var: str
    path: Callable[[], Path]


# Keyed by provider route (see blenderbench.providers.routing.ROUTE_KEY_ENVS);
# every route there has an entry here. The direct-vendor keys live in their
# bench-only variables, which the harness prefers over the vendor's general
# one (ANTHROPIC_API_KEY, OPENAI_API_KEY): the key pasted into the runner
# panel always wins over any stray general key on the runner machine.
CREDENTIALS: dict[str, ProviderCredential] = {
    "openrouter": ProviderCredential(
        "OpenRouter", "OPENROUTER_API_KEY", openrouter_secret_path),
    "anthropic": ProviderCredential(
        "Anthropic", "BLENDERBENCH_ANTHROPIC_API_KEY", anthropic_secret_path),
    "openai": ProviderCredential(
        "OpenAI", "BLENDERBENCH_OPENAI_API_KEY", openai_secret_path),
    # A Gemini API key only; Vertex AI is configured on the runner machine.
    "google": ProviderCredential(
        "Google", "BLENDERBENCH_GOOGLE_API_KEY", google_secret_path),
}


_LOCK = threading.RLock()


def _normalize_key(value: str, label: str = "API") -> str:
    normalized = value.strip()
    if len(normalized) < 16 or len(normalized) > 4096:
        raise SecretValidationError(f"{label} key length is invalid")
    if any(character.isspace() or ord(character) < 32 or ord(character) == 127
           for character in normalized):
        raise SecretValidationError(f"{label} key must be a single token")
    return normalized


def _powershell_executable() -> str:
    if os.name != "nt":
        raise SecretStorageError("Windows DPAPI is unavailable")
    executable = shutil.which("powershell.exe") or shutil.which("pwsh.exe")
    if not executable:
        raise SecretStorageError("PowerShell is unavailable")
    return executable


def _protect_with_dpapi(value: str) -> str:
    script = (
        "Import-Module \"$PSHOME\\Modules\\Microsoft.PowerShell.Security\\"
        "Microsoft.PowerShell.Security.psd1\"; "
        "$plain = [Console]::In.ReadToEnd(); "
        "$secure = ConvertTo-SecureString $plain -AsPlainText -Force; "
        "[Console]::Out.Write((ConvertFrom-SecureString $secure))"
    )
    # uv can inherit PSModulePath from a different PowerShell generation
    # (for example pwsh 7 launching Windows PowerShell 5). Let the selected
    # child reconstruct its own module path so Microsoft.PowerShell.Security
    # can always load.
    child_env = os.environ.copy()
    child_env.pop("PSModulePath", None)
    try:
        result = subprocess.run(
            [_powershell_executable(), "-NoProfile", "-NonInteractive",
             "-Command", script],
            input=value,
            capture_output=True,
            text=True,
            check=False,
            env=child_env,
        )
    except OSError as exc:
        raise SecretStorageError("DPAPI process could not start") from exc
    protected = result.stdout.strip()
    if result.returncode != 0 or not protected:
        raise SecretStorageError("DPAPI protection failed")
    return protected


def _unprotect_with_dpapi(protected: str) -> str:
    """Inverse of _protect_with_dpapi; plaintext travels only over the pipe."""
    script = (
        "Import-Module \"$PSHOME\\Modules\\Microsoft.PowerShell.Security\\"
        "Microsoft.PowerShell.Security.psd1\"; "
        "$secure = ConvertTo-SecureString ([Console]::In.ReadToEnd().Trim()); "
        "$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure); "
        "try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) } "
        "finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }"
    )
    child_env = os.environ.copy()
    child_env.pop("PSModulePath", None)
    try:
        result = subprocess.run(
            [_powershell_executable(), "-NoProfile", "-NonInteractive",
             "-Command", script],
            input=protected,
            capture_output=True,
            text=True,
            check=False,
            env=child_env,
        )
    except OSError as exc:
        raise SecretStorageError("DPAPI process could not start") from exc
    if result.returncode != 0 or not result.stdout.strip():
        raise SecretStorageError("DPAPI unprotection failed")
    return result.stdout


def load_persisted_keys() -> dict[str, bool]:
    """Activate every key saved through the runner panel, at process start.

    A key the user pasted into the panel is the most deliberate choice on the
    machine, so it overrides whatever the launching shell inherited (a stale
    user-level env var must not silently win after a restart). Returns
    route -> loaded; a blob that can't be read is skipped, never fatal.
    """
    loaded: dict[str, bool] = {}
    with _LOCK:
        for route, credential in CREDENTIALS.items():
            path = credential.path()
            if not path.is_file():
                continue
            try:
                value = _normalize_key(
                    _unprotect_with_dpapi(path.read_text(encoding="utf-8")),
                    credential.label)
            except (OSError, SecretStorageError, SecretValidationError):
                loaded[route] = False
                continue
            os.environ[credential.env_var] = value
            loaded[route] = True
    return loaded


def _credential(route: str) -> ProviderCredential:
    try:
        return CREDENTIALS[route]
    except KeyError:
        raise ValueError(f"unknown provider route: {route}") from None


def save_provider_key(route: str, value: str):
    """Protect, atomically persist, then activate the key for ``route``."""
    credential = _credential(route)
    normalized = _normalize_key(value, credential.label)
    with _LOCK:
        protected = _protect_with_dpapi(normalized)
        path = credential.path()
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(path.suffix + ".tmp")
        try:
            temp.write_text(protected, encoding="utf-8")
            os.replace(temp, path)
            try:
                path.chmod(0o600)
            except OSError:
                pass
        except OSError as exc:
            try:
                temp.unlink(missing_ok=True)
            except OSError:
                pass
            raise SecretStorageError("Protected key could not be persisted") from exc
        os.environ[credential.env_var] = normalized
        return path


def clear_provider_key(route: str) -> None:
    """Remove the route's protected blob and deactivate it for new jobs."""
    credential = _credential(route)
    with _LOCK:
        try:
            credential.path().unlink(missing_ok=True)
        except OSError as exc:
            raise SecretStorageError("Protected key could not be removed") from exc
        os.environ.pop(credential.env_var, None)


def provider_key_persisted(route: str) -> bool:
    return _credential(route).path().is_file()


def save_openrouter_key(value: str):
    """Protect, atomically persist, then activate an OpenRouter key."""
    return save_provider_key("openrouter", value)


def clear_openrouter_key() -> None:
    """Remove the protected blob and deactivate the key for new jobs."""
    clear_provider_key("openrouter")


def openrouter_key_persisted() -> bool:
    return provider_key_persisted("openrouter")


def save_anthropic_key(value: str):
    """Protect, atomically persist, then activate an Anthropic key."""
    return save_provider_key("anthropic", value)


def clear_anthropic_key() -> None:
    """Remove the protected blob and deactivate the key for new jobs."""
    clear_provider_key("anthropic")


def anthropic_key_persisted() -> bool:
    return provider_key_persisted("anthropic")
