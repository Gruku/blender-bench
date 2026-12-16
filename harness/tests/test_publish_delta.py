from pathlib import Path

import pytest

from blenderbench.publish_delta import (
    MANIFEST_NAME,
    iter_run_dirs,
    partition,
    read_remote_manifests,
    run_digest,
    write_manifests,
)


def _run(stage: Path, rel: str, files: dict[str, str]) -> Path:
    d = stage / rel
    d.mkdir(parents=True, exist_ok=True)
    for name, body in files.items():
        f = d / name
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(body, encoding="utf-8")
    return d


def test_archived_runs_are_their_own_units(tmp_path: Path):
    _run(tmp_path, "alpha", {"metrics.json": "{}"})
    _run(tmp_path, "_archive/beta", {"metrics.json": "{}"})
    ids = [d.relative_to(tmp_path).as_posix() for d in iter_run_dirs(tmp_path)]
    # _archive itself is never a unit; the run inside it is.
    assert ids == ["_archive/beta", "alpha"]


def test_digest_ignores_mtime_but_tracks_size(tmp_path: Path):
    d = _run(tmp_path, "alpha", {"metrics.json": "{}", "renders/hero.png": "xx"})
    before = run_digest(d)
    (d / "metrics.json").touch()  # mtime changes, bytes do not
    assert run_digest(d) == before
    (d / "renders/hero.png").write_text("xxx", encoding="utf-8")
    assert run_digest(d) != before


def test_digest_excludes_the_manifest_itself(tmp_path: Path):
    d = _run(tmp_path, "alpha", {"metrics.json": "{}"})
    before = run_digest(d)
    (d / MANIFEST_NAME).write_text("deadbeef\n", encoding="utf-8")
    assert run_digest(d) == before


def test_write_manifests_is_idempotent(tmp_path: Path):
    _run(tmp_path, "alpha", {"metrics.json": "{}"})
    first = write_manifests(tmp_path)
    second = write_manifests(tmp_path)
    assert first == second
    assert (tmp_path / "alpha" / MANIFEST_NAME).read_text(encoding="utf-8").strip() == first["alpha"]


def test_partition_uploads_new_and_changed_prunes_absent(tmp_path: Path):
    local = {"alpha": "aaa", "beta": "bbb", "_archive/old": "ccc"}
    remote = {"alpha": "aaa", "beta": "DIFFERENT", "gone": "zzz"}
    upload, prune = partition(local, remote)
    assert upload == ["_archive/old", "beta"]   # new + changed, sorted
    assert prune == ["gone"]                     # remote-only


def test_read_remote_manifests_treats_dash_as_missing():
    parsed = read_remote_manifests("alpha aaa\nbeta -\n\n_archive/old ccc\n")
    assert parsed == {"alpha": "aaa", "beta": "-", "_archive/old": "ccc"}
    # a "-" never equals a real digest, so the run re-uploads
    upload, _ = partition({"beta": "bbb"}, parsed)
    assert upload == ["beta"]


def test_partition_refuses_to_prune_everything_from_an_empty_local(tmp_path: Path):
    with pytest.raises(ValueError, match="empty"):
        partition({}, {"alpha": "aaa"})
