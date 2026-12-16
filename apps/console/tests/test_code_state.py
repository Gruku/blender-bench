"""User intent: prove the console knows which code it loaded and flips to "stale" when the checkout's console or
harness moves on (merge, edit, new file), never errors without git, and reports it in /api/health (2026-11-30).
"""
import subprocess
from pathlib import Path

import pytest

from console import code_state
from test_app import client, repo  # noqa: F401


def git(root: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(root), "-c", "user.name=t", "-c", "user.email=t@t", *args], check=True, capture_output=True)


@pytest.fixture
def checkout(tmp_path):
    root = tmp_path / "co"
    (root / "harness" / "blenderbench").mkdir(parents=True)
    (root / "apps" / "console" / "console").mkdir(parents=True)
    (root / "apps" / "console" / "console" / "static").mkdir()
    (root / "docs").mkdir()
    (root / "harness" / "blenderbench" / "a.py").write_text("x = 1\n")
    (root / "harness" / "config.toml").write_text("[splat]\n")
    (root / "apps" / "console" / "console" / "static" / "app.js").write_text("1\n")
    (root / "docs" / "n.md").write_text("n\n")
    git(root, "init", "-q")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "init")
    return root


def test_fresh_until_a_watched_file_changes(checkout):
    watch = code_state.CodeWatch(checkout)
    assert watch.report()["state"] == "fresh"
    assert watch.started["dirty"] is False
    (checkout / "docs" / "n.md").write_text("other\n")  # not watched
    (checkout / "apps" / "console" / "console" / "static" / "app.js").write_text("2\n")  # served from disk
    git(checkout, "add", "-A"); git(checkout, "commit", "-qm", "docs only")
    watch._cached = None
    assert watch.report()["state"] == "fresh"


def test_a_commit_touching_the_harness_makes_it_stale_with_a_count(checkout):
    watch = code_state.CodeWatch(checkout)
    for n in (2, 3):
        (checkout / "harness" / "blenderbench" / "a.py").write_text(f"x = {n}\n")
        git(checkout, "commit", "-qam", f"change {n}")
    watch._cached = None
    report = watch.report()
    assert report["state"] == "stale"
    assert report["commits_behind"] == 2
    assert "2 commits touch the console or harness" in report["reason"]
    assert report["files"] == ["harness/blenderbench/a.py"]
    assert report["started"]["rev"] != report["checkout"]["rev"]


def test_dirty_edit_flips_and_a_second_edit_changes_the_fingerprint(checkout):
    watch = code_state.CodeWatch(checkout)
    (checkout / "harness" / "config.toml").write_text("[splat]\na = 1\n")
    watch._cached = None
    first = watch.report()
    assert first["state"] == "stale" and "uncommitted" in first["reason"]
    (checkout / "harness" / "config.toml").write_text("[splat]\na = 2\n")
    assert code_state.snapshot(checkout)["fingerprint"] != first["checkout"]["fingerprint"]
    (checkout / "harness" / "config.toml").write_text("[splat]\n")  # reverted
    watch._cached = None
    assert watch.report()["state"] == "fresh"


def test_new_untracked_file_counts(checkout):
    watch = code_state.CodeWatch(checkout)
    (checkout / "harness" / "blenderbench" / "new.py").write_text("y = 1\n")
    watch._cached = None
    assert watch.report()["state"] == "stale"


def test_started_dirty_then_edited_again_is_stale(checkout):
    (checkout / "harness" / "blenderbench" / "a.py").write_text("x = 5\n")
    watch = code_state.CodeWatch(checkout)
    assert watch.started["dirty"] is True
    assert watch.report()["state"] == "fresh"
    (checkout / "harness" / "blenderbench" / "a.py").write_text("x = 6\n")
    watch._cached = None
    assert watch.report()["state"] == "stale"


def test_not_a_checkout_is_unknown_not_an_error(tmp_path):
    watch = code_state.CodeWatch(tmp_path)
    report = watch.report()
    assert report["state"] == "unknown" and report["started"] is None and report["reason"]


def test_report_is_cached(checkout, monkeypatch):
    watch = code_state.CodeWatch(checkout)
    watch.report()
    calls = []
    monkeypatch.setattr(code_state, "snapshot", lambda root: calls.append(root))
    watch.report()
    assert calls == []


def test_every_git_call_skips_optional_locks(checkout, monkeypatch):
    argvs = []
    real = subprocess.run

    def spy(argv, *a, **kw):
        argvs.append(list(argv))
        return real(argv, *a, **kw)

    monkeypatch.setattr(code_state.subprocess, "run", spy)
    watch = code_state.CodeWatch(checkout)
    (checkout / "harness" / "config.toml").write_text("[splat]\nb = 1\n")
    watch._cached = None
    watch.report()
    assert argvs and all(a[:3] == ["git", "--no-optional-locks", "-C"] for a in argvs)
    assert any("status" in a for a in argvs) and any("diff" in a for a in argvs)


def test_default_root_is_the_tree_the_code_lives_in(monkeypatch, tmp_path):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    root = code_state.CodeWatch().root
    assert root == Path(code_state.__file__).resolve().parents[3] and root != tmp_path.resolve()


def test_a_failed_start_snapshot_is_retried_and_marked_late(checkout, monkeypatch):
    real = code_state.snapshot
    monkeypatch.setattr(code_state, "snapshot", lambda root: None)
    watch = code_state.CodeWatch(checkout)
    assert watch.report()["state"] == "unknown"
    monkeypatch.setattr(code_state, "snapshot", real)
    watch._cached = None
    assert watch.report()["state"] == "fresh" and watch.report()["started"]["late"] is True
    (checkout / "harness" / "blenderbench" / "a.py").write_text("x = 9\n")
    watch._cached = None
    stale = watch.report()
    assert stale["state"] == "stale" and "read late" in stale["reason"]


def test_report_does_not_hold_its_lock_while_git_runs(checkout, monkeypatch):
    watch = code_state.CodeWatch(checkout)
    watch.report()
    watch._cached = (watch._cached[0] - 1000, watch._cached[1])  # expired
    seen = {}

    def slow(root):
        seen["locked"] = watch._lock.locked()
        # a concurrent caller gets the previous answer instead of waiting on git
        seen["other"] = watch.report()
        return real(root)

    real = code_state.snapshot
    monkeypatch.setattr(code_state, "snapshot", slow)
    watch.report()
    assert seen["locked"] is False and seen["other"]["state"] == "fresh"


def test_health_carries_the_code_field(client):  # noqa: F811
    body = client.get("/api/health").json()
    assert body["code"]["state"] in {"fresh", "stale", "unknown"}
    assert "started" in body["code"] and "checkout" in body["code"]
    assert body["service"] == "blender-bench-runner" and "queue" in body  # still backward compatible
