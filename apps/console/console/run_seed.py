# User intent: let the dev PC seed a finished run (just the files a post-process job such as splat needs)
# onto a runner over the LAN, safely: token-only, path-traversal proof, atomic per file, never
# overwriting a finished run with different bytes. runner-workhorse-011 (design §3.2 "Seed").
"""Run seeding: the runner side of `PUT /api/runs/{id}/files/{path}`.

A seeded run is assembled file by file. While `metrics.json` is absent the directory carries a
`.seeding` marker and is not a finished run (the manifest 404s, sync and jobs ignore it);
`metrics.json` is sent last and removes the marker, which is what makes the run finished.
A finished run is immutable here: a PUT either re-sends bytes identical to what is on disk
(idempotent no-op) or is refused with 409.
"""
from __future__ import annotations

import asyncio
import hashlib
import os
import re
import secrets
import shutil
from pathlib import Path

from starlette.concurrency import run_in_threadpool

from . import lan_sync

SEED_MARKER = ".seeding"
# In-flight uploads live here (a dot dir that is never a run: no metrics.json), never inside a run dir,
# so a crash cannot leave stray files in a run that later syncs. Swept on finish of a run and on startup.
TMP_DIRNAME = ".seed-tmp"
SHA_HEADER = "x-content-sha256"
MAX_FILE_BYTES_ENV = "BENCH_SEED_MAX_FILE_BYTES"
MIN_FREE_GB_ENV = "BENCH_SEED_MIN_FREE_GB"
DEFAULT_MAX_FILE_BYTES = 2 * 1024**3
DEFAULT_MIN_FREE_GB = 20.0
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")
_CHUNK = 1 << 20
_MAX_DEPTH = 8
# Windows device names (with or without an extension) cannot be files there.
_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}


class SeedError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _env_number(name: str, default: float) -> float:
    try:
        value = float(os.environ.get(name, "").strip())
    except ValueError:
        return default
    return value if value >= 0 else default


def max_file_bytes() -> int:
    return int(_env_number(MAX_FILE_BYTES_ENV, DEFAULT_MAX_FILE_BYTES))


def min_free_bytes() -> int:
    return int(_env_number(MIN_FREE_GB_ENV, DEFAULT_MIN_FREE_GB) * 1024**3)


def safe_rel_parts(rel: str) -> list[str]:
    """Segments of a POSIX path that stays inside a run dir, else SeedError(400).

    Dotfile segments are refused outright, so the marker (and .sync-style names) can never be written.
    """
    if not rel or len(rel) > 240 or "\\" in rel or "\x00" in rel:
        raise SeedError(400, "unsafe file path")
    parts = rel.split("/")
    if len(parts) > _MAX_DEPTH:
        raise SeedError(400, "file path too deep")
    for seg in parts:
        if (not seg or seg.startswith(".") or ":" in seg or seg.endswith((" ", "."))
                or any(ord(ch) < 32 for ch in seg)):
            raise SeedError(400, "unsafe file path")
        if seg.split(".", 1)[0].casefold() in _RESERVED:
            raise SeedError(400, "reserved file name")
    # The finish rule is the exact name; on a case-insensitive disk "Metrics.JSON" would be the same file.
    if len(parts) == 1 and parts[0].casefold() == "metrics.json" and parts[0] != "metrics.json":
        raise SeedError(400, "non-canonical metrics.json name")
    return parts


def _run_dir(runs_root: Path, run_id: str) -> Path:
    if not lan_sync.is_run_id_shape(run_id):
        raise SeedError(400, "bad run id")
    root = runs_root.resolve()
    run_dir = (root / run_id).resolve()
    if run_dir.parent != root:
        raise SeedError(400, "bad run id")
    return run_dir


