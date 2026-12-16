# User intent: prove the publish-manifest / publish-delta CLI subcommands
# (Task 2) correctly expose Task 1's pure functions to the deploy shell
# scripts — stdout-only JSON on success, non-zero + "empty stage" on failure.
import json
import subprocess
import sys
from pathlib import Path

HARNESS = Path(__file__).resolve().parents[1]


def _bench(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-m", "blenderbench.cli", *args],
        cwd=HARNESS, capture_output=True, text=True,
    )


def _run(stage: Path, rel: str) -> None:
    d = stage / rel
    d.mkdir(parents=True, exist_ok=True)
    (d / "metrics.json").write_text('{"status": "ok"}', encoding="utf-8")


def test_publish_manifest_writes_a_file_per_run(tmp_path: Path):
    _run(tmp_path, "alpha")
    _run(tmp_path, "_archive/beta")
    proc = _bench("publish-manifest", str(tmp_path))
    assert proc.returncode == 0, proc.stderr
    assert (tmp_path / "alpha" / "_manifest.sha").is_file()
    assert (tmp_path / "_archive" / "beta" / "_manifest.sha").is_file()
    assert "manifests: 2" in proc.stdout


def test_publish_delta_emits_upload_and_prune_json(tmp_path: Path):
    _run(tmp_path, "alpha")
    _bench("publish-manifest", str(tmp_path))
    remote = tmp_path.parent / "remote.txt"
    remote.write_text("gone deadbeef\n", encoding="utf-8")
    proc = _bench("publish-delta", str(tmp_path), "--remote", str(remote))
    assert proc.returncode == 0, proc.stderr
    payload = json.loads(proc.stdout)
    assert payload["upload"] == ["alpha"]
    assert payload["prune"] == ["gone"]


def test_publish_delta_exits_nonzero_on_empty_stage(tmp_path: Path):
    remote = tmp_path.parent / "remote.txt"
    remote.write_text("gone deadbeef\n", encoding="utf-8")
    proc = _bench("publish-delta", str(tmp_path), "--remote", str(remote))
    assert proc.returncode != 0
    assert "empty stage" in (proc.stderr + proc.stdout)
