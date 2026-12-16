"""Named key slots per provider route on a runner, one of them active.

User intent: a runner can hold several keys for one provider (e.g. "Anthropic
main" and "Anthropic 200"), each with an optional monthly allowance; the
operator picks the active one in the Eval Lab, like the active runner, and
every following run uses it until changed.

DPAPI protection, validation and the route table stay in runner_secrets; this
module only decides which blob holds which slot and which slot is live.
"""
from __future__ import annotations

import json
import os
import re
import secrets as _secrets
from pathlib import Path

from . import runner_secrets as secrets
from .paths import runner_state_dir

# A route can hold several named keys ("Anthropic main", "Anthropic 200"), each
# with an optional monthly allowance. One slot per route is active: its key is
# what the route's env var holds, so every following run on this runner uses
# it until another slot is chosen. The "default" slot is the route's original
# single key and keeps its original blob path, so a runner set up before slots
# existed keeps working unchanged. Slot metadata (names, allowances, which is
# active) is not secret and lives in .runner/key-slots.json; keys stay in
# per-slot DPAPI blobs and never leave this module in plaintext.

DEFAULT_SLOT = "default"
_SLOT_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
_MAX_NAME = 60


class SlotNotFoundError(KeyError):
    """No such key slot on this route."""


def key_slots_path() -> Path:
    return runner_state_dir() / "key-slots.json"


def _slot_blob(route: str, slot_id: str) -> Path:
    credential = secrets._credential(route)
    if slot_id == DEFAULT_SLOT:
        return credential.path()
    return credential.path().with_name(f"{route}-key-{slot_id}.dpapi")


def _read_slots_file() -> dict:
    try:
        data = json.loads(key_slots_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    routes = data.get("routes") if isinstance(data, dict) else None
    return routes if isinstance(routes, dict) else {}


def _write_slots_file(routes: dict) -> None:
    path = key_slots_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    try:
        temp.write_text(json.dumps({"version": 1, "routes": routes}, indent=2), encoding="utf-8")
        os.replace(temp, path)
    except OSError as exc:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        raise secrets.SecretStorageError("Key slot settings could not be saved") from exc


def _clean_allowance(value) -> float | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        raise secrets.SecretValidationError("Allowance must be a number of US dollars")
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise secrets.SecretValidationError("Allowance must be a number of US dollars") from None
    if not (0 <= number <= 1_000_000):
        raise secrets.SecretValidationError("Allowance must be between 0 and 1,000,000 USD")
    return round(number, 2)


def _clean_name(value, fallback: str) -> str:
    name = " ".join(str(value or "").split())[:_MAX_NAME]
    return name or fallback


def _route_state(route: str, routes: dict | None = None) -> dict:
    """{"active": id or None, "slots": [{id, name, allowance_usd}]} for a route.

    A route with no saved slot settings is the pre-slot layout: its single
    blob, when present, is the active default slot."""
    credential = secrets._credential(route)
    routes = _read_slots_file() if routes is None else routes
    entry = routes.get(route)
    if not isinstance(entry, dict):
        if credential.path().is_file():
            return {"active": DEFAULT_SLOT,
                    "slots": [{"id": DEFAULT_SLOT, "name": credential.label, "allowance_usd": None}]}
        return {"active": None, "slots": []}
    slots = []
    for raw in entry.get("slots", []):
        if not isinstance(raw, dict) or not isinstance(raw.get("id"), str) or not _SLOT_ID.match(raw["id"]):
            continue
        allowance = raw.get("allowance_usd")
        slots.append({"id": raw["id"], "name": _clean_name(raw.get("name"), raw["id"]),
                      "allowance_usd": allowance if isinstance(allowance, (int, float))
                      and not isinstance(allowance, bool) else None})
    # A default blob saved without a slot entry (an older console, or the
    # setup script) still shows up rather than lingering invisibly.
    if DEFAULT_SLOT not in {s["id"] for s in slots} and credential.path().is_file():
        slots.insert(0, {"id": DEFAULT_SLOT, "name": credential.label, "allowance_usd": None})
    active = entry.get("active")
    return {"active": active if active in {s["id"] for s in slots} else None, "slots": slots}


def list_key_slots(route: str) -> dict:
    """Public view of a route's slots: never a key, only whether each slot has one."""
    with secrets._LOCK:
        state = _route_state(route)
        return {
            "route": route,
            "label": secrets._credential(route).label,
            "active": state["active"],
            "slots": [{**slot, "persisted": _slot_blob(route, slot["id"]).is_file(),
                       "active": slot["id"] == state["active"]} for slot in state["slots"]],
        }


def all_key_slots() -> dict[str, dict]:
    return {route: list_key_slots(route) for route in secrets.CREDENTIALS}


def active_key_slot(route: str) -> dict | None:
    """{"id", "name"} of the slot whose key the route's env var holds, for run
    metrics; None when the route's key did not come from a saved slot."""
    if route not in secrets.CREDENTIALS:
        return None
    with secrets._LOCK:
        state = _route_state(route)
        active = state["active"]
        if active is None or not _slot_blob(route, active).is_file():
            return None
        slot = next(s for s in state["slots"] if s["id"] == active)
        return {"id": slot["id"], "name": slot["name"]}


def _store(route: str, routes: dict, state: dict) -> None:
    routes[route] = {"active": state["active"], "slots": state["slots"]}
    _write_slots_file(routes)


def _persist_blob(path: Path, normalized: str) -> None:
    protected = secrets._protect_with_dpapi(normalized)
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
        raise secrets.SecretStorageError("Protected key could not be persisted") from exc


def _new_slot_id(name: str, taken: set[str]) -> str:
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:28] or "key"
    while True:
        candidate = f"{base}-{_secrets.token_hex(3)}"
        if candidate not in taken and _SLOT_ID.match(candidate):
            return candidate


