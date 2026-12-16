"""User intent: let someone at another PC glance at a long splat job (25-35 min) and see what it is doing -
which stage, how many views are rendered, how far training is, and a picture - without opening the runner.
The job writes work/progress.json every few seconds (atomically, from files the stages already produce, no
extra GPU or image work); the console reads it and serves the preview image downscaled on request.

Brush 0.3 prints nothing when its stdout is not a terminal (recorded train.log files are 0 bytes: its
indicatif progress bar hides itself), so training progress comes from the files it writes: eval_<iter>/
folders (the step), model.ply exports (the splat count) and the steady rate between them. parse_brush_log
stays as a first source for a Brush build that does log, and overrides the estimate when it finds a step.
"""
from __future__ import annotations

import logging
import os
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

log = logging.getLogger(__name__)

PROGRESS_FILE = "progress.json"
SCHEMA = 1
INTERVAL_S = 3.0
STALE_AFTER_S = 120.0     # a job that stops updating this long is reported stale by readers
FRESH_IMAGE_S = 1.5       # an image younger than this may still be mid-write

# Stage order and the tracker's stage names (views, sky, trained, lod) and their chip labels.
STAGE_LABELS = {"views": "VIEWS", "sky": "SKY", "trained": "TRAIN", "lod": "LOD"}
# Rough share of a typical job (render 13-18 min, train 8-9 min, sky and lod short) for the overall bar.
STAGE_WEIGHT = {"views": 0.50, "sky": 0.05, "trained": 0.35, "lod": 0.10}

# What a console may serve as a preview, relative to the work dir; nothing else is ever read.
PREVIEW_PATH = re.compile(r"^(?:dataset/images|upgrade/dataset/images|train_out/eval_[0-9]+)/[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:png|jpg)$")

_EVAL_DIR = re.compile(r"^eval_([0-9]{1,9})$")
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_STEP = [re.compile(r"(\d[\d,]*)\s*/\s*(\d[\d,]*)\s*steps?\b", re.I),
         re.compile(r"\bstep\s*[:=]?\s*(\d[\d,]*)\s*/\s*(\d[\d,]*)", re.I),
         re.compile(r"\biter(?:ation)?\s*[:=]?\s*(\d[\d,]*)\s*/\s*(\d[\d,]*)", re.I)]
_LOSS = re.compile(r"\bloss\s*[:=]?\s*([0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)", re.I)
_SPLATS = [re.compile(r"\bsplats?\s*[:=]?\s*(\d[\d,]*)", re.I), re.compile(r"(\d[\d,]*)\s+splats?\b", re.I)]


def _num(text: str) -> int:
    return int(text.replace(",", ""))


def parse_brush_log(text: str) -> dict:
    """Step/total, loss and splat count from the newest lines of a Brush log; {} when it says nothing.
    Progress bars redraw with carriage returns, so every \\r and \\n is a line break; the last hit wins."""
    out: dict = {}
    for line in reversed([ln for ln in re.split(r"[\r\n]+", _ANSI.sub("", text)) if ln.strip()][-400:]):
        if "step" not in out:
            for pat in _STEP:
                m = pat.search(line)
                if m and _num(m.group(2)) > 0 and _num(m.group(1)) <= _num(m.group(2)):
                    out["step"], out["total"] = _num(m.group(1)), _num(m.group(2))
                    break
        if "loss" not in out and (m := _LOSS.search(line)):
            out["loss"] = float(m.group(1))
        if "splats" not in out:
            for pat in _SPLATS:
                if m := pat.search(line):
                    out["splats"] = _num(m.group(1))
                    break
        if len(out) >= 4:
            break
    return out


def checkpoint_every(steps: int) -> int:
    """Brush eval/export cadence: about 5 checkpoints, each a progress mark and a preview. It divides steps, so
    the last checkpoint is the final step (the scorer and the PLY export need that one)."""
    for n in (5, 4, 3, 2):
        if steps % n == 0 and steps // n >= 500:
            return steps // n
    return steps


def _tail(path: Path, max_bytes: int = 65536) -> str:
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - max_bytes))
            return f.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


def _mtime(path: Path) -> float | None:
    try:
        return path.stat().st_mtime
    except OSError:
        return None


