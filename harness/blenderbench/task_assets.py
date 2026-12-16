"""Download-on-setup task inputs: manifest, fetch, verify, prepare.

User intent: large task inputs (a high-res 3D scan is tens to hundreds of MB) must
not live in git, yet anyone cloning the public repo must get identical inputs. A
committed manifest (`tasks/_assets/<id>/fetch.yaml`) names the public source, its
sha256 and licence, plus an optional deterministic Blender prep script that turns
the download into the task's start scene. `bench fetch-assets` runs it; outputs
land in the gitignored `_fetched/` directory beside the manifest.
"""
import collections
import hashlib
import http.client
import json
import shutil
import subprocess
import threading
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path

import yaml

MANIFEST_NAME = "fetch.yaml"
FETCHED_DIRNAME = "_fetched"
DOWNLOADS_DIRNAME = "_downloads"
STAMP_NAME = ".fetch-stamp.json"
ASSETS_DIRNAME = "_assets"
PREP_TIMEOUT_S = 3600


class FetchError(Exception):
    """A fetch/verify/prep failure with an operator-readable message."""


@dataclass(frozen=True)
class Source:
    name: str          # file name under _downloads/
    url: str           # https://, http:// or file://
    sha256: str
    extract: bool = False   # unzip into _downloads/src<N>/ (N = source index)


@dataclass(frozen=True)
class AssetManifest:
    id: str
    dir: Path
    sources: tuple[Source, ...]
    license: dict
    source_page: str
    prep_script: str | None
    outputs: tuple[str, ...]   # paths relative to _fetched/

    @property
    def fetched_dir(self) -> Path:
        return self.dir / FETCHED_DIRNAME

    @property
    def downloads_dir(self) -> Path:
        return self.fetched_dir / DOWNLOADS_DIRNAME


def _require(raw: dict, key: str, path: Path):
    if not raw.get(key):
        raise ValueError(f"{path}: missing required field {key!r}")
    return raw[key]


def _unsafe_rel(rel: str) -> bool:
    """True for absolute, rooted, drive-qualified or parent-escaping paths on any OS."""
    return (not rel or rel[0] in "/\\" or ":" in rel
            or ".." in rel.replace("\\", "/").split("/"))


def load_manifest(path: Path, *, allow_file_urls: bool = False) -> AssetManifest:
    """Parse a fetch.yaml. `file://` sources are test-only (allow_file_urls)."""
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"{path}: manifest must be a mapping")
    lic = _require(raw, "license", path)
    if not isinstance(lic, dict) or not lic.get("name") or not lic.get("evidence_url"):
        raise ValueError(f"{path}: license needs 'name' and 'evidence_url'")
    sources = []
    for i, s in enumerate(_require(raw, "sources", path)):
        for k in ("name", "url", "sha256"):
            if not isinstance(s, dict) or not s.get(k):
                raise ValueError(f"{path}: sources[{i}] missing {k!r} (quote sha256 values)")
        name = str(s["name"])
        if Path(name).name != name:
            raise ValueError(f"{path}: sources[{i}].name must be a bare file name")
        sha = str(s["sha256"]).lower()
        if len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha):
            raise ValueError(f"{path}: sources[{i}].sha256 must be 64 hex chars")
        url = str(s["url"])
        schemes = ("https://", "file://") if allow_file_urls else ("https://",)
        if not url.startswith(schemes):
            raise ValueError(f"{path}: sources[{i}].url must be https")
        sources.append(Source(name, url, sha, bool(s.get("extract", False))))
    outputs = tuple(str(o) for o in _require(raw, "outputs", path))
    fetched = path.parent / FETCHED_DIRNAME
    for o in outputs:
        if _unsafe_rel(o) or not (fetched / o).resolve().is_relative_to(fetched.resolve()):
            raise ValueError(f"{path}: output {o!r} must stay inside _fetched/")
    prep = raw.get("prep_script")
    if prep:
        prep = str(prep)
        if Path(prep).name != prep or _unsafe_rel(prep) or not (path.parent / prep).is_file():
            raise ValueError(
                f"{path}: prep_script must be a file name inside {path.parent.name}/")
    return AssetManifest(
        id=path.parent.name, dir=path.parent, sources=tuple(sources), license=lic,
        source_page=str(_require(raw, "source_page", path)),
        prep_script=prep or None, outputs=outputs)


def manifest_for(task_id: str, tasks_root: Path) -> Path | None:
    p = tasks_root / ASSETS_DIRNAME / task_id / MANIFEST_NAME
    return p if p.is_file() else None


def all_manifests(tasks_root: Path) -> list[Path]:
    return sorted((tasks_root / ASSETS_DIRNAME).glob(f"*/{MANIFEST_NAME}"))


def missing_fetch_hint(task, rel: str, tasks_root: Path) -> str | None:
    """Operator message when `rel` is a not-yet-fetched output, else None."""
    parts = Path(rel).parts
    if len(parts) < 4 or parts[0] != ASSETS_DIRNAME or parts[2] != FETCHED_DIRNAME:
        return None
    if not (tasks_root / ASSETS_DIRNAME / parts[1] / MANIFEST_NAME).is_file():
        return None
    return (f"task '{task.id}' needs a downloaded input that is not set up yet "
            f"({rel}). Run: uv run bench fetch-assets --task {parts[1]}")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _download(url: str, dest: Path) -> None:
    part = dest.with_name(dest.name + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "blender-bench-fetch"})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp, part.open("wb") as out:
            shutil.copyfileobj(resp, out, 1 << 20)
        part.replace(dest)
    except (OSError, http.client.HTTPException) as exc:
        part.unlink(missing_ok=True)
        raise FetchError(f"download failed for {url}: {exc!r}") from exc


