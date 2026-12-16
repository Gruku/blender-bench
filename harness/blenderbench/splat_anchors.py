"""User intent: the operator marks views of a finished splat that look weakest (e.g. a corgi's back) and the next
Increase fidelity plans extra cameras around them. This is the one place that defines an anchor, validates it and keeps
runs/<id>/splat/anchors.json, so the console endpoints, the job params and the planner all agree.

An anchor is {id, position, target, fov_deg, note, created_at} in Blender world coordinates (Z-up): the viewer camera's
position, the point it looks at, and the horizontal FOV of the square frame it showed (the shorter side of the viewport).
"""
from __future__ import annotations

import json
import math
import os
import re
import secrets
import threading
import time
from contextlib import contextmanager
from pathlib import Path

ANCHORS_FILE = "anchors.json"
MAX_ANCHORS = 12
MAX_NOTE = 200
FOV_RANGE = (15.0, 110.0)
MIN_DISTANCE = 1e-3
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,24}$")


def _vec(value, name: str) -> list[float]:
    if (not isinstance(value, (list, tuple)) or len(value) != 3 or isinstance(value, bool)
            or not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in value)):
        raise ValueError(f"anchor {name} must be three finite numbers")
    return [round(float(v), 5) for v in value]


def sanitize_anchor(raw: object, *, keep_time: bool = True) -> dict:
    """One validated anchor (a copy, only the known fields); ValueError says what is wrong."""
    if not isinstance(raw, dict):
        raise ValueError("an anchor must be an object")
    aid = raw.get("id")
    if not isinstance(aid, str) or not _ID_RE.match(aid):
        raise ValueError("anchor id must be 1-24 letters, digits, - or _")
    position, target = _vec(raw.get("position"), "position"), _vec(raw.get("target"), "target")
    if math.dist(position, target) < MIN_DISTANCE:
        raise ValueError("anchor position and target coincide")
    fov = raw.get("fov_deg")
    if not isinstance(fov, (int, float)) or isinstance(fov, bool) or not math.isfinite(fov):
        raise ValueError("anchor fov_deg must be a number")
    fov = round(min(max(float(fov), FOV_RANGE[0]), FOV_RANGE[1]), 3)
    note = raw.get("note")
    note = note.strip()[:MAX_NOTE] if isinstance(note, str) else ""
    out = {"id": aid, "position": position, "target": target, "fov_deg": fov, "note": note}
    if keep_time and isinstance(raw.get("created_at"), str):
        out["created_at"] = raw["created_at"][:40]
    if keep_time and isinstance(raw.get("applied_at"), str) and raw["applied_at"]:
        out["applied_at"] = raw["applied_at"][:40]  # an upgrade already planned cameras for it (see mark_applied)
    return out


def active(anchors: list[dict]) -> list[dict]:
    """The anchors an upgrade should plan for: those no finished upgrade has used (or the operator re-armed)."""
    return [a for a in anchors if not a.get("applied_at")]


def sanitize_list(raw: object) -> list[dict] | None:
    """The job param: None / [] -> None (no anchors); else every anchor validated, ids unique, at most MAX_ANCHORS."""
    if raw is None or raw == []:
        return None
    if not isinstance(raw, list):
        raise ValueError("anchors must be a list")
    if len(raw) > MAX_ANCHORS:
        raise ValueError(f"at most {MAX_ANCHORS} anchors per upgrade (got {len(raw)})")
    out = [sanitize_anchor(a, keep_time=False) for a in raw]
    ids = [a["id"] for a in out]
    if len(set(ids)) != len(ids):
        raise ValueError("anchor ids must be unique")
    return out


def anchors_path(run_dir: Path) -> Path:
    return Path(run_dir) / "splat" / ANCHORS_FILE