def _eval_dirs(train_out: Path) -> list[tuple[int, Path]]:
    try:
        found = [(int(m.group(1)), p) for p in train_out.iterdir()
                 if (m := _EVAL_DIR.match(p.name)) and p.is_dir()]
    except OSError:
        return []
    return sorted(found)


def _images(folder: Path) -> list[tuple[float, str]]:
    """(mtime, name) of the PNGs in a folder that are no longer being written, oldest first."""
    out = []
    now = time.time()
    try:
        with os.scandir(folder) as it:
            for e in it:
                if e.name.endswith(".png") and e.is_file():
                    mt = e.stat().st_mtime
                    if now - mt >= FRESH_IMAGE_S:
                        out.append((mt, e.name))
    except OSError:
        pass
    return sorted(out)


class ProgressTracker:
    """Turns the files a SplatJob's stages leave behind into progress.json. Thread-safe: the job thread
    calls begin/finish/fail, a daemon ticker re-scans every INTERVAL_S and rewrites the file."""

    def __init__(self, work: Path, run_id: str, *, steps: int, views_total: int, writer: Callable,
                 planned: list[str], hero_name: Callable[[], str | None] | None = None,
                 clock: Callable[[], float] = time.time, interval_s: float = INTERVAL_S,
                 dataset: str = "dataset", start_step: int = 0):
        """dataset: the rendered set's folder relative to work (the upgrade renders into upgrade/dataset);
        start_step: the step training resumes from (an upgrade continues a finished model), for the rate."""
        self.work = work
        self.path = work / PROGRESS_FILE
        self.run_id = run_id
        self.steps = steps
        self.views_total = views_total
        self.every = checkpoint_every(steps)
        self.dataset = dataset
        self.start_step = start_step
        self._writer = writer
        self._hero = hero_name or (lambda: None)
        self._clock = clock
        self._interval = interval_s
        self._lock = threading.Lock()
        self._flush_lock = threading.Lock()  # the ticker and the job thread share one progress.json.tmp
        self._warned = False
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.started_at = clock()
        self.states = {s: ("pending" if s in planned else "done") for s in STAGE_LABELS}
        self.begun: dict[str, float] = {}
        self.ended: dict[str, float] = {}
        self.error: str | None = None
        self._views_at_start = 0
        self._ply_cache: tuple[float, int | None] | None = None
        self._ply_count: Callable[[Path], int | None] = lambda p: None

    # lifecycle ------------------------------------------------------------
    def set_ply_counter(self, fn: Callable[[Path], int | None]) -> None:
        self._ply_count = fn

    def begin(self, stage: str) -> None:
        with self._lock:
            self.states[stage] = "running"
            self.begun[stage] = self._clock()
            if stage == "views":
                try:
                    self._views_at_start = len(_images(self.work / self.dataset / "images"))
                except Exception:  # noqa: BLE001 - the observer never fails the job
                    self._views_at_start = 0
        self.flush()

    def finish(self, stage: str) -> None:
        with self._lock:
            self.states[stage] = "done"
            self.ended[stage] = self._clock()
        self.flush()

    def fail(self, stage: str, message: str) -> None:
        with self._lock:
            self.states[stage] = "failed"
            self.ended[stage] = self._clock()
            self.error = message[:300]
        self.flush()

    def start(self) -> None:
        self._thread = threading.Thread(target=self._loop, daemon=True, name="splat-progress")
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
        self.flush()

    def _loop(self) -> None:
        while not self._stop.wait(self._interval):
            self.flush()

    def flush(self) -> None:
        """Write the snapshot. Any failure (a reader holding the file open, a full disk, a malformed file the
        scan trips over) skips this tick: the tracker only observes, it must never fail the job. The first
        unexpected error is logged."""
        with self._flush_lock:
            try:
                self._writer(self.path, self.snapshot())
            except OSError:
                pass
            except Exception:  # noqa: BLE001
                if not self._warned:
                    self._warned = True
                    log.warning("splat progress snapshot failed; progress.json may be stale", exc_info=True)

    # snapshot -------------------------------------------------------------
    def _running(self) -> str | None:
        return next((s for s in STAGE_LABELS if self.states[s] == "running"), None)

    def _views(self) -> dict:
        names = _images(self.work / self.dataset / "images")
        done = min(len(names), self.views_total) if self.states["views"] != "done" else self.views_total
        info: dict = {"done": done, "total": self.views_total}
        began = self.begun.get("views")
        fresh = done - self._views_at_start
        if self.states["views"] == "running" and began is not None and fresh > 0 and done < self.views_total:
            rate = fresh / max(self._clock() - began, 1.0)
            info["eta_s"] = int((self.views_total - done) / rate)
        return info

    def _train(self) -> dict:
        train_out = self.work / "train_out"
        evals = _eval_dirs(train_out)
        info: dict = {"step": None, "total": self.steps, "loss": None, "splats": None, "evals": len(evals),
                      "exact": False}
        if self.states["trained"] == "done":
            info["step"] = self.steps
            return info
        began = self.begun.get("trained")
        ply = train_out / "model.ply"
        mt = _mtime(ply)
        if mt is not None:
            if self._ply_cache is None or self._ply_cache[0] != mt:
                self._ply_cache = (mt, self._ply_count(ply))
            info["splats"] = self._ply_cache[1]
        if evals and began is not None:
            last_iter, last_dir = evals[-1]
            at = _mtime(last_dir) or self._clock()
            rate = max(last_iter - self.start_step, 0) / max(at - began, 1.0)  # steps per second, evals included
            ahead = (self._clock() - at) * rate
            # Never past the next checkpoint (it would have appeared) or the end.
            info["step"] = int(min(last_iter + ahead, last_iter + self.every - 1, self.steps - 1))
            info["rate"] = round(rate, 2)
        logged = parse_brush_log(_tail(self.work / "logs" / "train.log"))
        if "step" in logged and logged.get("total") == self.steps:
            info["step"], info["exact"] = logged["step"], True
        for key in ("loss", "splats"):
            if key in logged:
                info[key] = logged[key]
        return info

    def _preview(self, stage: str | None) -> dict | None:
        if stage == "views":
            names = _images(self.work / self.dataset / "images")
            if names:
                rel = f"{self.dataset}/images/{names[-1][1]}"
                return {"kind": "view", "image": rel, "label": f"latest view {names[-1][1]}"}
        if stage == "trained":
            evals = _eval_dirs(self.work / "train_out")
            for it, folder in reversed(evals):
                shots = sorted(n for _m, n in _images(folder))
                if shots:
                    return {"kind": "eval", "image": f"train_out/{folder.name}/{shots[0]}",
                            "truth": f"{self.dataset}/images/{shots[0]}", "label": f"held-out render at step {it}"}
            hero = self._hero()
            if hero:
                return {"kind": "view", "image": f"{self.dataset}/images/{hero}", "label": "hero view (training data)"}
        return None

    def snapshot(self) -> dict:
        with self._lock:
            now = self._clock()
            current = self._running()
            views, train = self._views(), self._train()
            stages = []
            overall = 0.0
            eta = None
            for name, label in STAGE_LABELS.items():
                state = self.states[name]
                rec: dict = {"name": name, "label": label, "state": state}
                frac = 1.0 if state == "done" else 0.0
                if name == "views":
                    rec.update(done=views["done"], total=views["total"])
                    if state == "running":
                        frac = views["done"] / max(views["total"], 1)
                        eta = views.get("eta_s")
                elif name == "trained":
                    rec.update(step=train["step"], total=train["total"], loss=train["loss"],
                               splats=train["splats"])
                    if state == "running":
                        frac = (train["step"] or 0) / max(train["total"], 1)
                        step, rate = train["step"], train.get("rate")
                        eta = int((train["total"] - step) / rate) if step and rate else None
                if name in self.begun:
                    rec["seconds"] = round(self.ended.get(name, now) - self.begun[name], 1)
                stages.append(rec)
                overall += STAGE_WEIGHT[name] * min(max(frac, 0.0), 1.0)
            failed = next((s for s in STAGE_LABELS if self.states[s] == "failed"), None)
            all_done = all(v == "done" for v in self.states.values())
            return {
                "schema": SCHEMA, "kind": "splat", "run_id": self.run_id,
                "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "elapsed_s": round(now - self.started_at, 1),
                "state": "failed" if failed else "done" if all_done else "running",
                "stage": failed or current or ("done" if all_done else None),
                "stages": stages,
                "views": views, "train": train,
                "pct": round(overall, 4), "eta_s": eta,
                "preview": self._preview(current),
                "error": self.error,
            }
