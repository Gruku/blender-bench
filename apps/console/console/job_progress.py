"""User intent: let the runner window and the /dev/splats tracker show what a running job is doing - its
progress and a small picture - from the files the job already writes, served read-only and bounded. A preview
is only ever a file the producer named and the whitelist allows (a splat job's dataset view or eval render, an
eval's screenshot or render), re-encoded as a small JPEG; the console never hands out the file itself.
"""
from __future__ import annotations

import io
import json
import os
import re
import threading
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path

from blenderbench import splat
from blenderbench.providers.base import accumulate_cost
from blenderbench import splat_progress as sp

PREVIEW_MAX_SIDE = 480
FULL_MAX_SIDE = 2048                  # the runner window's full-screen view (?full=1); never upscales the source
PREVIEW_QUALITY = 78
MAX_SOURCE_BYTES = 40 * 1024 * 1024   # a view is 1-3 MB; anything bigger is not what the job wrote
FRESH_S = sp.FRESH_IMAGE_S
BACKDROP = (0x1D, 0x1D, 0x1B)         # transparent film (splat views) shows on the window's ground colour
_EVAL_DIRS = ("screenshots", "renders")
MAX_WALK_DEPTH = 4        # renders/ nests frames a few levels deep at most
MAX_WALK_ENTRIES = 5000   # a poll never walks more than this many files per run
MAX_PIXELS = 40_000_000   # a decoded view this big is not what a job wrote (a 4k render is 8 M)
MAX_SIDE = 8192
_cache: "OrderedDict[tuple, bytes]" = OrderedDict()
_cache_lock = threading.Lock()
_CACHE_MAX = 48


