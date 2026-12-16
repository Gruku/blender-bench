"""Supplied task inputs (reference images, start_blend): gates, copying, hashing.

User intent: production-suite tasks hand the model reference images and/or a
starting scene. These helpers refuse runs that cannot honor that (non-vision
model, non-agentic mode, missing/oversized/escaping files), deliver the images
into the run, and record sha256 provenance so results stay attributable if an
input changes.

`references` may mix images with other files (e.g. a .blend the Task Studio
linked). Only image entries are attached to the model and need vision; other
entries are copied to disk and mentioned as files. An entry equal to
`start_blend` is the start scene, not a reference.
"""
import base64
import hashlib
import shutil
import struct
from dataclasses import dataclass
from pathlib import Path

from .task_assets import missing_fetch_hint
from .task_chain import find_upstream_run, missing_upstream_error, source_run_problem

AGENTIC_MODE = "full"
IMAGE_SUFFIXES = (".png", ".jpg", ".jpeg", ".webp", ".gif")
REFERENCES_DIRNAME = "references"
START_DIRNAME = "start"
# Anthropic rejects images over 5 MB of base64 (~3.75 MB raw) or 8000 px a side;
# one over-limit image would fail every anthropic/* run at turn 1.
MAX_IMAGE_BYTES = int(3.5 * 1024 * 1024)
MAX_IMAGE_DIM = 8000


def is_image(rel: str) -> bool:
    return Path(rel).suffix.lower() in IMAGE_SUFFIXES


def image_refs(task) -> tuple[str, ...]:
    return tuple(r for r in task.references if is_image(r))


def other_refs(task) -> tuple[str, ...]:
    return tuple(r for r in task.references
                 if not is_image(r) and r != task.start_blend)


def has_inputs(task) -> bool:
    return (bool(task.references) or bool(task.start_blend)
            or bool(getattr(task, "depends_on", None)))


def mode_error(task) -> str | None:
    """Why this task's declared modes are invalid, or None. Inputs need `full`."""
    if not has_inputs(task):
        return None
    bad = [m for m in task.modes if m != AGENTIC_MODE]
    if bad:
        what = " and ".join(
            n for n, on in (("references", task.references),
                            ("start_blend", task.start_blend),
                            ("depends_on", getattr(task, "depends_on", None))) if on)
        return (f"task '{task.id}' declares {what}, which only support mode "
                f"'{AGENTIC_MODE}' (the {'/'.join(bad)} runner cannot see "
                f"supplied images or a starting scene); declared modes: "
                f"{', '.join(task.modes)}")
    return None


def vision_error(task, contestant) -> str | None:
    if image_refs(task) and not contestant.vision:
        return (f"task '{task.id}' supplies reference images but contestant "
                f"'{contestant.slug}' is not a vision model (vision: false)")
    return None


def _input_rels(task) -> list[str]:
    rels = [r for r in task.references if r != task.start_blend]
    if task.start_blend:
        rels.append(task.start_blend)
    return rels


def _resolve_input(rel: str, tasks_root: Path) -> Path | None:
    """The file for a declared path, or None when it escapes tasks_root."""
    root = tasks_root.resolve()
    path = (tasks_root / rel).resolve()
    return path if path.is_relative_to(root) else None


def sniff_image(data: bytes) -> tuple[str, int, int] | None:
    """(mime, width, height) from magic bytes and the header, or None."""
    try:
        if data[:8] == b"\x89PNG\r\n\x1a\n":
            w, h = struct.unpack(">II", data[16:24])
            return "image/png", w, h
        if data[:6] in (b"GIF87a", b"GIF89a"):
            w, h = struct.unpack("<HH", data[6:10])
            return "image/gif", w, h
        if data[:3] == b"\xff\xd8\xff":
            i = 2
            while i + 9 < len(data):
                if data[i] != 0xFF:
                    i += 1
                    continue
                marker = data[i + 1]
                if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7 or marker == 0xFF:
                    i += 1 if marker == 0xFF else 2
                    continue
                if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
                              0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                    h, w = struct.unpack(">HH", data[i + 5:i + 9])
                    return "image/jpeg", w, h
                i += 2 + struct.unpack(">H", data[i + 2:i + 4])[0]
            return None
        if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            kind = data[12:16]
            if kind == b"VP8X":
                w = 1 + int.from_bytes(data[24:27], "little")
                h = 1 + int.from_bytes(data[27:30], "little")
            elif kind == b"VP8L":
                bits = int.from_bytes(data[21:25], "little")
                w, h = 1 + (bits & 0x3FFF), 1 + ((bits >> 14) & 0x3FFF)
            elif kind == b"VP8 ":
                w = struct.unpack("<H", data[26:28])[0] & 0x3FFF
                h = struct.unpack("<H", data[28:30])[0] & 0x3FFF
            else:
                return None
            return "image/webp", w, h
    except struct.error:
        return None
    return None


