# User intent: the dev PC is the single source of truth for tasks/ and contestants.yaml;
# this module defines that content set + its hash (mirrored in apps/web/lib/runnerContent.ts)
# and applies an uploaded zip of it to this runner safely, treating the upload as hostile.
"""Benchmark content set (tasks + contestants) for dev-PC -> runner sync.

Content = every regular file under ``tasks/`` except any path with a
``_fetched`` segment (large downloads managed per runner by
``bench fetch-assets``), plus ``harness/contestants.yaml``.

Hash = sha256 over the lines ``<posix relpath>\\t<sha256 hex of bytes>\\n``,
sorted by the UTF-8 bytes of the relpath. ``apps/web/lib/runnerContent.ts``
implements the same definition; both test suites pin one shared vector.
"""
from __future__ import annotations

import hashlib
import os
import shutil
import stat
import tempfile
import uuid
import zipfile
import zlib
from dataclasses import dataclass
from pathlib import Path

TASKS_DIR = "tasks"
CONTESTANTS_FILE = "harness/contestants.yaml"
FETCHED_SEGMENT = "_fetched"

MAX_UNCOMPRESSED_BYTES = 300 * 1024 * 1024
MAX_FILES = 5000
# The zip itself; deflate never makes a text-heavy tree bigger than this.
MAX_UPLOAD_BYTES = MAX_UNCOMPRESSED_BYTES + 16 * 1024 * 1024

_CHUNK = 1024 * 1024


class ContentError(ValueError):
    """The upload was refused; the message names why (safe to return to the client)."""


def is_content_path(rel: str) -> bool:
    """True for a POSIX relpath inside the content set (no validation of hostility)."""
    if rel == CONTESTANTS_FILE:
        return True
    parts = rel.split("/")
    return (
        len(parts) >= 2
        and parts[0] == TASKS_DIR
        and FETCHED_SEGMENT not in parts
        and all(p not in ("", ".", "..") for p in parts)
    )


