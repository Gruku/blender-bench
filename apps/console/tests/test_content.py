# User intent: pin the content-sync contract (shared hash vector with apps/web) and prove
# PUT /api/content applies a good upload exactly and refuses every hostile one untouched.
import io
import stat
import zipfile

import pytest
from fastapi.testclient import TestClient

import console.app as appmod
from console.app import app
from console.content import content_hash

# Shared with apps/web/lib/runnerContent.test.ts — change both or neither.
VECTOR_TREE = {
    "tasks/a.md": b"alpha\n",
    "tasks/B.md": b"beta\n",
    "tasks/_plan.yaml": b"plan: 1\n",
    "tasks/_assets/x/ref.txt": b"ref",
    "tasks/_assets/x/_fetched/big.bin": b"ignored",
    "harness/contestants.yaml": b"contestants: []\n",
    "harness/config.toml": b"x = 1\n",
}
VECTOR_HASH = "708c9bf5b1187a94c0bb70d8047854d124290713e0a537f9fbe405046716d2d0"
VECTOR_FILES = 5


def write_tree(root, tree):
    for rel, data in tree.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)


def make_zip(entries):
    """entries: list of (name, bytes) or (ZipInfo, bytes)."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries:
            if isinstance(name, str):
                info = zipfile.ZipInfo(name)
                info.filename = name  # keep backslashes raw (ZipInfo rewrites os.sep)
                info.compress_type = zipfile.ZIP_DEFLATED
                name = info
            zf.writestr(name, data)
    return buf.getvalue()


def content_entries(tree):
    return [(k, v) for k, v in tree.items()
            if k.startswith("tasks/") and "_fetched" not in k.split("/")
            or k == "harness/contestants.yaml"]


@pytest.fixture
def repo(tmp_path, monkeypatch):
    write_tree(tmp_path, VECTOR_TREE)
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.delenv("BENCH_RUNNER_TOKEN", raising=False)
    return tmp_path


@pytest.fixture
def client(repo):
    return TestClient(app)


def put(client, body, headers=None):
    return client.put("/api/content", content=body,
                      headers={"content-type": "application/zip", **(headers or {})})


def test_shared_hash_vector(repo):
    assert content_hash(repo) == (VECTOR_HASH, VECTOR_FILES)


def test_get_content(client):
    r = client.get("/api/content")
    assert r.status_code == 200
    assert r.json() == {"hash": VECTOR_HASH, "files": VECTOR_FILES,
                        "package_revision": None, "package_dirty": None}


def test_get_content_entries(client, repo):
    from console.content import hash_entries
    j = client.get("/api/content?entries=1").json()
    assert hash_entries(j["entries"]) == j["hash"] == VECTOR_HASH
    assert len(j["entries"]) == VECTOR_FILES
    assert not any("_fetched" in k for k in j["entries"])


def _manifest(repo, raw: bytes):
    (repo / "manifest.json").write_bytes(raw)


def test_package_info_reported_with_bom(client, repo):
    _manifest(repo, "﻿".encode("utf-8") + b'{"source_revision": "abc1234", "source_dirty": true}')
    j = client.get("/api/content").json()
    assert j["package_revision"] == "abc1234" and j["package_dirty"] is True


@pytest.mark.parametrize("raw", [b'{"source_revision": "unknown", "source_dirty": "yes"}',
                                 b'{"source_revision": "  "}', b"{not json"])
def test_package_info_unusable_is_none(client, repo, raw):
    _manifest(repo, raw)
    j = client.get("/api/content").json()
    assert j["package_revision"] is None and j["package_dirty"] is None


def test_put_requires_runner_token(client, monkeypatch):
    monkeypatch.setenv("BENCH_RUNNER_TOKEN", "secret")
    body = make_zip(content_entries(VECTOR_TREE))
    assert put(client, body).status_code == 401
    assert put(client, body, {"X-Blender-Bench-Token": "secret"}).status_code == 200


def test_put_same_content_is_noop(client, repo):
    r = put(client, make_zip(content_entries(VECTOR_TREE)))
    assert r.status_code == 200, r.text
    assert r.json()["hash"] == VECTOR_HASH
    assert r.json()["written"] == [] and r.json()["deleted"] == []


def test_put_applies_changes_and_deletions(client, repo):
    tree = dict(VECTOR_TREE)
    tree["tasks/a.md"] = b"alpha v2\n"
    tree["tasks/_assets/y/new.png"] = b"\x89PNG"
    del tree["tasks/B.md"]
    del tree["tasks/_assets/x/ref.txt"]
    (repo / "runs").mkdir()
    (repo / "runs" / "keep.txt").write_text("run")

    r = put(client, make_zip(content_entries(tree)))
    assert r.status_code == 200, r.text
    body = r.json()
    assert sorted(body["written"]) == ["tasks/_assets/y/new.png", "tasks/a.md"]
    assert sorted(body["deleted"]) == ["tasks/B.md", "tasks/_assets/x/ref.txt"]

    assert (repo / "tasks/a.md").read_bytes() == b"alpha v2\n"
    assert (repo / "tasks/_assets/y/new.png").read_bytes() == b"\x89PNG"
    assert not (repo / "tasks/B.md").exists()
    assert not (repo / "tasks/_assets/x/ref.txt").exists()
    # _fetched and everything outside the content set survive untouched.
    assert (repo / "tasks/_assets/x/_fetched/big.bin").read_bytes() == b"ignored"
    assert (repo / "harness/config.toml").read_bytes() == b"x = 1\n"
    assert (repo / "runs/keep.txt").read_text() == "run"
    # The response hash is the new local hash, and the next GET agrees.
    assert client.get("/api/content").json()["hash"] == body["hash"]
    assert body["hash"] != VECTOR_HASH
    # No staging/upload leftovers.
    assert [p.name for p in (repo / ".runner").iterdir()] == []


def test_put_prunes_emptied_dirs_but_keeps_fetched_parent(client, repo):
    tree = {k: v for k, v in VECTOR_TREE.items() if k != "tasks/_assets/x/ref.txt"}
    tree["tasks/_assets/z/only.txt"] = b"z"
    write_tree(repo, {"tasks/_assets/z/only.txt": b"z", "tasks/_assets/w/gone.txt": b"w"})
    r = put(client, make_zip(content_entries(tree)))
    assert r.status_code == 200, r.text
    assert not (repo / "tasks/_assets/w").exists()
    assert (repo / "tasks/_assets/x/_fetched/big.bin").exists()


def _refused(client, repo, body, fragment):
    before = content_hash(repo)
    r = put(client, body)
    assert r.status_code in (400, 413), r.text
    assert fragment in r.json()["error"]
    assert content_hash(repo) == before
    assert (repo / "tasks/_assets/x/_fetched/big.bin").exists()


GOOD = content_entries(VECTOR_TREE)


@pytest.mark.parametrize("name,fragment", [
    ("/etc/passwd", "absolute"),
    ("C:/Windows/x.md", "colon"),
    ("tasks/a.md:stream", "colon"),
    ("tasks/../evil.md", "unsafe path"),
    ("../tasks/evil.md", "unsafe path"),
    ("tasks/./a2.md", "unsafe path"),
    ("tasks//x.md", "unsafe path"),
    ("tasks\\..\\evil.md", "backslash"),
    ("tasks/_assets/x/_fetched/big.bin", "_fetched"),
    ("harness/config.toml", "outside the content set"),
    ("evil.md", "outside the content set"),
    ("data/votes.jsonl", "outside the content set"),
])
def test_put_rejects_bad_names(client, repo, name, fragment):
    _refused(client, repo, make_zip(GOOD + [(name, b"x")]), fragment)


def test_put_rejects_duplicate_names(client, repo):
    _refused(client, repo, make_zip(GOOD + [("tasks/A.md", b"dup")]), "duplicate")
    _refused(client, repo, make_zip(GOOD + [("tasks/a.md", b"dup")]), "duplicate")


def test_put_rejects_symlink_entry(client, repo):
    info = zipfile.ZipInfo("tasks/link.md")
    info.create_system = 3
    info.external_attr = (stat.S_IFLNK | 0o777) << 16
    _refused(client, repo, make_zip(GOOD + [(info, b"/etc/passwd")]), "symlink")


def test_put_rejects_missing_contestants_and_tasks(client, repo):
    _refused(client, repo, make_zip([("tasks/a.md", b"a")]), "contestants.yaml")
    _refused(client, repo, make_zip([("harness/contestants.yaml", b"c: []\n")]), "no task files")


def test_put_rejects_file_dir_clash(client, repo):
    _refused(client, repo, make_zip(GOOD + [("tasks/q", b"f"), ("tasks/q/r.md", b"r")]),
             "both a file and a directory")


def test_put_rejects_not_a_zip(client, repo):
    _refused(client, repo, b"not a zip at all", "not a zip")


def test_put_rejects_too_many_entries(client, repo, monkeypatch):
    monkeypatch.setattr(appmod.content_sync, "MAX_FILES", 5)
    entries = GOOD + [(f"tasks/n{i}.md", b"x") for i in range(3)]
    _refused(client, repo, make_zip(entries), "too many entries")


def test_put_rejects_oversized_total(client, repo, monkeypatch):
    monkeypatch.setattr(appmod.content_sync, "MAX_UNCOMPRESSED_BYTES", 64)
    _refused(client, repo, make_zip(GOOD + [("tasks/big.md", b"x" * 100)]), "size cap")


def test_put_rejects_oversized_upload(client, repo, monkeypatch):
    monkeypatch.setattr(appmod.content_sync, "MAX_UPLOAD_BYTES", 10)
    _refused(client, repo, make_zip(GOOD), "too large")


def test_put_rejects_entry_larger_than_declared(client, repo):
    """A lying header (declared size < real stream) is cut off while inflating."""
    body = bytearray(make_zip(GOOD + [("tasks/liar.md", b"y" * 4096)]))
    # Patch the declared uncompressed size of tasks/liar.md in the central
    # directory (what zipfile trusts) down to 16 bytes.
    with zipfile.ZipFile(io.BytesIO(bytes(body))) as zf:
        info = zf.getinfo("tasks/liar.md")
    cd_sig = b"PK\x01\x02"
    name = b"tasks/liar.md"
    idx = 0
    while True:
        idx = body.index(cd_sig, idx)
        name_len = int.from_bytes(body[idx + 28:idx + 30], "little")
        if body[idx + 46:idx + 46 + name_len] == name:
            break
        idx += 4
    assert int.from_bytes(body[idx + 24:idx + 28], "little") == info.file_size
    body[idx + 24:idx + 28] = (16).to_bytes(4, "little")
    _refused(client, repo, bytes(body), "corrupt entry")