def save_slot_key(route: str, value: str, *, slot_id: str | None = None,
                  name: str | None = None, allowance_usd=None,
                  activate: bool = False) -> dict:
    """Protect and store a key in a slot: a new named slot when slot_id is
    None, else replace that slot's key. The env var changes only when the slot
    is (or becomes) the active one, or the route had no active key."""
    credential = secrets._credential(route)
    normalized = secrets._normalize_key(value, credential.label)
    allowance = _clean_allowance(allowance_usd)
    with secrets._LOCK:
        routes = _read_slots_file()
        state = _route_state(route, routes)
        ids = {s["id"] for s in state["slots"]}
        if slot_id is None:
            slot_id = _new_slot_id(name or credential.label, ids | {DEFAULT_SLOT})
            slot = {"id": slot_id, "name": _clean_name(name, credential.label), "allowance_usd": allowance}
            state["slots"].append(slot)
        else:
            slot = next((s for s in state["slots"] if s["id"] == slot_id), None)
            if slot is None:
                if slot_id != DEFAULT_SLOT:
                    raise SlotNotFoundError(slot_id)
                slot = {"id": DEFAULT_SLOT, "name": credential.label, "allowance_usd": None}
                state["slots"].insert(0, slot)
            if name is not None:
                slot["name"] = _clean_name(name, slot["name"])
            if allowance_usd is not None:
                slot["allowance_usd"] = allowance
        _persist_blob(_slot_blob(route, slot_id), normalized)
        if activate or state["active"] in (None, slot_id):
            state["active"] = slot_id
            os.environ[credential.env_var] = normalized
        _store(route, routes, state)
        return {"id": slot_id, "name": slot["name"], "active": state["active"] == slot_id}


def update_key_slot(route: str, slot_id: str, *, name: str | None = None,
                    allowance_usd=None, clear_allowance: bool = False) -> dict:
    """Rename a slot or change its allowance; never touches the key."""
    with secrets._LOCK:
        routes = _read_slots_file()
        state = _route_state(route, routes)
        slot = next((s for s in state["slots"] if s["id"] == slot_id), None)
        if slot is None:
            raise SlotNotFoundError(slot_id)
        if name is not None:
            slot["name"] = _clean_name(name, slot["name"])
        if clear_allowance:
            slot["allowance_usd"] = None
        elif allowance_usd is not None:
            slot["allowance_usd"] = _clean_allowance(allowance_usd)
        _store(route, routes, state)
        return dict(slot)


