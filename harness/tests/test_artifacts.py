import json
from datetime import datetime
from pathlib import Path

import pytest

from blenderbench.artifacts import (
    RunDir, TranscriptWriter, build_metrics, make_run_id, write_metrics,
)


def test_make_run_id():
    now = datetime(2026, 7, 5, 14, 30, 5)
    rid = make_run_id("cabin-pond", "sonnet-5/raw/think-high", 1, now)
    assert rid == "cabin-pond__sonnet-5-raw-think-high__r1__20260705-143005"


def test_build_metrics_has_slug_and_reasoning():
    m = build_metrics(slug="sonnet-5/raw/think-high", reasoning={"effort": "high"})
    assert m["slug"] == "sonnet-5/raw/think-high"
    assert m["reasoning"] == {"effort": "high"}
    default = build_metrics(run_id="r")
    assert default["slug"] is None
    assert default["reasoning"] is None
    assert default["system_prompt_version"] is None
    assert default["category_system_prompt_version"] is None
    assert default["prompt_blocks"] is None


def test_rundir_creates_structure(tmp_path: Path):
    rd = RunDir(tmp_path, "some-run-id")
    assert rd.path.is_dir()
    assert (rd.path / "renders").is_dir()
    assert rd.transcript_path.name == "transcript.jsonl"
    assert rd.metrics_path.name == "metrics.json"
    assert rd.blend_path.name == "scene.blend"


def test_transcript_writer_appends_events(tmp_path: Path):
    p = tmp_path / "t.jsonl"
    w = TranscriptWriter(p)
    w.event("system_prompt", text="hello")
    w.event("tool_call", name="execute_blender_code", arguments={"code": "1+1"})
    w.close()
    lines = [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines()]
    assert lines[0]["type"] == "system_prompt"
    assert lines[0]["text"] == "hello"
    assert "ts" in lines[0]
    assert lines[1]["name"] == "execute_blender_code"


def test_build_metrics_defaults_null():
    m = build_metrics(run_id="r", status="ok")
    assert m["run_id"] == "r"
    assert m["status"] == "ok"
    assert m["tokens_in"] is None          # null, never 0
    assert m["cost_usd"] is None
    assert m["errors"] == []
    assert m["capture"] == {}


def test_build_metrics_cache_keys_default_null():
    m = build_metrics(run_id="r")
    assert m["cached_tokens"] is None
    assert m["caching_enabled"] is None
    m2 = build_metrics(cached_tokens=42, caching_enabled=True)
    assert m2["cached_tokens"] == 42
    assert m2["caching_enabled"] is True


def test_build_metrics_provenance_keys_default_null():
    # web-launch-020: env-provenance fields are optional. When unset they must
    # default to None so old metrics.json files (which lack them) read the same.
    m = build_metrics(run_id="r")
    for key in ("blender_version", "started_at", "finished_at",
                "mcp_addon_version", "mcp_server_version"):
        assert m[key] is None, key
    m2 = build_metrics(blender_version="5.1.0", started_at="2026-07-14T00:00:00+00:00",
                       finished_at="2026-07-14T00:01:00+00:00",
                       mcp_addon_version="1.2", mcp_server_version="1.2.0")
    assert m2["blender_version"] == "5.1.0"
    assert m2["mcp_addon_version"] == "1.2"
    assert m2["mcp_server_version"] == "1.2.0"


def test_build_metrics_accepts_mode_and_rep():
    metrics = build_metrics(mode="3d", rep=2)
    assert metrics["mode"] == "3d"
    assert metrics["rep"] == 2
    old_safe = build_metrics()
    assert old_safe["mode"] is None
    assert old_safe["rep"] is None


def test_build_metrics_rejects_unknown_key():
    with pytest.raises(KeyError):
        build_metrics(nonsense=1)


def test_write_metrics_roundtrip(tmp_path: Path):
    p = tmp_path / "m.json"
    write_metrics(p, build_metrics(run_id="r", status="ok"))
    assert json.loads(p.read_text(encoding="utf-8"))["run_id"] == "r"