def _read_json(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _age_s(iso: str | None) -> float | None:
    try:
        return max(0.0, (datetime.now(timezone.utc) - datetime.fromisoformat(iso)).total_seconds())
    except (TypeError, ValueError):
        return None


# --- eval transcripts -------------------------------------------------------------------------------
# A running eval's transcript.jsonl is append-only and can pass 70 MB (llm_call lines carry the whole
# message history). GET /api/queue used to re-read and re-parse all of it on every poll (~0.5 s of CPU
# each, several polls a second across the Eval Lab, the runner agent and rebalancing), which starved
# the console. The fold below reads only the bytes appended since the last poll.

TRANSCRIPT_HEAD_BYTES = 4096   # re-checked each poll so a rewritten (not appended) file is folded afresh
_FOLDS_MAX = 16


def new_transcript_fold() -> dict:
    """The running totals a transcript folds into, before any event."""
    return {
        "phase": "starting",
        "activity": "Starting Blender",
        "current_tool": None,
        "tool_calls": 0,
        "llm_calls": 0,
        "tokens_in": None,
        "tokens_out": None,
        "cost_usd": None,
        "cost_unknown": False,
        "last_event_ts": None,
        "last_event_type": None,
    }


def fold_transcript_event(acc: dict, event: dict) -> None:
    """Apply one transcript event to the running totals (the order of events matters)."""
    event_type = event.get("type")
    acc["last_event_type"] = event_type
    ts_raw = event.get("ts")
    if isinstance(ts_raw, str):
        try:
            acc["last_event_ts"] = datetime.fromisoformat(ts_raw)
        except ValueError:
            pass
    if event_type == "llm_call":
        acc["phase"] = "modeling"
        acc["llm_calls"] += 1
        response = event.get("response") or {}
        numbers = {key: (value if isinstance(value, (int, float)) and not isinstance(value, bool) else None)
                   for key in ("tokens_in", "tokens_out", "cost_usd")
                   for value in [response.get(key)]}
        if numbers["tokens_in"] is not None:
            acc["tokens_in"] = numbers["tokens_in"] + (acc["tokens_in"] or 0)
        if numbers["tokens_out"] is not None:
            acc["tokens_out"] = numbers["tokens_out"] + (acc["tokens_out"] or 0)
        # Same rule as the run's metrics: a priced-less call that used tokens makes the total unknown,
        # never silently low.
        acc["cost_usd"], acc["cost_unknown"] = accumulate_cost(
            acc["cost_usd"], acc["cost_unknown"], numbers["cost_usd"],
            numbers["tokens_in"], numbers["tokens_out"], response.get("cost_unknown") is True)
        acc["activity"] = "Model responded"
    elif event_type == "tool_call":
        acc["phase"] = "modeling"
        acc["tool_calls"] += 1
        tool = event.get("name")
        acc["current_tool"] = tool
        acc["activity"] = f"Running {tool}" if tool else "Running tool"
    elif event_type in {"tool_result", "tool_error"}:
        acc["activity"] = "Tool complete · waiting for model"
        acc["current_tool"] = None
    elif event_type == "assistant" and not event.get("tool_calls"):
        acc["activity"] = "Finishing model response"
    elif event_type == "resume":
        # A budget-exhausted run picked up again: its earlier "status" ended the old session, not this one.
        acc["phase"] = "modeling"
        acc["current_tool"] = None
        acc["activity"] = "Resumed · waiting for model"
    elif event_type == "status":
        acc["activity"] = "Finalizing scene and captures"
        acc["phase"] = "capture"
        acc["current_tool"] = None


_folds: "OrderedDict[str, dict]" = OrderedDict()
_folds_lock = threading.Lock()


def _fold_lines(acc: dict, chunk: bytes) -> None:
    for raw in chunk.split(b"\n"):
        if not raw.strip():
            continue
        try:
            event = json.loads(raw)
        except (ValueError, TypeError):   # a malformed or undecodable line is skipped, as before
            continue
        if isinstance(event, dict):
            fold_transcript_event(acc, event)


def transcript_fold(path: Path | None) -> dict:
    """The folded totals of a transcript, reading only what was appended since the previous call.

    Only complete lines are folded; a line still being written is picked up once its newline lands. A file
    that shrank or whose head changed was rewritten, so it is folded from the start again."""
    if path is None:
        return new_transcript_fold()
    key = str(path)
    with _folds_lock:
        state = _folds.get(key)
        try:
            with path.open("rb") as stream:
                head = stream.read(TRANSCRIPT_HEAD_BYTES)
                size = os.fstat(stream.fileno()).st_size
                stale = (state is None or size < state["offset"]
                         or head[: len(state["head"])] != state["head"])
                if stale:
                    state = {"offset": 0, "head": b"", "acc": new_transcript_fold()}
                if size > state["offset"]:
                    stream.seek(state["offset"])
                    chunk = stream.read(size - state["offset"])
                    end = chunk.rfind(b"\n") + 1   # 0 when no complete line yet
                    if end:
                        _fold_lines(state["acc"], chunk[:end])
                        state["offset"] += end
                        if len(state["head"]) < TRANSCRIPT_HEAD_BYTES:
                            state["head"] = head[: min(state["offset"], TRANSCRIPT_HEAD_BYTES)]
        except OSError:
            # Absent or unreadable right now: report what was folded so far (or nothing).
            return dict(state["acc"]) if state is not None else new_transcript_fold()
        _folds[key] = state
        _folds.move_to_end(key)
        while len(_folds) > _FOLDS_MAX:
            _folds.popitem(last=False)
        return dict(state["acc"])


def reset_transcript_folds() -> None:
    with _folds_lock:
        _folds.clear()


# --- splat jobs ---------------------------------------------------------------------------------------

def splat_work_dir(run_dir: Path | None) -> Path | None:
    return splat.work_dir(run_dir) if run_dir is not None else None


def splat_progress(run_dir: Path | None) -> dict | None:
    """The job's progress.json plus a preview stamp, or None before the job wrote one. A file that stops
    updating is marked stale so a hung job does not look alive."""
    work = splat_work_dir(run_dir)
    data = _read_json(work / sp.PROGRESS_FILE) if work is not None else None
    if data is None or data.get("schema") != sp.SCHEMA:
        return None
    age = _age_s(data.get("updated_at"))
    data["age_s"] = round(age, 1) if age is not None else None
    data["stale"] = age is not None and age > sp.STALE_AFTER_S
    preview = data.get("preview")
    if isinstance(preview, dict):
        sources = splat_preview_sources(work, preview)
        data["preview"] = ({**{k: preview.get(k) for k in ("kind", "label")}, "stamp": _stamp(sources)}
                           if sources else None)
    return data


def splat_preview_paths(run_dir: Path | None) -> list[Path]:
    """Files the running splat job's progress.json currently names as its preview."""
    work = splat_work_dir(run_dir)
    data = _read_json(work / sp.PROGRESS_FILE) if work is not None else None
    preview = data.get("preview") if data else None
    return splat_preview_sources(work, preview) if isinstance(preview, dict) else []


def splat_preview_sources(work: Path, preview: dict) -> list[Path]:
    """The files named by progress.json's preview, kept only if each passes the path whitelist and really lies
    inside the work dir ([image] or [render, ground truth])."""
    out: list[Path] = []
    for key in ("image", "truth"):
        rel = preview.get(key)
        if rel is None and key == "truth":
            continue
        if not isinstance(rel, str) or not sp.PREVIEW_PATH.match(rel):
            return [] if key == "image" else out
        path = work / rel
        try:
            inside = path.resolve().is_relative_to(work.resolve()) and path.is_file()
        except OSError:
            inside = False
        if not inside:
            return [] if key == "image" else out
        out.append(path)
    return out


# --- splat-bench jobs ---------------------------------------------------------------------------------

# Rough share of a bench job per stage (views and training dominate), for one overall bar.
_BENCH_WEIGHT = {"probes": 0.10, "views": 0.40, "assemble": 0.02, "train": 0.35, "prune": 0.02,
                 "score": 0.06, "floaters": 0.03, "report": 0.02}


def splat_bench_progress(run_dir: Path | None, params: dict | None) -> dict | None:
    """A running splat-bench job's stage from its status.json (runs/<id>/splat_bench/<variant>/), with views
    rendered and the training step counted from the files it writes; None before it wrote a status."""
    from blenderbench import splat_bench as sb

    variant = (params or {}).get("variant")
    if run_dir is None or not isinstance(variant, str) or not sb.VARIANT_RE.match(variant):
        return None
    status = _read_json(run_dir / sb.BENCH_DIR / variant / "status.json")
    if status is None:
        return None
    order = list(sb.STAGES_PRUNE if (params or {}).get("prune") else sb.STAGES)
    current = status.get("current") if status.get("stage") not in ("done", "failed") else None
    failed = status.get("failed_stage") if status.get("stage") == "failed" else None
    pivot = order.index(current) if current in order else (order.index(failed) if failed in order else None)
    vwork = sb.bench_work(run_dir) / variant
    views_total = (params or {}).get("views")
    steps_total = (params or {}).get("steps")
    views = train = None
    if current == "views" and isinstance(views_total, int):
        folder = vwork / "dataset" / "images"
        try:
            done = sum(1 for p in folder.iterdir() if p.suffix.lower() in (".png", ".jpg")) if folder.is_dir() else 0
        except OSError:
            done = 0
        views = {"done": min(done, views_total), "total": views_total}
    if current == "train" and isinstance(steps_total, int):
        step = 0
        try:
            for p in (vwork / "train_out").iterdir() if (vwork / "train_out").is_dir() else ():
                m = re.match(r"^eval_([0-9]{1,9})$", p.name)
                if m:
                    step = max(step, int(m.group(1)))
        except OSError:
            pass
        train = {"step": min(step, steps_total), "total": steps_total}
    stages, pct = [], 0.0
    for i, name in enumerate(order):
        if status.get("stage") == "done" or (pivot is not None and i < pivot):
            state = "done"
        elif name == failed:
            state = "failed"
        elif name == current:
            state = "running"
        else:
            state = "pending"
        weight = _BENCH_WEIGHT.get(name, 0.0)
        if state == "done":
            pct += weight
        elif state == "running":
            part = (views["done"] / max(views["total"], 1) if views else
                    train["step"] / max(train["total"], 1) if train else 0.0)
            pct += weight * part
        stages.append({"name": name, "state": state})
    total_w = sum(_BENCH_WEIGHT.get(n, 0.0) for n in order) or 1.0
    age = _age_s(status.get("updated_at"))
    return {"schema": 1, "kind": "splat-bench", "variant": variant,
            "stage": failed and "failed" or current or status.get("stage"),
            "stages": stages, "views": views, "train": train, "pct": round(min(pct / total_w, 1.0), 3),
            "updated_at": status.get("updated_at"),
            "age_s": round(age, 1) if age is not None else None,
            # A bench stage can run quietly for many minutes (training); only a long silence is stale.
            "stale": False}


_PROBE_WEIGHT = {"install": 0.05, "env": 0.02, "render": 0.25, "init": 0.03, "flatten": 0.03, "train": 0.45, "bench": 0.10,
                 "eval": 0.06, "report": 0.01}
# The full 4D job: weights follow splat4d.default_budget() at the defaults (render ~0.8 h, train <= 2.5 h, background
# ~0.9 h, the rest ~0.15 h); the install is a one-off.
_FULL4D_WEIGHT = {"install": 0.02, "env": 0.005, "render": 0.18, "init": 0.01, "flatten": 0.02, "train": 0.52, "model": 0.005,
                  "eval": 0.01, "video": 0.02, "sog": 0.005, "background": 0.2, "report": 0.005}


def _ftgs_job(kind: str):
    """(module, out dir rel, work dir name, stage weights) of the two ftgs jobs."""
    if kind == "splat-4d":
        from blenderbench import splat4d as mod
        return mod, mod.FULL_REL, "splat4d", _FULL4D_WEIGHT
    from blenderbench import splat4d_probe as mod
    return mod, mod.PROBE_REL, "splat4d-probe", _PROBE_WEIGHT


def splat_4d_probe_installing(run_dir: Path | None, kind: str = "splat-4d-probe") -> bool:
    """The 4D job (probe or full) on this run is in its install stage (status.json current == "install"): the one part an
    eval must not interrupt, because a killed install is a half install."""
    _mod, rel, _work, _w = _ftgs_job(kind)
    status = _read_json(run_dir / rel / "status.json") if run_dir is not None else None
    return bool(status) and status.get("current") == "install" and status.get("stage") not in ("done", "failed")


def _stage_started_s(status: dict, stage: str | None) -> float | None:
    """Seconds since the running stage began (the stage_started_at the job writes), None when unknown."""
    if not stage or status.get("current") != stage:
        return None
    return _age_s(status.get("stage_started_at"))


def splat_4d_probe_progress(run_dir: Path | None, params: dict | None, kind: str = "splat-4d-probe") -> dict | None:
    """A running splat-4d-probe / splat-4d job's stage from its status.json (runs/<id>/splat4d[/probe]/), with the video
    images rendered and the training iteration counted from the files it writes, and an ETA (the running stage from
    its own rate; the stages after it from the job's budget); None before it wrote a status."""
    mod, rel, work_name, weights = _ftgs_job(kind)
    if run_dir is None:
        return None
    status = _read_json(run_dir / rel / "status.json")
    if status is None:
        return None
    order = list(mod.PROGRESS_STAGES)
    current = status.get("current") if status.get("stage") not in ("done", "failed") else None
    failed = status.get("failed_stage") if status.get("stage") == "failed" else None
    pivot = order.index(current) if current in order else (order.index(failed) if failed in order else None)
    work = splat.work_dir(run_dir) / work_name
    images = train = None
    stage_eta = None
    if current == "render":
        if kind == "splat-4d":
            # ~2,600 images: never list them all every poll. render_video.py's own "[video] frame i/n" lines only reach
            # the log when Blender exits (its Python stdout is block-buffered into the file), so count the per-frame
            # folders (one per frame, ~72 entries) and only the newest folder's PNGs.
            p = mod.Splat4dParams.from_params(params or {})
            per_frame = p.cams + p.heldout + 2
            fr = mod.frames_from_log(_tail_text(run_dir / rel / "logs" / "render.log")) or _frames_on_disk(
                work / "video" / "images", per_frame, _expected_frames(run_dir, p.frames))
            if fr:
                images = {"done": int(round(fr[0] * per_frame)), "total": fr[1] * per_frame}
                elapsed = _stage_started_s(status, "render")
                if elapsed and fr[0] > 0:
                    stage_eta = elapsed / fr[0] * (fr[1] - fr[0])
        else:
            folder = work / "video" / "images"
            try:
                done = sum(1 for p in folder.rglob("*.png") if not p.name.endswith(".tmp.png")) if folder.is_dir() else 0
            except OSError:
                done = 0
            total = mod.expected_images(mod.ProbeParams.from_params(params or {}))
            if total:
                images = {"done": min(done, total), "total": total}
    if current == "train":
        defaults = mod.Splat4dParams() if kind == "splat-4d" else mod.ProbeParams()
        total = (params or {}).get("iterations") or defaults.iterations
        row = mod.last_jsonl_row(work / "train_run" / "train_log.jsonl") or {}
        it = row.get("iteration")
        step = min(int(it), total) if isinstance(it, (int, float)) else 0
        train = {"step": step, "total": total}
        if kind == "splat-4d":
            clock = _read_json(work / "train_clock.json") or {}
            spent = clock.get("spent_s")
            cap_h = (params or {}).get("max_train_hours") or defaults.max_train_hours
            if isinstance(spent, (int, float)) and step > 0:
                left_steps = (total - step) * spent / step
                stage_eta = max(0.0, min(left_steps, cap_h * 3600.0 - spent))
                train["spent_s"] = round(spent, 1)
                train["cap_s"] = round(cap_h * 3600.0, 1)
    stages, pct = [], 0.0
    for i, name in enumerate(order):
        if status.get("stage") == "done" or (pivot is not None and i < pivot):
            state = "done"
        elif name == failed:
            state = "failed"
        elif name == current:
            state = "running"
        else:
            state = "pending"
        weight = weights.get(name, 0.0)
        if state == "done":
            pct += weight
        elif state == "running":
            part = (images["done"] / max(images["total"], 1) if images else
                    train["step"] / max(train["total"], 1) if train else 0.0)
            pct += weight * part
        stages.append({"name": name, "state": state})
    eta = None
    if kind == "splat-4d" and current:
        budget = mod.default_budget(mod.Splat4dParams.from_params(params or {}))
        later = {"render": budget["render_h"], "train": budget["train_h"], "background": budget["background_h"]}
        rest = budget["eval_video_export_h"]
        after = order[order.index(current) + 1:] if current in order else []
        eta = (stage_eta or 0.0) + 3600.0 * (sum(later.get(s, 0.0) for s in after)
                                             + (rest if any(s in ("model", "eval", "video", "sog") for s in after) else 0.0))
    age = _age_s(status.get("updated_at"))
    return {"schema": 1, "kind": kind, "stage": failed and "failed" or current or status.get("stage"),
            "stages": stages, "images": images, "train": train,
            "pct": round(min(pct / (sum(weights.values()) or 1.0), 1.0), 3),
            "eta_s": int(eta) if eta is not None else None,
            "updated_at": status.get("updated_at"), "age_s": round(age, 1) if age is not None else None,
            # install and training run quietly for many minutes; only a very long silence is stale
            "stale": False}


def _expected_frames(run_dir: Path, spec: str) -> int | None:
    """Frames a splat-4d render covers: the job's frames spec when it names them, else the run's animation length
    from its capture (renders/capture_result.json anim_frames_expected)."""
    from blenderbench import splat4d_probe as probe
    import importlib.util
    try:
        fs_spec = importlib.util.spec_from_file_location("splat_framespec", probe.SPIKE_DIR / "framespec.py")
        fs = importlib.util.module_from_spec(fs_spec)
        fs_spec.loader.exec_module(fs)
        n = fs.count_frames(spec or "")
    except Exception:  # noqa: BLE001 - progress is best effort
        n = None
    if n:
        return n
    capture = _read_json(run_dir / "renders" / "capture_result.json") or {}
    value = capture.get("anim_frames_expected")
    return value if isinstance(value, int) and value > 0 else None


def _frames_on_disk(images: Path, per_frame: int, total: int | None) -> tuple[float, int] | None:
    """(frames done, frames total) from render_video.py's per-frame folders: every folder but the newest is complete,
    the newest counts by its finished PNGs. None while nothing is on disk or the total is unknown."""
    if not total:
        return None
    try:
        dirs = sorted(d for d in images.iterdir() if d.is_dir()) if images.is_dir() else []
        if not dirs:
            return None
        newest = sum(1 for p in dirs[-1].iterdir() if p.suffix == ".png" and not p.name.endswith(".tmp.png"))
    except OSError:
        return None
    done = len(dirs) - 1 + min(newest, per_frame) / max(per_frame, 1)
    return min(done, float(total)), total


def _tail_text(path: Path, n: int = 4096) -> str:
    try:
        with open(path, "rb") as fh:
            fh.seek(max(0, path.stat().st_size - n))
            return fh.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


# --- evals --------------------------------------------------------------------------------------------

def eval_preview_file(run_dir: Path | None) -> Path | None:
    """Newest finished PNG the model got back (screenshots/) or the capture rendered (renders/)."""
    if run_dir is None:
        return None
    import time
    best: tuple[float, Path] | None = None
    now = time.time()
    try:
        root = run_dir.resolve()
    except OSError:
        return None
    seen = 0
    for name in _EVAL_DIRS:
        folder = run_dir / name
        if folder.is_symlink() or _is_junction(folder) or not folder.is_dir():
            continue
        # Never follow a link: a junction in renders/ must not leak files from elsewhere or send every
        # queue poll walking a drive.
        for base, dirs, files in os.walk(folder, followlinks=False):
            depth = Path(base).relative_to(folder).parts
            dirs[:] = [d for d in dirs if len(depth) < MAX_WALK_DEPTH
                       and not _is_link(Path(base) / d)]
            for fname in files:
                seen += 1
                if seen > MAX_WALK_ENTRIES:
                    break
                if not fname.endswith(".png"):
                    continue
                path = Path(base) / fname
                try:
                    if _is_link(path):
                        continue
                    st = path.stat()
                except OSError:
                    continue
                if now - st.st_mtime >= FRESH_S and st.st_size <= MAX_SOURCE_BYTES \
                        and (best is None or st.st_mtime > best[0]):
                    best = (st.st_mtime, path)
            if seen > MAX_WALK_ENTRIES:
                break
    if best is None:
        return None
    try:
        return best[1] if best[1].resolve().is_relative_to(root) else None
    except OSError:
        return None


def _is_junction(path: Path) -> bool:
    """A Windows reparse point (junction, or any other link). Path.is_junction needs Python 3.12; the runner
    runs 3.11, so read the attribute directly."""
    try:
        return bool(getattr(os.lstat(path), "st_file_attributes", 0) & 0x400)
    except OSError:
        return False


def _is_link(path: Path) -> bool:
    return path.is_symlink() or _is_junction(path)


def eval_preview_info(run_dir: Path | None) -> dict | None:
    path = eval_preview_file(run_dir)
    if path is None:
        return None
    return {"kind": "screenshot" if path.parent.name == "screenshots" else "render", "stamp": _stamp([path])}


# --- the picture --------------------------------------------------------------------------------------

def _stamp(paths: list[Path]) -> str | None:
    try:
        return "-".join(str(p.stat().st_mtime_ns) for p in paths) or None
    except OSError:
        return None


def render_preview(paths: list[Path], max_side: int = PREVIEW_MAX_SIDE) -> bytes | None:
    """A JPEG with its longest side <= max_side: one image, or two side by side (render | ground truth).
    None when a file is missing, too big or not a readable image. Cached by file stamp."""
    try:
        key = (tuple(str(p) for p in paths), tuple(p.stat().st_mtime_ns for p in paths), max_side)
        if any(p.stat().st_size > MAX_SOURCE_BYTES for p in paths):
            return None
    except OSError:
        return None
    with _cache_lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
    try:
        from PIL import Image
    except ImportError:
        return None
    try:
        tiles = []
        cell_w = max_side // len(paths)
        for path in paths:
            with Image.open(path) as im:
                # Header only so far: refuse before the pixels are decoded (a tiny PNG can declare
                # gigapixels).
                if im.width * im.height > MAX_PIXELS or max(im.size) > MAX_SIDE:
                    return None
                im.load()
                rgba = im.convert("RGBA")
            backdrop = Image.new("RGBA", rgba.size, BACKDROP + (255,))
            flat = Image.alpha_composite(backdrop, rgba).convert("RGB")
            flat.thumbnail((cell_w, max_side))
            tiles.append(flat)
        height = max(t.height for t in tiles)
        sheet = Image.new("RGB", (sum(t.width for t in tiles), height), BACKDROP)
        x = 0
        for tile in tiles:
            sheet.paste(tile, (x, (height - tile.height) // 2))
            x += tile.width
        buf = io.BytesIO()
        sheet.save(buf, "JPEG", quality=PREVIEW_QUALITY, optimize=True)
    except (OSError, ValueError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        return None
    data = buf.getvalue()
    with _cache_lock:
        _cache[key] = data
        while len(_cache) > _CACHE_MAX:
            _cache.popitem(last=False)
    return data
