import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from blenderbench import cli
from blenderbench.archive import (
    ARCHIVE_DIRNAME,
    ArchiveError,
    archive_run,
    list_archived,
)


def _run(runs_root: Path, run_id: str, metrics: str | None) -> Path:
    run = runs_root / run_id
    run.mkdir(parents=True)
    if metrics is not None:
        (run / "metrics.json").write_text(metrics, encoding="utf-8")
    return run


def _write_env(tmp_path: Path) -> Path:
    (tmp_path / "tasks").mkdir()
    (tmp_path / "runs").mkdir()
    (tmp_path / "tasks" / "smoke.md").write_text(
        "id: smoke\ntitle: S\ncategory: modeling\ndifficulty: 1\n"
        "capture: stills\n---\nmake a cube\n", encoding="utf-8")
    (tmp_path / "contestants.yaml").write_text(
        "contestants:\n  - {slug: m, model: prov/m}\n", encoding="utf-8")
    cfg = tmp_path / "config.toml"
    cfg.write_text(
        f'blender_exe = "{(tmp_path / "blender.exe").as_posix()}"\n'
        'runs_root = "runs"\ntasks_root = "tasks"\n'
        'mcp_command = ["uvx", "blender-mcp"]\n'
        'tool_call_timeout_s = 5\nlaunch_timeout_s = 1\n', encoding="utf-8")
    return cfg


# --- module: archive_run ----------------------------------------------------

def test_archive_stamps_and_moves(tmp_path):
    runs = tmp_path / "runs"
    run = _run(runs, "smoke__m__r1__20260715-000000",
               '{"task":"smoke","status":"ok","cost_usd":0.2}')
    (run / "scene.blend").write_bytes(b"blend")

    at = datetime(2026, 7, 20, tzinfo=timezone.utc)
    result = archive_run(runs, run.name, "prompt v2 — superseded by v3", now=at)

    assert result.reason == "prompt v2 — superseded by v3"
    assert result.archived_at == "2026-07-20T00:00:00Z"
    # Original location is gone; the run now lives under _archive/ with its files.
    assert not run.exists()
    moved = runs / ARCHIVE_DIRNAME / run.name
    assert (moved / "scene.blend").is_file()
    metrics = json.loads((moved / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["archived"] == {
        "reason": "prompt v2 — superseded by v3", "at": "2026-07-20T00:00:00Z"}
    # Pre-existing fields are preserved, not clobbered.
    assert metrics["cost_usd"] == 0.2


def test_archive_writes_minimal_metrics_when_missing(tmp_path):
    # A run aborted mid-build never wrote metrics.json; archiving synthesizes a
    # minimal self-describing record rather than refusing.
    runs = tmp_path / "runs"
    run = _run(runs, "smoke__m__r1__20260715-120541", None)

    result = archive_run(runs, run.name, "aborted mid-run (v2 wave, no metrics)")

    moved = runs / ARCHIVE_DIRNAME / run.name
    metrics = json.loads((moved / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["run_id"] == run.name
    assert metrics["status"] == "aborted"
    assert metrics["archived"]["reason"] == "aborted mid-run (v2 wave, no metrics)"
    assert result.archived_at.endswith("Z")


def test_archive_refuses_double_archive(tmp_path):
    runs = tmp_path / "runs"
    run = _run(runs, "smoke__m__r1__20260715-000000",
               '{"task":"smoke","status":"ok","archived":{"reason":"x","at":"y"}}')

    with pytest.raises(ArchiveError, match="already archived"):
        archive_run(runs, run.name, "again")
    # Nothing moved.
    assert run.exists()
    assert not (runs / ARCHIVE_DIRNAME).exists()


def test_archive_refuses_when_target_exists(tmp_path):
    runs = tmp_path / "runs"
    run = _run(runs, "smoke__m__r1__20260715-000000", '{"task":"smoke"}')
    (runs / ARCHIVE_DIRNAME / run.name).mkdir(parents=True)

    with pytest.raises(ArchiveError, match="already present"):
        archive_run(runs, run.name, "collision")
    assert run.exists()


@pytest.mark.parametrize("bad_id", ["../outside", "sub/child", ARCHIVE_DIRNAME])
def test_archive_rejects_bad_ids(tmp_path, bad_id):
    runs = tmp_path / "runs"
    runs.mkdir()
    with pytest.raises(ArchiveError):
        archive_run(runs, bad_id, "reason")


def test_archive_missing_run_errors(tmp_path):
    runs = tmp_path / "runs"
    runs.mkdir()
    with pytest.raises(ArchiveError, match="run not found"):
        archive_run(runs, "smoke__m__r1__20260715-000000", "reason")


def test_list_archived_newest_first(tmp_path):
    runs = tmp_path / "runs"
    for stamp in ("20260715-000100", "20260715-000300", "20260715-000200"):
        _run(runs, f"smoke__m__r1__{stamp}", '{"task":"smoke","status":"ok"}')
        archive_run(runs, f"smoke__m__r1__{stamp}", f"reason {stamp}")

    listed = list_archived(runs)
    assert [r.run_id.rsplit("__", 1)[1] for r in listed] == [
        "20260715-000300", "20260715-000200", "20260715-000100"]
    assert listed[0].reason == "reason 20260715-000300"


def test_list_archived_empty_when_no_archive_dir(tmp_path):
    runs = tmp_path / "runs"
    runs.mkdir()
    assert list_archived(runs) == []


# --- CLI wiring -------------------------------------------------------------

def test_cli_archive_happy_path(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    _run(tmp_path / "runs", "smoke__m__r1__20260715-000000",
         '{"task":"smoke","status":"ok"}')

    code = cli.main(["archive", "smoke__m__r1__20260715-000000",
                     "--reason", "prompt v2 — superseded by v3",
                     "--config", str(cfg)])
    out = capsys.readouterr().out
    assert code == 0
    assert "archived: smoke__m__r1__20260715-000000" in out
    assert (tmp_path / "runs" / ARCHIVE_DIRNAME
            / "smoke__m__r1__20260715-000000" / "metrics.json").is_file()


def test_cli_archive_rejects_path_escape(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    code = cli.main(["archive", "../outside", "--reason", "x",
                     "--config", str(cfg)])
    assert code == 2
    assert "run id" in capsys.readouterr().err


def test_cli_archive_requires_reason(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    _run(tmp_path / "runs", "smoke__m__r1__20260715-000000", '{"task":"smoke"}')
    code = cli.main(["archive", "smoke__m__r1__20260715-000000",
                     "--config", str(cfg)])
    assert code == 2
    assert "reason" in capsys.readouterr().err


def test_cli_archive_list(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    _run(tmp_path / "runs", "smoke__m__r1__20260715-000000",
         '{"task":"smoke","status":"ok"}')
    cli.main(["archive", "smoke__m__r1__20260715-000000", "--reason", "v2",
              "--config", str(cfg)])
    capsys.readouterr()

    code = cli.main(["archive", "--list", "--config", str(cfg)])
    out = capsys.readouterr().out
    assert code == 0
    assert "smoke__m__r1__20260715-000000" in out
    assert "v2" in out
    assert "archive: 1 run(s)" in out


def test_cli_archive_list_empty(tmp_path, capsys):
    cfg = _write_env(tmp_path)
    code = cli.main(["archive", "--list", "--config", str(cfg)])
    assert code == 0
    assert "no archived runs" in capsys.readouterr().out
