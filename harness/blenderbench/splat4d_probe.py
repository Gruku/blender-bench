"""User intent: before queueing the multi-hour 4D-splat run (E1), find out on the real runner GPU whether the 4D trainer
(openftgs, started from Blender's exact points) runs at all: it renders a small multi-view video of the run's movers,
trains 2000 iterations and scores it, and says PASS or FAIL against the plan's S0 rule. It is a queued runner job like
the splat job (resumable stages, preemptible, status.json), because heavy GPU work belongs on the runners.

Spec: docs/design/2026-11-30-splat-4d-video.md (section 5, S0). Outputs, runs/<id>/splat4d/probe/:
  summary.json   verdict (pass | fail | no-motion | blocked), the reasons, the numbers the rule used, the failure (stage, kind and the
                 compiler error when gsplat does not build on Windows - the WSL2 fallback is a later decision)
  bench.json     ms per step (ftgs bench train-step on the trained model, else the training wall time), peak VRAM, N
  metrics.json   ftgs eval of the test split as written by ftgs
  env.json       torch / CUDA / GPU / gsplat as the env stage saw them (or why it failed)
  train_log.jsonl, logs/   the trainer's log and every stage's log
  status.json    stage signatures (resume) and the failure, if any
Scratch (renders, init points, checkpoints) stays in the work dir (splat.work_dir(run)/splat4d-probe), dropped after a
finished pass. Stages are signed like the splat job's: one is skipped while its outputs exist and its inputs are unchanged.

Deviation from the spec's command order: the train-step bench runs after the training, on the trained checkpoint
(--model), because without a model it times synthetic 0.5M-3M-row cases, the largest of which cannot fit 8 GB.
"""
from __future__ import annotations

import dataclasses
import hashlib
import json
import os
import re
import shutil
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from . import ftgs_tool, splat
from .splat import (SPIKE_DIR, StageError, _blender, _disk_check, _now, _read_json, _rm, _run, _sig,
                    _write_json)

SCHEMA = 1
PROBE_REL = Path("splat4d") / "probe"
STAGES = ("env", "render", "init", "flatten", "train", "bench", "eval", "report")
PROGRESS_STAGES = ("install", *STAGES)
TIMEOUT_S = {"env": 1800, "render": 3600, "init": 1800, "flatten": 900, "train": 3 * 3600, "bench": 1800,
             "eval": 1800, "blank": 600}
PSNR_MARGIN_DB = 3.0   # "clearly above a blank green image", in dB
OOM = re.compile(r"out of memory|OutOfMemoryError|cudaErrorMemoryAllocation|CUBLAS_STATUS_ALLOC_FAILED", re.I)
# What a stage reads from earlier stages' outputs.
SCRATCH_STAGES = ("render", "init", "flatten", "train")
READS = {"init": ("render",), "flatten": ("render",), "train": ("flatten", "init"), "bench": ("train", "flatten"),
         "eval": ("train", "flatten")}
Progress = Callable[[str], None]
RULE = ("training runs to the end without out-of-memory; a ms-per-step figure and the peak VRAM are recorded; the test "
        "PSNR is at least psnr_margin_db above a blank background-colour image")


class ProbeFail(Exception):
    """An outcome of the probe itself (the trainer cannot run here), not a plumbing error: the job still finishes,
    with verdict fail (or no-motion) and the reason in summary.json."""

    def __init__(self, stage: str, kind: str, message: str):
        self.stage, self.kind = stage, kind
        super().__init__(message)


@dataclass
class ProbeTools:
    blender: list[str]           # argv prefix
    python: list[str]            # the ftgs venv's python (helper scripts)
    ftgs: list[str]              # argv prefix of the ftgs CLI
    env: dict | None = None      # MSVC + CUDA build environment for python / ftgs
    env_notes: list[str] = field(default_factory=list)


def resolve_tools(config) -> ProbeTools:
    """The blender and the installed ftgs venv, with the build environment. Raises naming what is missing."""
    blender = Path(config.blender_exe)
    py = ftgs_tool.venv_python()
    missing = []
    if not blender.is_file():
        missing.append(f"blender ({blender})")
    if not py.is_file():
        missing.append(f"ftgs ({py})")
    if missing:
        raise RuntimeError("splat-4d-probe tools missing: " + "; ".join(missing))
    env, notes = ftgs_tool.build_env()
    return ProbeTools([str(blender)], [str(py)], [str(py), "-m", "openftgs.cli"], env, notes)


