"""Checks everything a public repository exposes: every file version in its history, commit details and release files."""

import io
import os
import re
import subprocess
import zipfile
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path

from .transcript_safety import known_secret_values, privacy_findings, scan_text

ALLOW_FILE = ".public-scan-allow"
MARKERS_ENV = "BENCH_PRIVATE_MARKERS_FILE"
DEFAULT_MARKERS = Path.home() / ".blender-bench" / "private-markers.txt"
PRIVATE_MARKER = "private-marker"
UNREADABLE_ARCHIVE = "unreadable-archive"
COMMIT_EMAIL = "commit-email"
MAX_ARCHIVE_DEPTH = 3
MIN_CREDENTIAL_LENGTH = 12
ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"

_TEST_PATH = re.compile(r"(?:^|/)(?:tests?|__fixtures__|fixtures)/|(?:^|/)test_[^/]+\.py$|\.test\.[cm]?[jt]sx?$|/fixtures\.rs$")
_NOREPLY = re.compile(r"@users\.noreply\.github\.com$|^noreply@github\.com$", re.IGNORECASE)


@dataclass(frozen=True, order=True)
class PublicFinding:
    where: str
    pattern: str
    line: int
    blob: str = ""


@dataclass
class Report:
    findings: set[PublicFinding] = field(default_factory=set)
    checked: int = 0
    not_inspected: set[str] = field(default_factory=set)


@dataclass(frozen=True)
class Allowances:
    blobs: frozenset[tuple[str, str]] = frozenset()
    paths: frozenset[tuple[str, str]] = frozenset()

    @classmethod
    def parse(cls, text: str) -> "Allowances":
        blobs, paths = set(), set()
        for raw in text.splitlines():
            entry = raw.split("#", 1)[0].split()
            if not entry:
                continue
            if len(entry) != 2:
                raise ValueError(f"{ALLOW_FILE}: expected '<path or blob:sha> <pattern>', got {raw!r}")
            target, pattern = entry
            if target.startswith("blob:"):
                blobs.add((target.removeprefix("blob:"), pattern))
            else:
                paths.add((target, pattern))
        return cls(frozenset(blobs), frozenset(paths))


def load_markers(path: Path | None = None) -> list[re.Pattern[bytes]]:
    path = path or Path(os.environ.get(MARKERS_ENV) or DEFAULT_MARKERS)
    if not path.is_file():
        return []
    lines = (line.strip() for line in path.read_text(encoding="utf-8").splitlines())
    return [re.compile(line.encode(), re.IGNORECASE) for line in lines if line and not line.startswith("#")]


def local_credentials(env=None) -> list[str]:
    return [v for v in known_secret_values(os.environ if env is None else env) if len(v) >= MIN_CREDENTIAL_LENGTH]


class PublicScanner:
    def __init__(self, credentials: Iterable[str] = (), markers: Iterable[re.Pattern[bytes]] = (),
                 allowed: Allowances = Allowances()):
        self.credentials = list(credentials)
        self.markers = list(markers)
        self.allowed = allowed
        self.report = Report()

    def _add(self, where: str, path: str, pattern: str, line: int, blob: str) -> None:
        if pattern != PRIVATE_MARKER and (blob, pattern) in self.allowed.blobs:
            return
        self.report.findings.add(PublicFinding(where, pattern, line, blob))

    def scan_bytes(self, data: bytes, path: str, *, where: str | None = None, blob: str = "", depth: int = 0) -> None:
        where = where or path
        self.report.checked += 1
        if data.startswith(ZSTD_MAGIC):
            unpacked = _unzstd(data)
            if unpacked is None:
                self.report.not_inspected.add(where)
            else:
                data = unpacked
        plain = data.replace(b"\0", b"")
        for marker in self.markers:
            match = marker.search(plain)
            if match:
                self._add(where, path, PRIVATE_MARKER, plain.count(b"\n", 0, match.start()) + 1, blob)
        try:
            text, binary = data.decode("utf-8"), b"\0" in data
        except UnicodeDecodeError:
            text, binary = plain.decode("latin-1"), True
        is_test = bool(_TEST_PATH.search(path))
        for finding in scan_text(text, self.credentials):
            if not (is_test and finding.pattern == "authorization-bearer"):
                self._add(where, path, finding.pattern, finding.line, blob)
        if not is_test and not binary:
            for finding in privacy_findings(text):
                if (path, finding.pattern) not in self.allowed.paths:
                    self._add(where, path, finding.pattern, finding.line, blob)
        if data.startswith(b"PK\x03\x04") and depth < MAX_ARCHIVE_DEPTH:
            self._scan_archive(data, path, where, blob, depth)

    def _scan_archive(self, data: bytes, path: str, where: str, blob: str, depth: int) -> None:
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                for name in archive.namelist():
                    self.scan_bytes(archive.read(name), name, where=f"{where}!{name}", blob=blob, depth=depth + 1)
        except (zipfile.BadZipFile, RuntimeError, NotImplementedError):
            self._add(where, path, UNREADABLE_ARCHIVE, 0, blob)

    def scan_history(self, repo: Path, rev: str = "HEAD") -> None:
        for sha, path, data in _blobs(repo, rev):
            self.scan_bytes(data, path, blob=sha)
        for commit, emails, message in _commits(repo, rev):
            where = f"commit {commit[:10]}"
            self.scan_bytes(message, where)
            if any(not _NOREPLY.search(email) for email in emails):
                self._add(where, where, COMMIT_EMAIL, 0, "")


def _unzstd(data: bytes) -> bytes | None:
    try:
        from compression import zstd
        return zstd.decompress(data)
    except ImportError:
        pass
    try:
        import zstandard
    except ImportError:
        return None
    with zstandard.ZstdDecompressor().stream_reader(io.BytesIO(data)) as reader:
        return reader.read()


def _git(repo: Path, *args: str) -> bytes:
    done = subprocess.run(["git", "-C", str(repo), *args], capture_output=True)
    if done.returncode:
        raise RuntimeError(done.stderr.decode("utf-8", "replace").strip())
    return done.stdout


def _blobs(repo: Path, rev: str) -> Iterator[tuple[str, str, bytes]]:
    if _git(repo, "rev-parse", "--is-shallow-repository").strip() == b"true":
        raise RuntimeError("this clone is shallow, so older commits cannot be checked; fetch the full history first")
    listed = _git(repo, "-c", "core.quotepath=off", "rev-list", "--objects", "--end-of-options", rev, "--")
    names: dict[str, str] = {}
    for line in listed.decode("utf-8", "replace").splitlines():
        sha, _, path = line.partition(" ")
        names.setdefault(sha, path)
    with subprocess.Popen(["git", "-C", str(repo), "cat-file", "--batch"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as reader:
        for sha, path in names.items():
            reader.stdin.write(sha.encode() + b"\n")
            reader.stdin.flush()
            _sha, kind, size = reader.stdout.readline().split()
            data = reader.stdout.read(int(size))
            reader.stdout.read(1)
            if kind == b"blob":
                yield sha, path, data
        reader.stdin.close()


def _commits(repo: Path, rev: str) -> Iterator[tuple[str, tuple[str, str], bytes]]:
    log = _git(repo, "log", "-z", "--format=%H%x1f%ae%x1f%ce%x1f%an%n%cn%n%B", "--end-of-options", rev, "--")
    for record in filter(None, log.split(b"\0")):
        sha, author, committer, message = record.split(b"\x1f", 3)
        yield sha.decode(), (author.decode("utf-8", "replace"), committer.decode("utf-8", "replace")), message
