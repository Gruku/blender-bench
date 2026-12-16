"""Download-on-setup task inputs: manifest parsing, checksums, refusal, idempotence.

User intent: large inputs are fetched from a public source and verified, never
committed; a missing fetch must tell the operator what to run. No network here:
sources are file:// URLs to temp files.
"""
import hashlib
import zipfile
from pathlib import Path

import pytest

from blenderbench.contestants import Contestant
from blenderbench.task_assets import (
    FetchError, fetch_assets, is_ready, load_manifest, manifest_for)
from blenderbench.task_inputs import run_refusal
from blenderbench.tasks import load_task

def _load(adir):
    return load_manifest(adir / "fetch.yaml", allow_file_urls=True)


DATA = b"scan-bytes"
SHA = hashlib.sha256(DATA).hexdigest()

TASK = """id: fx-task
title: Fixture
category: modeling
difficulty: 3
start_blend: _assets/fx-task/_fetched/scene.blend
---
Clean it up.
"""


def _setup(tmp_path: Path, sha: str = SHA, prep: bool = False, extract: bool = False):
    tasks = tmp_path / "tasks"
    adir = tasks / "_assets" / "fx-task"
    adir.mkdir(parents=True)
    (tasks / "fx-task.md").write_text(TASK, encoding="utf-8")
    src = tmp_path / "src.bin"
    src.write_bytes(DATA)
    if extract:
        src = tmp_path / "src.zip"
        with zipfile.ZipFile(src, "w") as zf:
            zf.writestr("a.txt", "x")
        sha = hashlib.sha256(src.read_bytes()).hexdigest()
    lines = [
        "license: {name: CC0, evidence_url: 'https://example.org/rec'}",
        "source_page: https://example.org/page",
        f"sources:\n  - {{name: {src.name}, url: '{src.as_uri()}', sha256: '{sha}', extract: {str(extract).lower()}}}",
        "outputs: [scene.blend]",
    ]
    if prep:
        lines.append("prep_script: prep.py")
    (adir / "fetch.yaml").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return tasks, adir


def test_manifest_parses(tmp_path):
    tasks, adir = _setup(tmp_path)
    m = _load(tasks / '_assets' / 'fx-task')
    assert m.id == "fx-task" and m.sources[0].sha256 == SHA
    assert m.fetched_dir == adir / "_fetched" and m.outputs == ("scene.blend",)


@pytest.mark.parametrize("bad,msg", [
    ("sources: []\n", "sources"),
    ("outputs: [../x]\n", "inside _fetched"),
    ("license: {name: CC0}\n", "evidence_url"),
])
def test_manifest_rejects_bad_fields(tmp_path, bad, msg):
    tasks, adir = _setup(tmp_path)
    path = adir / "fetch.yaml"
    path.write_text(path.read_text() + bad, encoding="utf-8")
    with pytest.raises(ValueError, match=msg):
        load_manifest(path, allow_file_urls=True)


def test_bad_sha_rejected(tmp_path):
    tasks, adir = _setup(tmp_path, sha="ab" * 31)
    with pytest.raises(ValueError, match="64 hex"):
        _load(adir)


def test_checksum_mismatch_discards_download(tmp_path):
    tasks, adir = _setup(tmp_path, sha="0" * 64)
    m = _load(adir)
    with pytest.raises(FetchError, match="checksum mismatch"):
        fetch_assets(m, None, log=lambda *_: None)
    assert not (m.downloads_dir / "src.bin").exists()


def test_missing_fetch_refusal_names_command(tmp_path):
    tasks, adir = _setup(tmp_path)
    task = load_task(tasks / "fx-task.md")  # loading must not need the file
    c = Contestant(slug="a/raw", model="x/y", vision=True)
    msg = run_refusal(task, c, "full", tasks)
    assert "bench fetch-assets --task fx-task" in msg
    (adir / "_fetched").mkdir()
    (adir / "_fetched" / "scene.blend").write_bytes(b"BLENDER-fake")
    assert run_refusal(task, c, "full", tasks) is None


class _FakePopen:
    """Stands in for subprocess.Popen: records the command, writes scene.blend."""
    calls: list = []
    rc = 0
    write = True
    fetched = None

    def __init__(self, cmd, **kw):
        type(self).calls.append(cmd)
        if self.write:
            (type(self).fetched / "scene.blend").write_bytes(b"BLENDER-fake")
        self.stdout = iter(["line one\n", "line two\n"])

    def wait(self):
        return self.rc

    def kill(self):
        pass


def _prep_env(tmp_path, monkeypatch, **kw):
    tasks, adir = _setup(tmp_path, prep=True, **kw)
    (adir / "prep.py").write_text("# prep\n", encoding="utf-8")
    fake = tmp_path / "blender.exe"
    fake.write_text("", encoding="utf-8")
    m = _load(adir)
    popen = type("P", (_FakePopen,), {"calls": [], "rc": 0, "write": True,
                                      "fetched": m.fetched_dir})
    monkeypatch.setattr("blenderbench.task_assets.subprocess.Popen", popen)
    return m, fake, popen


def test_idempotent_prep_and_modified_output(tmp_path, monkeypatch):
    m, fake, popen = _prep_env(tmp_path, monkeypatch)
    logs = []
    assert fetch_assets(m, fake, log=logs.append) == "fetched"
    assert "--python-exit-code" in popen.calls[0]
    assert "[prep] line one" in logs
    assert is_ready(m)
    assert fetch_assets(m, fake, log=lambda *_: None) == "ready"
    assert len(popen.calls) == 1
    assert fetch_assets(m, fake, force=True, log=lambda *_: None) == "fetched"
    assert len(popen.calls) == 2
    (m.fetched_dir / "scene.blend").write_bytes(b"tampered")
    assert not is_ready(m)  # a modified output is noticed
    (m.dir / "prep.py").write_text("# changed\n", encoding="utf-8")
    assert not is_ready(m)  # prep change invalidates