@dataclass(frozen=True)
class ProbeParams:
    frames: str = "mid:12"
    cams: int = 16
    heldout: int = 1
    res: int = 512
    samples: int = 16
    iterations: int = 2000
    per_frame: int = 2000
    bg: str = "0,0.6,0"
    psnr_margin_db: float = PSNR_MARGIN_DB
    force: bool = False
    cpu: bool = False   # render on the CPU (pipeline checks on a PC without a GPU budget)
    reinstall: bool = False   # rebuild the ftgs venv from scratch first (one-shot per job id); repairs a broken install

    @classmethod
    def from_params(cls, params: dict) -> "ProbeParams":
        picked = {k: params[k] for k in cls.__dataclass_fields__ if params.get(k) is not None}
        return cls(**picked)


def expected_images(p: ProbeParams) -> int | None:
    """Images the render stage writes (frames x (training + held-out + the run's own camera)); None when the frame
    count depends on the scene's range (an empty spec). The hero camera is assumed present."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("splat_framespec", SPIKE_DIR / "framespec.py")
    fs = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fs)
    n = fs.count_frames(p.frames)
    return None if n is None else n * (p.cams + p.heldout + 1)


# --- pure helpers (parsing and the pass rule) -----------------------------------------------------------------------

def _walk(obj, path=()):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from _walk(v, (*path, str(k)))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from _walk(v, (*path, str(i)))
    else:
        yield path, obj


def _num(v) -> float | None:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v == v else None


STEP_KEYS = ("iteration_s", "window_b_mean_s", "step_s", "iter_s", "mean_s")


def ms_per_step_from_bench(doc: dict | None) -> tuple[float | None, str | None]:
    """The seconds-per-iteration figure of ftgs's BENCH.json (B-1) as milliseconds, with the key path it came from.
    The layout is documented loosely (cases[].figures{..._s}), so the lookup is by key name: a figure named like one
    of STEP_KEYS, else any *_s figure whose name says iteration. None when there is nothing to read."""
    if not isinstance(doc, dict):
        return None, None
    figures = [(p, _num(v)) for p, v in _walk(doc.get("cases") or []) if _num(v) is not None]
    for want in STEP_KEYS:
        for path, value in figures:
            if path[-1] == want:
                return round(value * 1000.0, 3), ".".join(path)
    for path, value in figures:
        if "iteration" in path[-1] and path[-1].endswith("_s"):
            return round(value * 1000.0, 3), ".".join(path)
    return None, None


def psnr_from_metrics(doc: dict | None) -> float | None:
    """The mean test PSNR of ftgs's METRICS.json: a numeric "psnr" under a "scene" / "mean" section when there is one,
    else the first numeric "psnr" or {"psnr": {"mean": x}} found."""
    if not isinstance(doc, dict):
        return None
    found: list[tuple[tuple[str, ...], float]] = []
    for path, value in _walk(doc):
        if path and path[-1] == "psnr" and _num(value) is not None:
            found.append((path, float(value)))
        elif len(path) >= 2 and path[-2] == "psnr" and path[-1] in ("mean", "avg", "value") and _num(value) is not None:
            found.append((path[:-1], float(value)))
    if not found:
        return None
    for path, value in found:
        if any(seg in ("scene", "mean", "overall", "all") for seg in path):
            return value
    return found[0][1]


def classify_train_failure(message: str, log_text: str) -> str | None:
    """oom / diverged when the trainer says so (a probe outcome); None for anything else (a plumbing error)."""
    if OOM.search(log_text) or OOM.search(message):
        return "oom"
    if re.search(r"\bexit 3\b", message) or "FloatingPointError" in log_text:
        return "diverged"
    return None


def evaluate_probe(*, train_ok: bool, ms_per_step: float | None, vram_peak_mb: int | None, psnr_test: float | None,
                   psnr_blank: float | None, margin_db: float) -> tuple[str, list[str]]:
    """The S0 pass rule: (pass | fail, the reasons it failed)."""
    reasons = []
    if not train_ok:
        reasons.append("training did not run to the end")
    if ms_per_step is None:
        reasons.append("no ms-per-step figure (the bench gave none and the training time is unknown)")
    if vram_peak_mb is None:
        reasons.append("no peak-VRAM sample (nvidia-smi did not answer)")
    if psnr_test is None:
        reasons.append("no test PSNR in the evaluation")
    elif psnr_blank is None:
        reasons.append("no blank-image baseline to compare the test PSNR with")
    elif psnr_test < psnr_blank + margin_db:
        reasons.append(f"test PSNR {psnr_test:.2f} dB is not {margin_db:g} dB above the blank image's {psnr_blank:.2f} dB")
    return ("pass" if not reasons else "fail"), reasons


def last_jsonl_row(path: Path) -> dict | None:
    try:
        size = path.stat().st_size
        with open(path, "rb") as fh:
            fh.seek(max(0, size - 8192))
            lines = [ln for ln in fh.read().decode("utf-8", errors="replace").splitlines() if ln.strip()]
    except OSError:
        return None
    for ln in reversed(lines):
        try:
            row = json.loads(ln)
        except ValueError:
            continue
        if isinstance(row, dict):
            return row
    return None


def _file_sig(*paths: Path) -> str:
    h = hashlib.sha1()
    for p in paths:
        try:
            h.update(p.read_bytes())
        except OSError:
            h.update(b"-")
    return h.hexdigest()[:12]


def _tail(path: Path, n: int = 20000) -> str:
    try:
        with open(path, "rb") as fh:
            fh.seek(max(0, path.stat().st_size - n))
            return fh.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


# --- the job ---------------------------------------------------------------------------------------------------------

class ProbeJob:
    """The S0 probe; also the base of the full 4D job (splat4d.Splat4dJob), which overrides the class attributes below,
    the stages and the summary but keeps the install, signature, resume and plan machinery."""
    LABEL = "splat-4d-probe"
    REL = PROBE_REL
    WORK_NAME = "splat4d-probe"
    STAGES = STAGES
    READS = READS
    SCRATCH_STAGES = SCRATCH_STAGES
    CLEAN_VERDICTS = ("pass", "no-motion")   # the work dir is dropped after these
    TIMEOUT = TIMEOUT_S

    def __init__(self, run_dir: Path, params: ProbeParams, config, progress: Progress,
                 tools_resolver: Callable | None = None, installer: Callable | None = None):
        self.run = run_dir
        self.p = params
        self.config = config
        self.progress = progress
        self._resolve = tools_resolver or resolve_tools
        self._installer = installer or (lambda log, reinstall=False: ftgs_tool.ensure_installed(progress, log, reinstall=reinstall))
        self._tools: ProbeTools | None = None
        self.out = run_dir / self.REL
        self.logs = self.out / "logs"
        self.work = splat.work_dir(run_dir) / self.WORK_NAME
        self.ds = self.work / "video"
        self.init = self.work / "init.safetensors"
        self.train_run = self.work / "train_run"
        self.scene_rgb = self.ds / "scene_rgb.json"
        self.status_path = self.out / "status.json"
        self.status = _read_json(self.status_path) or {}
        self.sigs: dict[str, str] = {}

    def tools(self) -> ProbeTools:
        if self._tools is None:
            self._tools = self._resolve(self.config)
        return self._tools

    # signatures and records ------------------------------------------------------------------------------------------
    def _records(self) -> dict:
        recs = self.status.get("stages")
        if not isinstance(recs, dict):
            recs = self.status["stages"] = {}
        return recs

    def _info(self, stage: str) -> dict:
        return (self._records().get(stage) or {}).get("info") or {}

    def compute_signatures(self) -> None:
        st = (self.run / "scene.blend").stat()
        scene = {"bytes": st.st_size, "mtime_ns": st.st_mtime_ns}
        marker = ftgs_tool.installed_info() or {}
        s, p = self.sigs, self.p
        s["env"] = _sig({"ftgs": {k: marker.get(k) for k in ("openftgs", "torch", "gsplat", "installed_at")},
                         "script": _file_sig(SPIKE_DIR / "ftgs_env_check.py")})
        s["render"] = _sig({"scene": scene, "frames": p.frames, "cams": p.cams, "heldout": p.heldout, "res": p.res,
                            "samples": p.samples, "layer": "fg",
                            "script": _file_sig(SPIKE_DIR / "render_video.py", SPIKE_DIR / "framespec.py",
                                                SPIKE_DIR / "render_views.py")})
        s["init"] = _sig({"render": s["render"], "per_frame": p.per_frame, "script": _file_sig(SPIKE_DIR / "export_init.py")})
        s["flatten"] = _sig({"render": s["render"], "bg": p.bg, "script": _file_sig(SPIKE_DIR / "flatten_rgba.py")})
        s["train"] = _sig({"flatten": s["flatten"], "init": s["init"], "env": s["env"],
                           "config": json.dumps(self.train_config(), sort_keys=True)})
        s["bench"] = _sig({"train": s["train"]})
        s["eval"] = _sig({"train": s["train"], "bg": p.bg, "script": _file_sig(SPIKE_DIR / "blank_psnr.py")})
        s["report"] = _sig({"bench": s["bench"], "eval": s["eval"], "margin": p.psnr_margin_db})

    def train_config(self) -> dict:
        cfg = json.loads((SPIKE_DIR / "ftgs_otter_fg.json").read_text(encoding="utf-8"))
        cfg["background"] = [float(x) for x in self.p.bg.split(",")]
        cfg.setdefault("optim", {})["iterations"] = self.p.iterations
        cfg.setdefault("init", {})["points_per_frame"] = self.p.per_frame
        return cfg

    def _marker(self, stage: str) -> Path | None:
        return {"env": self.out / "env.json", "render": self.ds / "validate.json", "init": self.init,
                "flatten": self.scene_rgb, "train": None, "bench": self.out / "bench.json",
                "eval": self.out / "metrics.json", "report": self.out / "summary.json"}[stage]

    def done(self, stage: str) -> bool:
        """The stage finished with today's inputs. Scratch stages (render, init, flatten, train) stay done after their
        scratch is dropped: a later stage that needs it asks available() and pulls them back in only then."""
        rec = self._records().get(stage) or {}
        if rec.get("sig") != self.sigs[stage]:
            return False
        if stage in self.SCRATCH_STAGES:
            return True
        marker = self._marker(stage)
        return marker is None or marker.exists()

    def available(self, stage: str) -> bool:
        """The stage's output is on disk (what a later stage reads); the scratch of a finished job is dropped."""
        if stage == "train":
            return (self.train_run / "checkpoint").exists()
        marker = self._marker(stage)
        return marker is None or marker.exists()

    def plan(self) -> list[str]:
        """Stages to run: every one that is not done, plus (transitively) every earlier stage whose output a stage
        to run reads and that is no longer on disk (cleaned scratch, a lost work dir)."""
        if self.p.force:
            return list(self.STAGES)
        need = {s for s in self.STAGES if not self.done(s)}
        grew = True
        while grew:
            grew = False
            for stage in list(need):
                for dep in self.READS.get(stage, ()):
                    if dep not in need and not self.available(dep):
                        need.add(dep)
                        grew = True
        return [s for s in self.STAGES if s in need]

    def write_status(self, current: str | None = None, error: Exception | None = None, stage_name: str | None = None) -> None:
        st = self.status
        if current != st.get("current") or "stage_started_at" not in st:
            st["stage_started_at"] = _now()   # the console's ETA for the running stage reads it
        st.update(schema=SCHEMA, run_id=self.run.name, updated_at=_now(), current=current)
        if error is not None:
            roots = {"work": self.work, "run": self.run, "runner": splat.REPO_ROOT, "home": Path.home()}
            st.update(stage="failed", failed_stage=stage_name or getattr(error, "stage", None),
                      error=splat.scrub_paths(str(error), roots)[:1000])
        else:
            st.pop("error", None)
            st.pop("failed_stage", None)
            st["stage"] = "done" if st.get("verdict") else (current or "pending")
        _write_json(self.status_path, st)

    # helpers -----------------------------------------------------------------------------------------------------------
    def _py(self, stage: str, script: str, args: list, log: Path, timeout: float) -> None:
        t = self.tools()
        self.work.mkdir(parents=True, exist_ok=True)
        _run(stage, [*t.python, str(SPIKE_DIR / script), *[str(a) for a in args]], log, timeout, cwd=self.work, env=t.env)

    def _ftgs(self, stage: str, args: list, log: Path, timeout: float) -> None:
        t = self.tools()
        self.work.mkdir(parents=True, exist_ok=True)
        _run(stage, [*t.ftgs, *[str(a) for a in args]], log, timeout, cwd=self.work, env=t.env)

    # stages --------------------------------------------------------------------------------------------------------------
    def stage_install(self, reinstall: bool = False) -> dict:
        """Install the ftgs venv (unelevated) when it is missing or a reinstall was asked for. The CUDA toolkit and the MSVC
        build tools need an administrator: when they are missing this ends the job at once with verdict "blocked" and the
        one command a person runs on the runner; it never starts anything elevated."""
        if ftgs_tool.installed_info() and not reinstall:
            return {"installed": False}
        try:
            self._installer(self.logs / "install.log", reinstall=reinstall)
        except ftgs_tool.PrereqsMissing as exc:
            raise ProbeFail("install", "prereqs-missing", str(exc)) from exc
        except ftgs_tool.BuildFailed as exc:
            raise ProbeFail("env", "gsplat-build", "gsplat-build: " + exc.error) from exc
        return {"installed": True, "reinstalled": reinstall}

    def stage_env(self) -> dict:
        _rm(self.out / "env.json")
        log = self.logs / "env.log"
        t = self.tools()
        for note in t.env_notes:
            self.progress(f"warning: {note}")
        try:
            self._py("env", "ftgs_env_check.py", ["--out", self.out / "env.json"], log, self.TIMEOUT["env"])
        except StageError as exc:
            data = _read_json(self.out / "env.json") or {}
            error = data.get("error") or ftgs_tool.extract_build_error(_tail(log)) or str(exc)
            tc = self._toolchain(t)
            error += "\n[toolchain] CUDA " + str(tc["cuda_home"]) + "; MSVC " + str(tc["msvc"]) + "; extensions " + str(tc["ext_dir"])
            if t.env_notes:
                error += "\n[build environment] " + "; ".join(t.env_notes)
            kind = data.get("kind") or "gsplat-build"
            raise ProbeFail("env", kind, f"{kind}: {error}") from exc
        data = _read_json(self.out / "env.json") or {}
        if not data.get("ok"):
            raise ProbeFail("env", data.get("kind") or "import", str(data.get("error") or "env check failed"))
        info = {k: data.get(k) for k in ("torch", "cuda", "gpu", "vram_total_mb", "capability", "gsplat", "openftgs", "compile_s")}
        info["toolchain"] = self._toolchain(t)
        return info

    @staticmethod
    def _toolchain(t: ProbeTools) -> dict:
        """Which CUDA toolkit, MSVC and extension dir the build ran with, so a toolchain problem can be told apart from
        a gsplat one."""
        env = t.env or {}
        return {"cuda_home": env.get("CUDA_HOME"), "msvc": env.get("VCToolsVersion") or env.get("VCINSTALLDIR"),
                "ext_dir": env.get("TORCH_EXTENSIONS_DIR"), "notes": list(t.env_notes)}

    def stage_render(self) -> dict:
        _disk_check("render", self.work)
        log = self.logs / "render.log"
        for name in ("validate.json", "scene.json", "video_views.json"):
            _rm(self.ds / name)  # the markers go first: only a finished render leaves them
        args = ["--out", self.ds, "--frames", self.p.frames, "--cams", self.p.cams, "--heldout", self.p.heldout,
                "--res", self.p.res, "--samples", self.p.samples, "--layer", "fg", "--resume"]
        if self.p.cpu:
            args.append("--cpu")
        t0 = time.time()
        try:
            _blender(self.tools(), "render", self.run / "scene.blend", "render_video.py", args, log, self.TIMEOUT["render"])
        except StageError as exc:
            if "nothing moves" in _tail(log):
                raise ProbeFail("render", "no-motion", "nothing moves in the probe frames: use the static splat job") from exc
            raise
        manifest = _read_json(self.ds / "scene.json")
        if not manifest or not manifest.get("images"):
            raise StageError("render", f"render: render_video.py wrote no scene.json; log: {log}")
        missing = [im["path"] for im in manifest["images"] if not (self.ds / im["path"]).is_file()]
        if missing:
            raise StageError("render", f"render: {len(missing)} rendered images are missing (first: {missing[0]})")
        views = _read_json(self.ds / "video_views.json") or {}
        return {"n_images": len(manifest["images"]), "frames": views.get("frames"), "movers": views.get("movers"),
                "backend": views.get("backend"), "render_s": round(time.time() - t0, 1)}

    def stage_init(self) -> dict:
        _rm(self.init)
        _blender(self.tools(), "init", self.run / "scene.blend", "export_init.py",
                 ["--manifest", self.ds / "scene.json", "--out", self.init, "--per-frame", self.p.per_frame,
                  "--frame-step", 1], self.logs / "init.log", self.TIMEOUT["init"])
        if not self.init.is_file() or self.init.stat().st_size == 0:
            raise StageError("init", f"init: export_init.py wrote no points; log: {self.logs / 'init.log'}")
        return {"bytes": self.init.stat().st_size}

    def stage_flatten(self) -> dict:
        _rm(self.scene_rgb)
        self._py("flatten", "flatten_rgba.py", [self.ds / "scene.json", "--bg", self.p.bg], self.logs / "flatten.log",
                 self.TIMEOUT["flatten"])
        if not self.scene_rgb.is_file():
            raise StageError("flatten", f"flatten: flatten_rgba.py wrote no scene_rgb.json; log: {self.logs / 'flatten.log'}")
        return {"images": len((_read_json(self.scene_rgb) or {}).get("images", []))}

    def stage_train(self) -> dict:
        _disk_check("train", self.work)
        cfg_path = self.work / "train_config.json"
        attempt = self.work / "train_attempt.sig"
        sig = self.sigs["train"]
        resume = (self.train_run / "checkpoint").exists() and attempt.is_file() and attempt.read_text().strip() == sig
        if not resume:
            _rm(self.train_run)  # a fresh run directory must be absent or empty
        self.work.mkdir(parents=True, exist_ok=True)
        _write_json(cfg_path, self.train_config())
        attempt.write_text(sig)
        _rm(self.out / "metrics.json")
        args = ["train", self.scene_rgb, "--init", self.init, "--out", self.train_run, "--config", cfg_path,
                "--checkpoint-every", 500]
        if resume:
            args += ["--resume", self.train_run / "checkpoint"]
            self.progress(f"{self.LABEL}: resuming the training from its checkpoint")
        log = self.logs / "train.log"
        t0 = time.time()
        try:
            with splat._VramPeak() as vram:
                self._ftgs("train", args, log, self.TIMEOUT["train"])
        except StageError as exc:
            kind = classify_train_failure(str(exc), _tail(log))
            if kind:
                raise ProbeFail("train", kind, splat.scrub_paths(str(exc), {"work": self.work, "run": self.run})) from exc
            raise
        train_s = time.time() - t0
        if not (self.train_run / "checkpoint").exists():
            raise StageError("train", f"train: ftgs wrote no checkpoint; log: {log}")
        row = last_jsonl_row(self.train_run / "train_log.jsonl") or {}
        if (self.train_run / "train_log.jsonl").is_file():
            shutil.copyfile(self.train_run / "train_log.jsonl", self.out / "train_log.jsonl")
        n = _num(row.get("N"))
        return {"train_s": round(train_s, 1), "iterations": self.p.iterations, "vram_peak_mb": vram.peak_mb,
                "n_gaussians": int(n) if n is not None else None, "resumed": resume}

    def stage_bench(self) -> dict:
        raw = self.work / "ftgs_bench.json"
        _rm(raw)
        _rm(self.out / "bench.json")
        log = self.logs / "bench.log"
        bench_error = None
        with splat._VramPeak() as vram:
            try:
                self._ftgs("bench", ["bench", "train-step", self.scene_rgb, "--out", raw, "--model",
                                     self.train_run / "checkpoint"], log, self.TIMEOUT["bench"])
            except StageError as exc:
                bench_error = splat.scrub_paths(str(exc), {"work": self.work, "run": self.run})  # advisory: the training time stands in
                self.progress(f"warning: ftgs bench train-step failed ({bench_error[:200]}); using the training time")
        doc = _read_json(raw)
        ms, key = ms_per_step_from_bench(doc)
        train = self._info("train")
        train_ms = round(train["train_s"] * 1000.0 / train["iterations"], 3) if train.get("train_s") and train.get("iterations") else None
        source = "ftgs-bench" if ms is not None else ("train-wall" if train_ms is not None else None)
        peaks = [v for v in (train.get("vram_peak_mb"), vram.peak_mb) if v is not None]
        env = self._info("env")
        report = {"schema": SCHEMA, "ms_per_step": ms if ms is not None else train_ms, "ms_per_step_source": source,
                  "ms_per_step_bench_key": key, "train_ms_per_step": train_ms, "train_s": train.get("train_s"),
                  "iterations": train.get("iterations"), "n_gaussians": train.get("n_gaussians"),
                  "vram_peak_mb": max(peaks) if peaks else None, "vram_total_mb": env.get("vram_total_mb"),
                  "vram_sampler": "nvidia-smi whole-GPU memory.used every 5 s (includes other programs)",
                  "ftgs_bench": {"ok": bench_error is None, "error": bench_error, "document": doc},
                  "res": self.p.res, "cams": self.p.cams, "finished_at": _now()}
        _write_json(self.out / "bench.json", report)
        return {"ms_per_step": report["ms_per_step"], "source": source, "vram_peak_mb": report["vram_peak_mb"]}

    def stage_eval(self) -> dict:
        out = self.out / "metrics.json"
        _rm(out)
        self._ftgs("eval", ["eval", self.train_run / "checkpoint", self.scene_rgb, "--split", "test", "--out", out],
                   self.logs / "eval.log", self.TIMEOUT["eval"])
        blank = self.work / "blank.json"
        _rm(blank)
        self._py("eval", "blank_psnr.py", [self.scene_rgb, "--bg", self.p.bg, "--split", "test", "--out", blank],
                 self.logs / "blank.log", self.TIMEOUT["blank"])
        metrics = _read_json(out)
        if metrics is None:
            raise StageError("eval", f"eval: ftgs eval wrote no metrics.json; log: {self.logs / 'eval.log'}")
        b = _read_json(blank) or {}
        return {"psnr_test": psnr_from_metrics(metrics), "psnr_blank": b.get("psnr_mean"), "n_test": b.get("n")}

    def stage_report(self) -> dict:
        summary = self.summary(ok_train=True)
        _write_json(self.out / "summary.json", summary)
        return {"verdict": summary["verdict"]}

    # outcome -----------------------------------------------------------------------------------------------------------
    def summary(self, ok_train: bool, failure: ProbeFail | None = None) -> dict:
        env, train, bench, ev = self._info("env"), self._info("train"), _read_json(self.out / "bench.json") or {}, self._info("eval")
        if failure is not None and failure.kind == "no-motion":
            verdict, reasons = "no-motion", [str(failure)]
        elif failure is not None and failure.kind == "prereqs-missing":
            verdict, reasons = "blocked", [str(failure)]   # the probe could not start: S0 is still unanswered
        elif failure is not None:
            verdict, reasons = "fail", [f"{failure.stage}: {failure.kind}"]
        else:
            verdict, reasons = evaluate_probe(
                train_ok=ok_train, ms_per_step=bench.get("ms_per_step"), vram_peak_mb=bench.get("vram_peak_mb"),
                psnr_test=ev.get("psnr_test"), psnr_blank=ev.get("psnr_blank"), margin_db=self.p.psnr_margin_db)
        ms = bench.get("ms_per_step")
        return {
            "schema": SCHEMA, "run_id": self.run.name, "verdict": verdict, "reasons": reasons, "rule": RULE,
            "ms_per_step": ms, "ms_per_step_source": bench.get("ms_per_step_source"),
            "vram_peak_mb": bench.get("vram_peak_mb"), "vram_total_mb": env.get("vram_total_mb"),
            "psnr_test": ev.get("psnr_test"), "psnr_blank": ev.get("psnr_blank"), "psnr_margin_db": self.p.psnr_margin_db,
            "n_gaussians": train.get("n_gaussians"), "iterations": self.p.iterations, "train_s": train.get("train_s"),
            # 30k iterations at this probe's size; E1 renders 1024 px from 32 cameras, so expect it to be longer
            "projected_30k_steps_h": round(ms * 30000 / 3.6e6, 2) if ms else None,
            "gpu": env.get("gpu"), "torch": env.get("torch"), "cuda": env.get("cuda"), "gsplat": env.get("gsplat"),
            "openftgs": env.get("openftgs"),
            "failure": ({"stage": failure.stage, "kind": failure.kind, "error": str(failure)[:6000]} if failure else None),
            "params": {k: getattr(self.p, k) for k in ("frames", "cams", "heldout", "res", "samples", "iterations", "per_frame", "bg")},
            "frames": self._info("render").get("frames"), "finished_at": _now()}

    def finish_with(self, failure: ProbeFail) -> dict:
        summary = self.summary(ok_train=failure.stage != "train", failure=failure)
        _write_json(self.out / "summary.json", summary)
        self.status["verdict"] = summary["verdict"]
        self.status["failure"] = summary["failure"]
        self.write_status(current=failure.stage)
        return {"status": "done", "verdict": summary["verdict"], "reasons": summary["reasons"], "failure": summary["failure"],
                "dir": self.REL.as_posix()}

    def cleanup(self) -> None:
        _rm(self.work)

    def run_all(self) -> dict:
        if not (self.run / "scene.blend").is_file():
            raise RuntimeError(f"run {self.run.name} has no scene.blend; nothing to probe")
        from .capture import run_hero_is_blank
        if run_hero_is_blank(self.run):
            raise RuntimeError(f"run {self.run.name} has a blank hero render; nothing to probe")
        splat.check_disk_policy(self.run)
        self.out.mkdir(parents=True, exist_ok=True)
        reinstall = splat.force_one_shot(self.status, self.p.reinstall, "reinstall_token")
        if reinstall or not ftgs_tool.installed_info():  # the opt-in tool, installed by the first job that needs it
            self.status.pop("verdict", None)
            self.status.pop("failure", None)
            if reinstall:
                token = os.environ.get(splat.JOB_ID_ENV, "").strip()
                if token:
                    self.status["reinstall_token"] = token  # a preempted or restarted job resumes instead of rebuilding again
            self.write_status(current="install")
            self.progress(f"{self.LABEL}: install")
            try:
                self.stage_install(reinstall)
            except ProbeFail as fail:
                return self.finish_with(fail)
            except StageError as exc:
                self.write_status(error=exc, stage_name="install")
                raise
        self.compute_signatures()
        force = splat.force_one_shot(self.status, self.p.force)
        self.p = dataclasses.replace(self.p, force=force)
        todo = self.plan()
        if not todo:
            self.progress(f"{self.LABEL} {self.run.name}: up to date")
            summary = _read_json(self.out / "summary.json") or {}
            return {"status": "up-to-date", "verdict": summary.get("verdict"), "ran": [], "dir": self.REL.as_posix()}
        self.progress(f"{self.LABEL} {self.run.name}: stages {', '.join(todo)}")
        if force:
            token = os.environ.get(splat.JOB_ID_ENV, "").strip()
            if token:
                self.status["force_token"] = token
            _rm(self.work)
        self.status.pop("verdict", None)
        self.status.pop("failure", None)
        _rm(self.out / "summary.json")
        for stage in todo:
            self._records().pop(stage, None)  # a stage is done only with a record; each stage clears its own output
        ran: dict = {}
        for stage in todo:
            self.write_status(current=stage)
            self.progress(f"{self.LABEL} {self.run.name}: {stage}")
            t0 = time.time()
            try:
                info = getattr(self, f"stage_{stage}")()
            except ProbeFail as fail:
                return self.finish_with(fail)
            except StageError as exc:
                self.write_status(error=exc)
                raise
            except Exception as exc:  # noqa: BLE001 - still a failed stage
                err = StageError(stage, f"{stage}: {type(exc).__name__}: {exc}")
                self.write_status(error=err)
                raise err from exc
            self._records()[stage] = {"sig": self.sigs[stage], "at": _now(), "seconds": round(time.time() - t0, 1), "info": info}
            ran[stage] = info
            self.write_status(current=stage)
        summary = _read_json(self.out / "summary.json") or {}
        self.status["verdict"] = summary.get("verdict")
        if summary.get("verdict") in self.CLEAN_VERDICTS:
            self.cleanup()
        self.write_status()
        return self.final_result(summary, list(ran))

    def final_result(self, summary: dict, ran: list[str]) -> dict:
        return {"status": "done", "verdict": summary.get("verdict"), "reasons": summary.get("reasons"),
                "ms_per_step": summary.get("ms_per_step"), "vram_peak_mb": summary.get("vram_peak_mb"),
                "psnr_test": summary.get("psnr_test"), "psnr_blank": summary.get("psnr_blank"),
                "ran": ran, "dir": self.REL.as_posix()}


def run_splat_4d_probe(run_dir: Path, params: dict, config, progress: Progress,
                       tools_resolver: Callable | None = None, installer: Callable | None = None) -> dict:
    return ProbeJob(run_dir, ProbeParams.from_params(params), config, progress, tools_resolver, installer).run_all()