def image_error(path: Path, rel: str) -> str | None:
    size = path.stat().st_size
    if size > MAX_IMAGE_BYTES:
        return (f"reference image {rel!r} is {size / 1048576:.1f} MB; the limit "
                f"is {MAX_IMAGE_BYTES / 1048576:.1f} MB (providers reject larger images)")
    with path.open("rb") as fh:
        info = sniff_image(fh.read(1 << 20))
    if info is None:
        return f"reference {rel!r} is not a valid image file"
    _, w, h = info
    if max(w, h) > MAX_IMAGE_DIM:
        return (f"reference image {rel!r} is {w}x{h} px; the limit is "
                f"{MAX_IMAGE_DIM} px on the long edge")
    return None


def inputs_error(task, tasks_root: Path) -> str | None:
    """Missing, escaping, oversized or malformed supplied files, or None."""
    for rel in _input_rels(task):
        path = _resolve_input(rel, tasks_root)
        if path is None:
            return f"task '{task.id}' input {rel!r} is outside the tasks directory"
        if not path.is_file():
            hint = missing_fetch_hint(task, rel, tasks_root)
            if hint:
                return hint
            return f"task '{task.id}' input file not found: {tasks_root / rel}"
        if is_image(rel):
            err = image_error(path, rel)
            if err:
                return f"task '{task.id}': {err}"
    return None


def run_refusal(task, contestant, mode: str, tasks_root: Path | None = None,
                runs_root: Path | None = None, source_run_id: str | None = None) -> str | None:
    """First reason this (task, contestant, mode) must not start, or None.

    ``runs_root`` enables the chained-task check (an upstream result must
    exist); callers that will run the upstream first pass None. ``source_run_id`` pins the chained
    task to one upstream run (an animate variant launched from a run) and says why a bad pin is refused.
    """
    base = getattr(task, "base_task", None)
    if getattr(task, "variant", None) and (not base or "~" in base):
        return f"task '{task.id}' is a variant of a variant, or of no task; a variant of a variant is not offered"
    if has_inputs(task) and mode != AGENTIC_MODE:
        return (f"task '{task.id}' has supplied inputs and only supports mode "
                f"'{AGENTIC_MODE}', not '{mode}'")
    err = mode_error(task) or vision_error(task, contestant)
    if err is None and tasks_root is not None:
        err = inputs_error(task, tasks_root)
    depends_on = getattr(task, "depends_on", None)
    if err is None and depends_on and runs_root is not None:
        if source_run_id is not None:
            err = source_run_problem(runs_root, source_run_id, depends_on, contestant.slug)
        elif find_upstream_run(runs_root, depends_on, contestant.slug) is None:
            err = missing_upstream_error(task, contestant.slug)
    return err


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


@dataclass(frozen=True)
class ReferenceCopy:
    name: str          # file name shown to the model
    task_path: str     # path as declared in the task (relative to tasks/)
    copy_path: Path    # absolute path of the copy inside the run dir
    sha256: str
    image: bool = True

    def data_url(self) -> str:
        data = self.copy_path.read_bytes()
        info = sniff_image(data[:1 << 20])
        mime = info[0] if info else "image/png"
        return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"