def _target(run_dir: Path, parts: list[str]) -> Path:
    dest = run_dir.joinpath(*parts)
    resolved = dest.resolve()
    if not resolved.is_relative_to(run_dir) or resolved == run_dir:
        raise SeedError(400, "unsafe file path")
    return dest


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(_CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def seed_state(runs_root: Path, run_id: str, paths: list[str]) -> dict:
    """What the runner already holds of the requested paths, so an interrupted seed resumes per file."""
    run_dir = _run_dir(runs_root, run_id)
    exists = run_dir.is_dir()
    out: dict = {"run_id": run_id, "exists": exists,
                 "finished": exists and (run_dir / "metrics.json").is_file(),
                 "seeding": exists and (run_dir / SEED_MARKER).is_file(), "files": []}
    for rel in paths:
        target = _target(run_dir, safe_rel_parts(rel))
        if exists and target.is_file():
            out["files"].append({"path": rel, "bytes": target.stat().st_size, "sha256": sha256_file(target)})
    return out


def _prepare(runs_root: Path, run_id: str, parts: list[str], declared: int) -> tuple[Path, Path, bool]:
    """Validate everything knowable before the body is read. Returns (run_dir, dest, finished)."""
    if declared > max_file_bytes():
        raise SeedError(413, f"file of {declared} bytes exceeds the {max_file_bytes()} byte cap")
    run_dir = _run_dir(runs_root, run_id)
    dest = _target(run_dir, parts)
    finished = (run_dir / "metrics.json").is_file()
    if run_dir.exists():
        if finished and not dest.is_file():
            raise SeedError(409, f"run {run_id} is finished here; it cannot gain files by seeding")
        if not finished and not (run_dir / SEED_MARKER).is_file():
            raise SeedError(409, f"{run_id} exists here but is not a seed in progress (a live run?)")
    runs_root.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(runs_root).free
    if free - declared < min_free_bytes():
        raise SeedError(507, f"runner disk too low to seed: {free // 1024**3} GiB free")
    return run_dir, dest, finished


def tmp_dir(runs_root: Path) -> Path:
    return runs_root / TMP_DIRNAME


def sweep_tmp(runs_root: Path, run_id: str | None = None) -> None:
    """Remove leftover upload temp files: this run's (it just finished) or all of them (startup)."""
    root = tmp_dir(runs_root)
    if not root.is_dir():
        return
    for entry in root.iterdir():
        if run_id is None or entry.name.startswith(run_id + "."):
            entry.unlink(missing_ok=True)


# One upload at a time per run: the marker, the finished check and the finish rule are not safe to
# interleave. Entries are dropped when nobody holds or waits on them.
_LOCKS: dict[str, list] = {}


class _RunLock:
    def __init__(self, run_id: str) -> None:
        self.run_id = run_id

    async def __aenter__(self) -> None:
        entry = _LOCKS.setdefault(self.run_id, [asyncio.Lock(), 0])
        entry[1] += 1
        await entry[0].acquire()

    async def __aexit__(self, *exc) -> None:
        entry = _LOCKS[self.run_id]
        entry[0].release()
        entry[1] -= 1
        if entry[1] == 0:
            del _LOCKS[self.run_id]


async def receive_file(request, runs_root: Path, run_id: str, rel: str) -> dict:
    """Store one request body at runs/<id>/<rel>, atomically, verified against X-Content-SHA256."""
    parts = safe_rel_parts(rel)
    sha_expected = request.headers.get(SHA_HEADER, "").strip().lower()
    if not _SHA_RE.match(sha_expected):
        raise SeedError(400, f"{SHA_HEADER} header (sha256 hex) is required")
    try:
        declared = int(request.headers.get("content-length", ""))
    except ValueError:
        raise SeedError(411, "Content-Length is required") from None
    if declared < 0:
        raise SeedError(400, "bad Content-Length")
    async with _RunLock(run_id):
        return await _receive_locked(request, runs_root, run_id, rel, parts, sha_expected, declared)


async def _receive_locked(request, runs_root: Path, run_id: str, rel: str, parts: list[str],
                          sha_expected: str, declared: int) -> dict:
    run_dir, dest, finished = _prepare(runs_root, run_id, parts, declared)
    digest = hashlib.sha256()
    received = 0
    temp: Path | None = None
    out = None
    result = {"run_id": run_id, "path": rel, "bytes": declared, "sha256": sha_expected}
    try:
        if not finished:
            dest.parent.mkdir(parents=True, exist_ok=True)
            marker = run_dir / SEED_MARKER
            if not marker.exists():
                marker.write_text("seeding\n", encoding="utf-8")
            tmp_dir(runs_root).mkdir(parents=True, exist_ok=True)
            temp = tmp_dir(runs_root) / f"{run_id}.{secrets.token_hex(4)}.part"
            out = temp.open("wb")
        # A finished run is only ever matched: the body is hashed and dropped, never stored.
        async for chunk in request.stream():
            received += len(chunk)
            if received > declared:
                raise SeedError(400, "body is longer than Content-Length")
            digest.update(chunk)
            if out is not None:
                await run_in_threadpool(out.write, chunk)
        if received != declared:
            raise SeedError(400, f"body ended after {received} of {declared} bytes")
        if digest.hexdigest() != sha_expected:
            raise SeedError(422, f"sha256 mismatch for {rel}")
        if finished:
            if sha256_file(dest) != sha_expected:
                raise SeedError(409, f"run {run_id} is finished here and {rel} differs; refusing to overwrite")
            return {**result, "status": "unchanged", "finished": True}
        out.close()
        out = None
        os.replace(temp, dest)
        temp = None
    finally:
        if out is not None:
            out.close()
        if temp is not None:
            temp.unlink(missing_ok=True)
    if rel == "metrics.json":
        (run_dir / SEED_MARKER).unlink(missing_ok=True)  # metrics.json last: finished from here on
        sweep_tmp(runs_root, run_id)
    lan_sync.invalidate_fingerprint(run_id)
    return {**result, "status": "written", "finished": rel == "metrics.json"}
