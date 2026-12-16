import pytest

from blenderbench.modes import (
    DEFAULT_TASK_MODES,
    MODES,
    MODE_HARNESS,
    normalize_task_modes,
    validate_mode,
)


def test_modes_and_harness_mapping():
    assert MODES == ("full", "oneshot", "3d")
    assert MODE_HARNESS == {"full": "raw", "3d": "raw", "oneshot": "oneshot"}


@pytest.mark.parametrize("mode", ["full", "oneshot", "3d"])
def test_validate_mode_accepts_known(mode):
    assert validate_mode(mode) == mode


def test_validate_mode_rejects_unknown():
    with pytest.raises(ValueError, match="unknown run mode"):
        validate_mode("turbo")


def test_normalize_task_modes_default_when_none():
    assert normalize_task_modes(None) == DEFAULT_TASK_MODES == ("full", "oneshot")


def test_normalize_task_modes_accepts_list_and_string():
    assert normalize_task_modes(["3d"]) == ("3d",)
    assert normalize_task_modes("full, oneshot, 3d") == ("full", "oneshot", "3d")


def test_normalize_task_modes_dedupes_preserving_order():
    assert normalize_task_modes(["full", "full", "oneshot"]) == ("full", "oneshot")


def test_normalize_task_modes_rejects_empty_and_unknown():
    with pytest.raises(ValueError, match="must not be empty"):
        normalize_task_modes([])
    with pytest.raises(ValueError, match="unknown run mode"):
        normalize_task_modes(["full", "bogus"])
