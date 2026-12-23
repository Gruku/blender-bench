import io
import re
import subprocess
import zipfile

import pytest

from blenderbench import cli
from blenderbench.public_scan import PRIVATE_MARKER, Allowances, PublicScanner

GOOGLE_KEY = "AQ." + "0" * 50
NOREPLY = "1+dev@users.noreply.github.com"


def git(repo, *args, email=NOREPLY):
    subprocess.run(["git", "-C", str(repo), "-c", "user.name=Dev", "-c", f"user.email={email}",
                    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", *args], check=True, capture_output=True)


@pytest.fixture
def repo(tmp_path):
    git(tmp_path, "init", "-q")
    commit(tmp_path, "readme.md", "hello")
    return tmp_path


def commit(repo, name, text, message="change", **kw):
    path = repo / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", message, **kw)


def patterns(repo, **kw):
    scanner = PublicScanner(**kw)
    scanner.scan_history(repo)
    return {f.pattern for f in scanner.report.findings}


def test_clean_history_has_no_findings(repo):
    assert patterns(repo) == set()


def test_a_key_removed_by_a_later_commit_is_still_found(repo):
    commit(repo, "config.py", f"KEY = '{GOOGLE_KEY}'")
    commit(repo, "config.py", "KEY = ''")
    assert patterns(repo) == {"google-auth-key"}


def test_keys_are_found_in_test_files_too(repo):
    commit(repo, "tests/test_x.py", f"KEY = '{GOOGLE_KEY}'")
    assert patterns(repo) == {"google-auth-key"}


def test_a_local_credential_without_a_known_shape_is_found(repo):
    commit(repo, "tests/test_x.py", "value = 'plain-looking-credential'")
    assert patterns(repo, credentials=["plain-looking-credential"]) == {"known-secret-value"}


def test_commit_messages_and_personal_commit_emails_are_checked(repo):
    commit(repo, "a.txt", "a", message=f"use {GOOGLE_KEY}", email="dev@example.com")
    assert patterns(repo) == {"google-auth-key", "commit-email"}


def test_private_markers_are_found_in_utf16_and_cannot_be_allowed(repo):
    (repo / "meta.bin").write_bytes("C:/x/Secretname".encode("utf-16-le"))
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "binary")
    blob = subprocess.check_output(["git", "-C", str(repo), "rev-parse", "HEAD:meta.bin"], text=True).strip()
    allowed = Allowances.parse(f"blob:{blob} {PRIVATE_MARKER}\nmeta.bin {PRIVATE_MARKER}")
    assert patterns(repo, markers=[re.compile(rb"secretname", re.I)], allowed=allowed) == {PRIVATE_MARKER}


def test_personal_details_count_in_source_but_not_in_test_samples(repo):
    commit(repo, "tests/test_paths.py", "p = '192.168.7.21'")
    assert patterns(repo) == set()
    commit(repo, "deploy.py", "p = '192.168.7.21'")
    assert patterns(repo) == {"private-ip"}
    assert patterns(repo, allowed=Allowances.parse("deploy.py private-ip  # example")) == set()


def test_a_path_allowance_never_covers_a_key(repo):
    commit(repo, "config.py", f"KEY = '{GOOGLE_KEY}'")
    assert patterns(repo, allowed=Allowances.parse("config.py google-auth-key")) == {"google-auth-key"}


def test_keys_inside_nested_release_archives_are_found():
    inner, outer = io.BytesIO(), io.BytesIO()
    with zipfile.ZipFile(inner, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("app/settings.json", f'{{"k": "{GOOGLE_KEY}"}}')
    with zipfile.ZipFile(outer, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("inner.zip", inner.getvalue())
    scanner = PublicScanner()
    scanner.scan_bytes(outer.getvalue(), "release.zip")
    assert {f.where for f in scanner.report.findings} == {"release.zip!inner.zip!app/settings.json"}


def test_command_fails_on_a_finding_without_printing_the_value(repo, capsys, monkeypatch, tmp_path_factory):
    monkeypatch.setenv("BENCH_PRIVATE_MARKERS_FILE", str(tmp_path_factory.mktemp("m") / "none.txt"))
    assert cli.main(["scan-public", "--repo", str(repo)]) == 0
    assert cli.main(["scan-public", "--repo", str(repo), "--require-markers"]) == 2
    commit(repo, "config.py", f"KEY = '{GOOGLE_KEY}'")
    assert cli.main(["scan-public", "--repo", str(repo)]) == 1
    out = capsys.readouterr().out
    assert "google-auth-key: config.py:1" in out
    assert GOOGLE_KEY not in out


def test_a_shallow_clone_is_refused(repo, tmp_path_factory):
    commit(repo, "b.txt", "b")
    clone = tmp_path_factory.mktemp("clone") / "shallow"
    subprocess.run(["git", "clone", "-q", "--depth", "1", repo.as_uri(), str(clone)], check=True, capture_output=True)
    assert cli.main(["scan-public", "--repo", str(clone)]) == 2