def _safe_extract(archive: Path, dest: Path) -> None:
    root = dest.resolve()
    with zipfile.ZipFile(archive) as zf:
        for info in zf.infolist():
            name = info.filename
            if _unsafe_rel(name) or not (dest / name).resolve().is_relative_to(root):
                raise FetchError(f"{archive.name}: unsafe path in archive: {name}")
        zf.extractall(dest)


EXTRACT_MARKER = ".archive-sha256"


def _extract_dir(manifest: AssetManifest, index: int) -> Path:
    return manifest.downloads_dir / f"src{index}"  # short: Windows path length


def _ensure_extracted(manifest: AssetManifest, index: int, src: Source, log) -> None:
    """Extract atomically; re-extract when the marker is missing or names another archive."""
    out = _extract_dir(manifest, index)
    marker = out / EXTRACT_MARKER
    if marker.is_file() and marker.read_text(encoding="utf-8").strip() == src.sha256:
        return
    shutil.rmtree(out, ignore_errors=True)
    tmp = manifest.downloads_dir / f"src{index}.tmp"
    shutil.rmtree(tmp, ignore_errors=True)
    log(f"extracting {src.name}")
    try:
        _safe_extract(manifest.downloads_dir / src.name, tmp)
        (tmp / EXTRACT_MARKER).write_text(src.sha256, encoding="utf-8")
        tmp.rename(out)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise


def _input_digest(manifest: AssetManifest) -> str:
    h = hashlib.sha256((manifest.dir / MANIFEST_NAME).read_bytes())
    if manifest.prep_script:
        h.update((manifest.dir / manifest.prep_script).read_bytes())
    return h.hexdigest()


def _outputs_present(manifest: AssetManifest) -> bool:
    return all((manifest.fetched_dir / o).is_file() for o in manifest.outputs)


def _output_hashes(manifest: AssetManifest) -> dict:
    return {o: sha256_file(manifest.fetched_dir / o) for o in manifest.outputs}


def is_ready(manifest: AssetManifest) -> bool:
    """Up to date: same manifest+script, outputs present and unmodified."""
    try:
        recorded = json.loads(
            (manifest.fetched_dir / STAMP_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return (recorded.get("input_digest") == _input_digest(manifest)
            and _outputs_present(manifest)
            and recorded.get("outputs") == _output_hashes(manifest))


def _run_prep(cmd: list[str], log) -> None:
    """Run the prep, echoing its output with a prefix so long preps show progress."""
    tail: collections.deque = collections.deque(maxlen=15)
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, errors="replace")
    timed_out = []

    def _kill():
        timed_out.append(True)
        proc.kill()

    timer = threading.Timer(PREP_TIMEOUT_S, _kill)
    timer.start()
    try:
        for line in proc.stdout:
            line = line.rstrip()
            tail.append(line)
            log(f"[prep] {line}")
        rc = proc.wait()
    finally:
        timer.cancel()
    if timed_out:
        raise FetchError(f"prep script timed out after {PREP_TIMEOUT_S}s")
    if rc != 0:
        raise FetchError("prep script failed:\n" + "\n".join(tail))


def fetch_assets(manifest: AssetManifest, blender_exe: Path | None, *,
                 force: bool = False, log=print) -> str:
    """Download, verify, prepare. Returns 'ready' (already done) or 'fetched'.

    The (large) zip stays cached in _downloads/; extracted trees are removed
    once the prep succeeds, and --force re-extracts.
    """
    if not force and is_ready(manifest):
        return "ready"
    manifest.downloads_dir.mkdir(parents=True, exist_ok=True)
    for i, src in enumerate(manifest.sources):
        dest = manifest.downloads_dir / src.name
        if not (dest.is_file() and sha256_file(dest) == src.sha256):
            dest.unlink(missing_ok=True)
            shutil.rmtree(_extract_dir(manifest, i), ignore_errors=True)
            log(f"downloading {src.name} <- {src.url}")
            _download(src.url, dest)
            got = sha256_file(dest)
            if got != src.sha256:
                dest.unlink(missing_ok=True)
                raise FetchError(
                    f"checksum mismatch for {src.name}: expected {src.sha256}, got {got}. "
                    f"The file was discarded; the source may have changed.")
        if force:
            shutil.rmtree(_extract_dir(manifest, i), ignore_errors=True)
        if src.extract:
            _ensure_extracted(manifest, i, src, log)
    if manifest.prep_script:
        if blender_exe is None or not Path(blender_exe).is_file():
            raise FetchError(f"Blender not found: {blender_exe}")
        script = manifest.dir / manifest.prep_script
        for o in manifest.outputs:
            (manifest.fetched_dir / o).unlink(missing_ok=True)
        log(f"preparing with {script.name} (Blender, headless)")
        _run_prep([str(blender_exe), "--factory-startup", "--background",
                   "--python-exit-code", "1", "--python", str(script), "--",
                   str(manifest.downloads_dir), str(manifest.fetched_dir)], log)
        if not _outputs_present(manifest):
            raise FetchError("prep script finished but declared outputs are missing")
        for i, src in enumerate(manifest.sources):
            if src.extract:
                shutil.rmtree(_extract_dir(manifest, i), ignore_errors=True)
    elif not _outputs_present(manifest):
        raise FetchError("no prep script and declared outputs are missing")
    (manifest.fetched_dir / STAMP_NAME).write_text(
        json.dumps({"input_digest": _input_digest(manifest),
                    "outputs": _output_hashes(manifest)}), encoding="utf-8")
    return "fetched"