def content_files(root: Path) -> list[str]:
    """Every content-set file under ``root``, as sorted POSIX relpaths.

    Symlinks are never followed or listed: the set is regular files only.
    """
    out: list[str] = []
    tasks = root / TASKS_DIR
    if tasks.is_dir() and not tasks.is_symlink():
        for dirpath, dirnames, filenames in os.walk(tasks, followlinks=False):
            dirnames[:] = [
                d for d in dirnames
                if d != FETCHED_SEGMENT and not os.path.islink(os.path.join(dirpath, d))
            ]
            for name in filenames:
                full = os.path.join(dirpath, name)
                if not stat.S_ISREG(os.lstat(full).st_mode):
                    continue
                rel = Path(full).relative_to(root).as_posix()
                if is_content_path(rel):
                    out.append(rel)
    contestants = root / CONTESTANTS_FILE
    if contestants.is_file() and not contestants.is_symlink():
        out.append(CONTESTANTS_FILE)
    return sorted(out, key=lambda p: p.encode("utf-8"))


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(_CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def hash_entries(entries: dict[str, str]) -> str:
    """The content hash from ``{relpath: sha256 hex}``."""
    digest = hashlib.sha256()
    for rel in sorted(entries, key=lambda p: p.encode("utf-8")):
        digest.update(f"{rel}\t{entries[rel]}\n".encode("utf-8"))
    return digest.hexdigest()


def content_entries(root: Path) -> dict[str, str]:
    """``{relpath: sha256 hex}`` for every content-set file under ``root``."""
    return {rel: _file_sha256(root / rel) for rel in content_files(root)}


def content_hash(root: Path) -> tuple[str, int]:
    """``(hash, file count)`` of the content set under ``root``."""
    entries = content_entries(root)
    return hash_entries(entries), len(entries)


def package_info(root: Path) -> dict:
    """``source_revision`` / ``source_dirty`` from ``root/manifest.json``.

    Never raises: a missing/malformed manifest, a blank or ``"unknown"``
    revision, or a non-bool dirty flag all come back as None.
    """
    import json

    rev = dirty = None
    try:
        data = json.loads((root / "manifest.json").read_text(encoding="utf-8-sig"))
        if isinstance(data, dict):
            r = data.get("source_revision")
            if isinstance(r, str) and r.strip() and r.strip().lower() != "unknown":
                rev = r.strip()
            d = data.get("source_dirty")
            dirty = d if isinstance(d, bool) else None
    except (OSError, ValueError):
        pass
    return {"source_revision": rev, "source_dirty": dirty}


@dataclass
class ApplyResult:
    hash: str
    files: int
    written: list[str]
    deleted: list[str]


def _validate_name(name: str) -> str:
    """Return the safe relpath for a zip entry name, or raise ContentError."""
    if not name or "\x00" in name:
        raise ContentError("empty or NUL-containing entry name")
    if "\\" in name:
        raise ContentError(f"backslash in entry name: {name!r}")
    if name.startswith("/"):
        raise ContentError(f"absolute entry name: {name!r}")
    if ":" in name:
        # Drive letters (C:...) and NTFS alternate data streams (a.md:x).
        raise ContentError(f"colon in entry name: {name!r}")
    rel = name[:-1] if name.endswith("/") else name
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise ContentError(f"unsafe path segment in entry name: {name!r}")
    if FETCHED_SEGMENT in parts:
        raise ContentError(f"_fetched paths are managed per runner: {name!r}")
    return rel


def _is_symlink_entry(info: zipfile.ZipInfo) -> bool:
    mode = info.external_attr >> 16
    return info.create_system == 3 and stat.S_ISLNK(mode)


def _stage(zip_path: Path, staging: Path) -> dict[str, str]:
    """Validate every entry and extract to ``staging``; return ``{relpath: sha256}``."""
    try:
        archive = zipfile.ZipFile(zip_path)
    except zipfile.BadZipFile as exc:
        raise ContentError(f"not a zip archive: {exc}") from None
    with archive:
        infos = archive.infolist()
        if len(infos) > MAX_FILES:
            raise ContentError(f"too many entries ({len(infos)} > {MAX_FILES})")
        seen: set[str] = set()
        files: list[tuple[zipfile.ZipInfo, str]] = []
        declared_total = 0
        for info in infos:
            # orig_filename: on Windows ZipInfo rewrites backslashes to '/'.
            rel = _validate_name(info.orig_filename)
            key = rel.casefold()  # Windows targets are case-insensitive.
            if key in seen:
                raise ContentError(f"duplicate entry: {info.filename!r}")
            seen.add(key)
            if _is_symlink_entry(info):
                raise ContentError(f"symlink entry: {info.filename!r}")
            if info.flag_bits & 0x1:
                raise ContentError(f"encrypted entry: {info.filename!r}")
            if info.is_dir():
                if rel != TASKS_DIR and not is_content_path(rel):
                    raise ContentError(f"directory outside the content set: {info.filename!r}")
                continue
            if not is_content_path(rel):
                raise ContentError(f"entry outside the content set: {info.filename!r}")
            declared_total += info.file_size
            if declared_total > MAX_UNCOMPRESSED_BYTES:
                raise ContentError("upload exceeds the uncompressed size cap")
            files.append((info, rel))
        names = {rel for _, rel in files}
        if CONTESTANTS_FILE not in names:
            raise ContentError(f"upload must contain {CONTESTANTS_FILE}")
        if not any(rel.startswith(f"{TASKS_DIR}/") for rel in names):
            raise ContentError("upload contains no task files")
        # A path that is both a file and a directory prefix of another file.
        dir_prefixes = {"/".join(rel.split("/")[:i]) for rel in names for i in range(1, rel.count("/") + 1)}
        clash = names & dir_prefixes
        if clash:
            raise ContentError(f"path is both a file and a directory: {sorted(clash)[0]!r}")

        hashes: dict[str, str] = {}
        actual_total = 0
        for info, rel in files:
            target = staging / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                digest, written = _extract_bounded(
                    archive, info, target, MAX_UNCOMPRESSED_BYTES - actual_total)
            except (zipfile.BadZipFile, zlib.error, EOFError, NotImplementedError, RuntimeError) as exc:
                # zipfile stops at the declared size, so a header that under-declares
                # an entry surfaces here as a CRC failure.
                raise ContentError(f"corrupt entry {info.filename!r}: {exc}") from None
            if written != info.file_size:
                raise ContentError(f"entry shorter than declared: {info.filename!r}")
            actual_total += written
            hashes[rel] = digest
        return hashes


def _extract_bounded(archive: zipfile.ZipFile, info: zipfile.ZipInfo, target: Path,
                     budget: int) -> tuple[str, int]:
    """Copy one entry, cutting the stream off past its declared size or ``budget``.

    The declared size is attacker-controlled, so the bound is enforced on the
    inflated stream as it is read, never trusted up front.
    """
    digest = hashlib.sha256()
    written = 0
    with archive.open(info) as src, open(target, "wb") as dst:
        while True:
            chunk = src.read(_CHUNK)
            if not chunk:
                break
            written += len(chunk)
            if written > info.file_size or written > budget:
                raise ContentError(f"entry larger than declared: {info.filename!r}")
            digest.update(chunk)
            dst.write(chunk)
    return digest.hexdigest(), written


def _prune_empty_dirs(root: Path, rel_files: list[str]) -> None:
    """Remove now-empty parent dirs of deleted files, never ``tasks/`` itself."""
    tasks = (root / TASKS_DIR).resolve()
    candidates = sorted(
        {(root / rel).parent for rel in rel_files},
        key=lambda p: len(p.parts),
        reverse=True,
    )
    for directory in candidates:
        current = directory
        while current.resolve() != tasks and tasks in current.resolve().parents:
            try:
                current.rmdir()  # fails (kept) unless empty, e.g. holds _fetched/
            except OSError:
                break
            current = current.parent


def apply_content_zip(root: Path, zip_path: Path) -> ApplyResult:
    """Validate ``zip_path`` and make ``root``'s content set match it exactly.

    Everything is extracted to a staging dir first; nothing in ``root`` changes
    unless the whole upload is valid. Then new/changed files are moved in,
    content-set files the upload no longer contains are deleted, and anything
    outside the set (``_fetched/``, runs, config) is never touched.
    """
    state = root / ".runner"
    state.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix="content-staging-", dir=state))
    try:
        incoming = _stage(zip_path, staging)
        current = content_files(root)
        deleted = [rel for rel in current if rel not in incoming]
        for rel in deleted:
            (root / rel).unlink()
        _prune_empty_dirs(root, deleted)

        written: list[str] = []
        for rel in sorted(incoming):
            target = root / rel
            if target.is_file() and not target.is_symlink() and _file_sha256(target) == incoming[rel]:
                continue
            if target.is_symlink() or target.is_dir():
                raise ContentError(f"cannot replace non-file at {rel!r}")
            target.parent.mkdir(parents=True, exist_ok=True)
            # Same volume as staging (.runner/ is under root), so this is a rename.
            tmp = target.with_name(f".{target.name}.{uuid.uuid4().hex}.tmp")
            shutil.move(str(staging / rel), str(tmp))
            os.replace(tmp, target)
            written.append(rel)

        new_hash, count = content_hash(root)
        return ApplyResult(hash=new_hash, files=count, written=written, deleted=deleted)
    finally:
        shutil.rmtree(staging, ignore_errors=True)
