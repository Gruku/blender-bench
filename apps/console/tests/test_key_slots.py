"""Named provider key slots on a runner: several keys per route, one active.

User intent: a second Anthropic key with its own allowance, chosen like the
active runner, must never leak its value and must not break single-key runners.
"""
import json
import os

import pytest

import console.key_slots as slots
import console.runner_secrets as secrets

KEY_A = "sk-ant-api03-main-key-0123456789abcdef"
KEY_B = "sk-ant-api03-second-key-0123456789abcd"


@pytest.fixture
def runner(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.delenv("BLENDERBENCH_ANTHROPIC_API_KEY", raising=False)
    # Reversible stand-in for DPAPI that never stores the plaintext as-is.
    monkeypatch.setattr(secrets, "_protect_with_dpapi", lambda value: "dpapi:" + value[::-1])
    monkeypatch.setattr(secrets, "_unprotect_with_dpapi", lambda blob: blob.strip()[len("dpapi:"):][::-1])
    return tmp_path / ".runner"


def env():
    return os.environ.get("BLENDERBENCH_ANTHROPIC_API_KEY")


def test_legacy_single_key_is_the_active_default_slot(runner):
    runner.mkdir()
    (runner / "anthropic-key.dpapi").write_text("dpapi:" + KEY_A[::-1], encoding="utf-8")

    listed = slots.list_key_slots("anthropic")
    assert listed["active"] == "default"
    assert listed["slots"] == [{"id": "default", "name": "Anthropic", "allowance_usd": None,
                                "persisted": True, "active": True}]
    assert slots.load_persisted_keys()["anthropic"] is True
    assert env() == KEY_A
    assert slots.active_key_slot("anthropic") == {"id": "default", "name": "Anthropic"}


def test_new_slot_is_stored_apart_and_only_used_once_chosen(runner):
    slots.save_provider_key("anthropic", KEY_A)
    added = slots.save_slot_key("anthropic", KEY_B, name="Anthropic 200", allowance_usd=200)

    assert env() == KEY_A, "adding a key must not switch the key runs use"
    assert added["active"] is False
    blob = runner / f"anthropic-key-{added['id']}.dpapi"
    assert blob.is_file() and KEY_B not in blob.read_text(encoding="utf-8")
    meta = (runner / "key-slots.json").read_text(encoding="utf-8")
    assert KEY_A not in meta and KEY_B not in meta

    slots.activate_key_slot("anthropic", added["id"])
    assert env() == KEY_B
    assert slots.active_key_slot("anthropic") == {"id": added["id"], "name": "Anthropic 200"}
    listed = slots.list_key_slots("anthropic")
    assert [(s["name"], s["allowance_usd"], s["active"]) for s in listed["slots"]] == [
        ("Anthropic", None, False), ("Anthropic 200", 200.0, True)]
    assert KEY_A not in json.dumps(listed) and KEY_B not in json.dumps(listed)


def test_active_slot_survives_a_restart(runner, monkeypatch):
    slots.save_provider_key("anthropic", KEY_A)
    second = slots.save_slot_key("anthropic", KEY_B, name="Anthropic 200")["id"]
    slots.activate_key_slot("anthropic", second)
    monkeypatch.setenv("BLENDERBENCH_ANTHROPIC_API_KEY", "stale-shell-value-0000000")

    assert slots.load_persisted_keys()["anthropic"] is True
    assert env() == KEY_B


def test_plain_save_replaces_the_default_slot_without_stealing_the_active_one(runner):
    slots.save_provider_key("anthropic", KEY_A)
    second = slots.save_slot_key("anthropic", KEY_B, name="Anthropic 200", activate=True)["id"]
    assert env() == KEY_B

    slots.save_provider_key("anthropic", "sk-ant-api03-rotated-main-key-000000")
    assert env() == KEY_B
    assert slots.list_key_slots("anthropic")["active"] == second


def test_clearing_the_active_slot_leaves_the_route_without_a_key(runner):
    slots.save_provider_key("anthropic", KEY_A)
    second = slots.save_slot_key("anthropic", KEY_B, name="Anthropic 200", activate=True)["id"]

    slots.clear_key_slot("anthropic", second)

    assert env() is None, "never fall back silently to a key with another allowance"
    assert not (runner / f"anthropic-key-{second}.dpapi").exists()
    listed = slots.list_key_slots("anthropic")
    assert listed["active"] is None and [s["id"] for s in listed["slots"]] == ["default"]
    assert slots.active_key_slot("anthropic") is None


def test_update_renames_and_sets_allowance_without_touching_the_key(runner):
    slots.save_provider_key("anthropic", KEY_A)
    slots.update_key_slot("anthropic", "default", name="Anthropic main", allowance_usd="100")
    slot = slots.list_key_slots("anthropic")["slots"][0]
    assert (slot["name"], slot["allowance_usd"]) == ("Anthropic main", 100.0)
    assert env() == KEY_A
    slots.update_key_slot("anthropic", "default", clear_allowance=True)
    assert slots.list_key_slots("anthropic")["slots"][0]["allowance_usd"] is None


@pytest.mark.parametrize("allowance", [-1, "lots", 2_000_000, True])
def test_bad_allowance_is_rejected(runner, allowance):
    with pytest.raises(secrets.SecretValidationError):
        slots.save_slot_key("anthropic", KEY_B, name="x", allowance_usd=allowance)


def test_unknown_slot_and_route(runner):
    with pytest.raises(slots.SlotNotFoundError):
        slots.activate_key_slot("anthropic", "nope")
    with pytest.raises(ValueError):
        slots.list_key_slots("nonsense")


def test_failed_protection_keeps_slots_and_key(runner):
    slots.save_provider_key("anthropic", KEY_A)

    def fail(_value):
        raise secrets.SecretStorageError("protection failed")

    secrets_protect = secrets._protect_with_dpapi
    try:
        secrets._protect_with_dpapi = fail
        with pytest.raises(secrets.SecretStorageError):
            slots.save_slot_key("anthropic", KEY_B, name="Anthropic 200", activate=True)
    finally:
        secrets._protect_with_dpapi = secrets_protect
    assert env() == KEY_A
    assert [s["id"] for s in slots.list_key_slots("anthropic")["slots"]] == ["default"]