@dataclass(frozen=True)
class PreparedInputs:
    references: tuple[ReferenceCopy, ...] = ()
    start_blend: str | None = None
    start_blend_sha256: str | None = None
    # Per-run copy that Blender opens, so a model saving over it never
    # touches the shared task file.
    start_blend_copy: Path | None = None
    # Chained task: the upstream run whose scene.blend is the start scene,
    # {task, run_id, prompt_version, mode}. start_blend is then "runs/<id>/scene.blend".
    upstream: dict | None = None
    # Animate variant (task_variants): the template already tells the model its scene is its own earlier work, so the
    # generic chained-task sentence is not added; the upstream run's finish time is kept for the metrics variant block.
    variant: str | None = None
    upstream_finished_at: str | None = None

    @property
    def images(self) -> tuple[ReferenceCopy, ...]:
        return tuple(r for r in self.references if r.image)

    def provenance(self) -> dict | None:
        if not self.references and not self.start_blend:
            return None
        return {
            "references": [{"path": r.task_path, "sha256": r.sha256}
                           for r in self.references],
            "start_blend": ({"path": self.start_blend,
                             "sha256": self.start_blend_sha256}
                            if self.start_blend else None),
            **({"depends_on": self.upstream} if self.upstream else {}),
        }

    def prompt_note(self) -> str:
        parts = []
        if self.upstream and self.variant:
            pass  # the variant's brief says it
        elif self.upstream:
            parts.append(
                "A starting scene is already open in Blender: it is your own "
                f"saved result from the earlier task '{self.upstream['task']}'. "
                "Build on it; keep what it contains unless the task says "
                "otherwise.")
        elif self.start_blend:
            parts.append(
                "A starting scene was supplied and is already open in Blender; "
                "it is not empty. Keep what it contains unless the task says "
                "otherwise.")
        images = self.images
        if images:
            lines = "\n".join(f"- {r.name}: {r.copy_path}" for r in images)
            parts.append(
                "Reference images are attached to this message, each preceded "
                "by its file name. Copies are also on disk, so you can load "
                f"them in Blender (for example as reference images):\n{lines}")
        files = [r for r in self.references if not r.image]
        if files:
            lines = "\n".join(f"- {r.name}: {r.copy_path}" for r in files)
            parts.append(f"Additional supplied files, on disk:\n{lines}")
        return "\n\n".join(parts)


def prepare_inputs(task, tasks_root: Path, run_path: Path, *,
                   runs_root: Path | None = None,
                   slug: str | None = None,
                   upstream_run_id: str | None = None) -> PreparedInputs:
    """Copy references into the run dir and hash every supplied input.

    A chained task (``depends_on``) needs ``runs_root`` and ``slug`` to find
    the contestant's upstream scene, which becomes the start scene.
    """
    err = inputs_error(task, tasks_root)
    if err:
        raise ValueError(err)
    copies = []
    dest_dir = run_path / REFERENCES_DIRNAME
    for rel in task.references:
        if rel == task.start_blend:
            continue  # the start scene, recorded separately
        src = _resolve_input(rel, tasks_root)
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest = dest_dir / src.name
        if dest.exists():
            raise ValueError(
                f"task '{task.id}' has two references named {src.name!r}")
        shutil.copyfile(src, dest)
        copies.append(ReferenceCopy(src.name, rel, dest.resolve(),
                                    sha256_file(dest), image=is_image(rel)))
    depends_on = getattr(task, "depends_on", None)
    if depends_on:
        upstream = (find_upstream_run(runs_root, depends_on, slug, upstream_run_id)
                    if runs_root is not None and slug else None)
        if upstream is None:
            raise ValueError(
                missing_upstream_error(task, slug or "?", upstream_run_id))
        start_dir = run_path / START_DIRNAME
        start_dir.mkdir(parents=True, exist_ok=True)
        start_copy = start_dir / f"{depends_on}.blend"
        shutil.copyfile(upstream.blend, start_copy)
        return PreparedInputs(
            tuple(copies), f"runs/{upstream.run_id}/scene.blend",
            sha256_file(start_copy), start_copy.resolve(),
            upstream={"task": upstream.task, "run_id": upstream.run_id,
                      "prompt_version": upstream.prompt_version,
                      "mode": upstream.mode},
            variant=getattr(task, "variant", None),
            upstream_finished_at=upstream.finished_at or None)
    blend = task.start_blend
    if not blend:
        return PreparedInputs(tuple(copies))
    src = _resolve_input(blend, tasks_root)
    start_dir = run_path / START_DIRNAME
    start_dir.mkdir(parents=True, exist_ok=True)
    start_copy = start_dir / src.name
    shutil.copyfile(src, start_copy)
    return PreparedInputs(tuple(copies), blend, sha256_file(start_copy),
                          start_copy.resolve())


def user_content(prompt: str, prepared: PreparedInputs | None):
    """Opening user turn: plain string, or text + labelled image parts."""
    if prepared is None or (not prepared.references and not prepared.start_blend):
        return prompt
    note = prepared.prompt_note()
    text = f"{prompt}\n\n{note}" if note else prompt
    images = prepared.images
    if not images:
        return text
    parts: list[dict] = [{"type": "text", "text": text}]
    for ref in images:
        parts.append({"type": "text", "text": f"Reference image: {ref.name}"})
        parts.append({"type": "image_url", "image_url": {"url": ref.data_url()}})
    return parts