def activate_key_slot(route: str, slot_id: str) -> dict:
    """Make slot_id the route's key for every following run on this runner."""
    credential = secrets._credential(route)
    with secrets._LOCK:
        routes = _read_slots_file()
        state = _route_state(route, routes)
        slot = next((s for s in state["slots"] if s["id"] == slot_id), None)
        if slot is None:
            raise SlotNotFoundError(slot_id)
        try:
            protected = _slot_blob(route, slot_id).read_text(encoding="utf-8")
        except OSError as exc:
            raise secrets.SecretStorageError("Protected key could not be read") from exc
        value = secrets._normalize_key(secrets._unprotect_with_dpapi(protected), credential.label)
        os.environ[credential.env_var] = value
        state["active"] = slot_id
        _store(route, routes, state)
        return {"id": slot_id, "name": slot["name"]}


def clear_key_slot(route: str, slot_id: str) -> None:
    """Delete a slot and its key. Clearing the active slot leaves the route with
    no key: never a silent switch to another slot with another allowance."""
    credential = secrets._credential(route)
    with secrets._LOCK:
        routes = _read_slots_file()
        state = _route_state(route, routes)
        if slot_id not in {s["id"] for s in state["slots"]}:
            raise SlotNotFoundError(slot_id)
        try:
            _slot_blob(route, slot_id).unlink(missing_ok=True)
        except OSError as exc:
            raise secrets.SecretStorageError("Protected key could not be removed") from exc
        state["slots"] = [s for s in state["slots"] if s["id"] != slot_id]
        if state["active"] == slot_id:
            state["active"] = None
            os.environ.pop(credential.env_var, None)
        _store(route, routes, state)


def load_persisted_keys() -> dict[str, bool]:
    """Activate each route's active saved key, at process start.

    A key the user pasted into the panel is the most deliberate choice on the
    machine, so it overrides whatever the launching shell inherited (a stale
    user-level env var must not silently win after a restart). Returns
    route -> loaded; a blob that can't be read is skipped, never fatal.
    """
    loaded: dict[str, bool] = {}
    with secrets._LOCK:
        routes = _read_slots_file()
        for route, credential in secrets.CREDENTIALS.items():
            active = _route_state(route, routes)["active"]
            if active is None:
                continue
            path = _slot_blob(route, active)
            if not path.is_file():
                continue
            try:
                value = secrets._normalize_key(
                    secrets._unprotect_with_dpapi(path.read_text(encoding="utf-8")),
                    credential.label)
            except (OSError, secrets.SecretStorageError, secrets.SecretValidationError):
                loaded[route] = False
                continue
            os.environ[credential.env_var] = value
            loaded[route] = True
    return loaded


def save_provider_key(route: str, value: str):
    """The pre-slot single-key API (the panel's plain SAVE, push-runner-keys):
    protect and store the route's default-slot key, activating it when it is
    the active slot or the route has none."""
    save_slot_key(route, value, slot_id=DEFAULT_SLOT)
    return secrets._credential(route).path()


def clear_provider_key(route: str) -> None:
    """Remove the route's default-slot key; deactivates the route if it was active."""
    with secrets._LOCK:
        state = _route_state(route)
        if DEFAULT_SLOT in {s["id"] for s in state["slots"]}:
            clear_key_slot(route, DEFAULT_SLOT)
            return
        try:
            secrets._credential(route).path().unlink(missing_ok=True)
        except OSError as exc:
            raise secrets.SecretStorageError("Protected key could not be removed") from exc
        if state["active"] is None:
            os.environ.pop(secrets._credential(route).env_var, None)


def provider_key_persisted(route: str) -> bool:
    """Some panel-saved key exists for the route (any slot)."""
    return any(slot["persisted"] for slot in list_key_slots(route)["slots"])