def load(run_dir: Path) -> list[dict]:
    """The run's saved anchors; a missing or unreadable file is no anchors, and a bad entry is skipped."""
    try:
        data = json.loads(anchors_path(run_dir).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    items = data.get("anchors") if isinstance(data, dict) else None
    out = []
    for raw in items if isinstance(items, list) else []:
        try:
            out.append(sanitize_anchor(raw))
        except ValueError:
            continue
    return out


_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()
LOCK_WAIT_S = 10.0
LOCK_STALE_S = 30.0


@contextmanager
def _locked(run_dir: Path):
    """Serialises read-modify-write on one run's anchors.json: a lock per file inside this process (the console's request
    threads and its upgrade job) and a lock file across processes (the CLI, a second console). A lock file older than
    LOCK_STALE_S is a crashed holder's and is taken over."""
    path = anchors_path(run_dir)
    key = str(path.resolve())
    with _LOCKS_GUARD:
        lock = _LOCKS.setdefault(key, threading.Lock())
    with lock:
        path.parent.mkdir(parents=True, exist_ok=True)
        lock_file = path.with_name(path.name + ".lock")
        deadline = time.monotonic() + LOCK_WAIT_S
        while True:
            try:
                os.close(os.open(lock_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
                break
            except FileExistsError:
                try:
                    if time.time() - lock_file.stat().st_mtime > LOCK_STALE_S:
                        lock_file.unlink()
                        continue
                except OSError:
                    continue
                if time.monotonic() > deadline:
                    raise TimeoutError("another process is changing this run's marked views; try again")
                time.sleep(0.02)
        try:
            yield
        finally:
            try:
                lock_file.unlink()
            except OSError:
                pass


def _save(run_dir: Path, anchors: list[dict]) -> None:
    path = anchors_path(run_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{secrets.token_hex(3)}.tmp")
    tmp.write_text(json.dumps({"version": 1, "anchors": anchors}, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def new_id() -> str:
    return "a" + secrets.token_hex(3)


def add(run_dir: Path, raw: object) -> list[dict]:
    """Save one anchor (a fresh id when the client sent none); returns the run's anchors. ValueError for a bad anchor
    or when the run already has MAX_ANCHORS."""
    if not isinstance(raw, dict):
        raise ValueError("an anchor must be an object")
    with _locked(run_dir):
        current = load(run_dir)
        if len(current) >= MAX_ANCHORS:
            raise ValueError(f"this run already has {MAX_ANCHORS} marked views; remove one first")
        taken = {a["id"] for a in current}
        aid = raw.get("id") if isinstance(raw.get("id"), str) and raw.get("id") not in taken else new_id()
        anchor = sanitize_anchor({**raw, "id": aid, "applied_at": None,
                                  "created_at": time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())})
        _save(run_dir, [*current, anchor])
        return [*current, anchor]


def remove(run_dir: Path, anchor_id: str) -> list[dict] | None:
    """The anchors left after deleting one, or None when there is no such anchor."""
    with _locked(run_dir):
        current = load(run_dir)
        left = [a for a in current if a["id"] != anchor_id]
        if len(left) == len(current):
            return None
        _save(run_dir, left)
        return left


def mark_applied(run_dir: Path, ids: list[str]) -> list[dict]:
    """After a successful upgrade: the anchors it planned cameras for are kept but no longer planned again (applied_at),
    so a second Increase fidelity does not spend its anchor share on the same views. Unknown ids are ignored."""
    with _locked(run_dir):
        current = load(run_dir)
        now = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())
        out = [{**a, "applied_at": now} if a["id"] in ids and not a.get("applied_at") else a for a in current]
        if out != current:
            _save(run_dir, out)
        return out


def rearm(run_dir: Path, anchor_id: str) -> list[dict] | None:
    """The operator wants an applied anchor planned again: clear applied_at. None when there is no such anchor."""
    with _locked(run_dir):
        current = load(run_dir)
        if not any(a["id"] == anchor_id for a in current):
            return None
        out = [{k: v for k, v in a.items() if k != "applied_at"} if a["id"] == anchor_id else a for a in current]
        if out != current:
            _save(run_dir, out)
        return out