def test_prep_failure_reports_tail(tmp_path, monkeypatch):
    m, fake, popen = _prep_env(tmp_path, monkeypatch)
    popen.rc = 1
    with pytest.raises(FetchError, match="line two"):
        fetch_assets(m, fake, log=lambda *_: None)


def test_extracted_tree_removed_after_prep_zip_kept(tmp_path, monkeypatch):
    m, fake, popen = _prep_env(tmp_path, monkeypatch, extract=True)
    fetch_assets(m, fake, log=lambda *_: None)
    assert not (m.downloads_dir / "src0").exists()
    assert (m.downloads_dir / "src.zip").is_file()


def _zip_with(path, names):
    with zipfile.ZipFile(path, "w") as zf:
        for n in names:
            zf.writestr(n, "x")
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.mark.parametrize("evil", ["../x.txt", "/abs.txt", "C:/abs.txt"])
def test_zip_slip_refused(tmp_path, evil):
    tasks, adir = _setup(tmp_path, extract=True)
    src = tmp_path / "src.zip"
    sha = _zip_with(src, ["ok.txt", evil])
    y = (adir / "fetch.yaml").read_text()
    import re
    (adir / "fetch.yaml").write_text(re.sub(r"sha256: '[0-9a-f]+'", f"sha256: '{sha}'", y))
    m = _load(adir)
    with pytest.raises(FetchError, match="unsafe path"):
        fetch_assets(m, None, log=lambda *_: None)
    assert not (m.downloads_dir / "src0").exists()
    assert not (m.downloads_dir / "src0.tmp").exists()
    assert not (tmp_path / "x.txt").exists()


def test_checksum_mismatch_with_extract_leaves_no_dir(tmp_path):
    tasks, adir = _setup(tmp_path, extract=True)
    y = (adir / "fetch.yaml").read_text()
    import re
    (adir / "fetch.yaml").write_text(re.sub(r"sha256: '[0-9a-f]+'", "sha256: '" + "1" * 64 + "'", y))
    m = _load(adir)
    with pytest.raises(FetchError, match="checksum mismatch"):
        fetch_assets(m, None, log=lambda *_: None)
    assert not (m.downloads_dir / "src0").exists()
    assert not (m.downloads_dir / "src.zip").exists()


@pytest.mark.parametrize("bad", ["/x", "\\x", "D:x", "C:/Windows/x", "../x", "a/../../x"])
def test_windows_style_outputs_rejected(tmp_path, bad):
    tasks, adir = _setup(tmp_path)
    path = adir / "fetch.yaml"
    text = path.read_text().replace("outputs: [scene.blend]", f"outputs: ['{bad}']")
    path.write_text(text)
    with pytest.raises(ValueError, match="inside _fetched"):
        _load(adir)


@pytest.mark.parametrize("bad", ["../prep.py", "/etc/prep.py", "_fetched/_downloads/src0/p.py",
                                 "missing.py"])
def test_prep_script_must_be_file_in_task_dir(tmp_path, bad):
    tasks, adir = _setup(tmp_path, prep=True)
    (adir / "prep.py").write_text("#", encoding="utf-8")
    path = adir / "fetch.yaml"
    path.write_text(path.read_text().replace("prep_script: prep.py", f"prep_script: {bad}"))
    with pytest.raises(ValueError, match="prep_script"):
        _load(adir)


def test_committed_manifests_are_https_only(tmp_path):
    tasks, adir = _setup(tmp_path)
    with pytest.raises(ValueError, match="https"):
        load_manifest(adir / "fetch.yaml")  # file:// needs the test-only flag


def test_stale_or_partial_extract_is_redone(tmp_path):
    tasks, adir = _setup(tmp_path, extract=True)
    (adir / "fetch.yaml").write_text(
        (adir / "fetch.yaml").read_text().replace(
            "outputs: [scene.blend]", "outputs: [src0/a.txt]"), encoding="utf-8")
    m = _load(adir)
    with pytest.raises(FetchError, match="outputs are missing"):
        fetch_assets(m, None, log=lambda *_: None)  # no prep: extraction only
    out = m.downloads_dir / "src0"
    assert (out / "a.txt").is_file()
    # partial / stale: marker names another archive and a file is truncated
    (out / ".archive-sha256").write_text("0" * 64)
    (out / "a.txt").write_text("")
    with pytest.raises(FetchError, match="outputs are missing"):
        fetch_assets(m, None, log=lambda *_: None)
    assert (out / "a.txt").read_text() == "x"
    # an interrupted extraction (no marker) is also redone
    (out / ".archive-sha256").unlink()
    (out / "a.txt").write_text("")
    with pytest.raises(FetchError):
        fetch_assets(m, None, log=lambda *_: None)
    assert (out / "a.txt").read_text() == "x"


def test_download_error_cleans_part(tmp_path, monkeypatch):
    import http.client
    tasks, adir = _setup(tmp_path)
    m = _load(adir)

    class Resp:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self, n=-1):
            raise http.client.IncompleteRead(b"par")

    monkeypatch.setattr("blenderbench.task_assets.urllib.request.urlopen",
                        lambda *a, **k: Resp())
    with pytest.raises(FetchError, match="download failed"):
        fetch_assets(m, None, log=lambda *_: None)
    assert not list(m.downloads_dir.glob("*.part"))
