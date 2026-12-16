"""User intent: make a real 4D (moving) Gaussian splat of a finished animated run, the way 4D splats are made from
multi-camera video, so moving scenes (particles, droplets, whole-body motion) can be shown as a 4D splat: render the
movers from a ring of cameras that turns every frame, train openftgs (FreeTimeGS, Apache-2.0) on it, judge it against
cameras it never saw (per-frame PSNR and a side-by-side MP4 the operator can watch), export it for the web, and splat
the static rest of the scene with the existing splat job. A queued runner job (resumable, preemptible), because heavy
GPU work belongs on the runners.

Spec: docs/design/2026-11-30-splat-4d-video.md (section 5: E1 foreground 4D + E2 static background). It reuses the S0
probe's machinery (splat4d_probe.ProbeJob: install, signatures, resume, plan). Outputs under runs/<id>/splat4d/:
  summary.json      verdict (done | no-motion | blocked | fail), the numbers, GPU minutes per stage, warnings
  metrics.json      ftgs eval of every held-out image (orbit, hero, random held-out cameras), as ftgs wrote it
  frames.json       per-frame PSNR by camera kind (orbit / hero / heldout) next to a blank-background baseline
  video/orbit_compare.mp4, video/hero_compare.mp4 (+ .json per-frame PSNR, .poster.png first/middle/last)
                    [Blender ground truth | 4D splat] along a held-out orbit and from the run's own camera
  fg.sog + fg.json  the 4D layer for the web: SOG v3 with blind fields t_center, t_duration, vel_x/y/z (Y-up like the
                    static LOD); fg.json has the formula, time span and bounds. sog.json says whether it worked.
  bg/               the static background splat (movers hidden), the splat job's published files (lod/, views.json,
                    status.json, train.json, sky_equirect.png); background.json says whether it worked
  model/fg.ftgs.safetensors  the trained 4D model (openftgs FTGS-IF); runner-only, never synced (splat_contract)
  train_log.jsonl, status.json, logs/
Scratch (multi-view video, flattened images, init points, checkpoints) lives in splat.work_dir(run)/splat4d and is
dropped after a finished job. Training checkpoints every checkpoint_every iterations and resumes from the last one
after a kill or a preemption; max_train_hours caps its wall clock across attempts (the job then goes on with the last
checkpoint and says so). Runs whose capture says nothing moved are refused before anything renders.
"""
from __future__ import annotations

import json
import os
import shutil
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from . import splat
from .splat import SPIKE_DIR, StageError, _blender, _disk_check, _now, _read_json, _rm, _sig, _write_json
from .splat4d_probe import (ProbeFail, ProbeJob, Progress, _file_sig, _num, _tail, classify_train_failure,
                            last_jsonl_row, psnr_from_metrics)

SCHEMA = 1
FULL_REL = Path("splat4d")
MODEL_REL = Path("model") / "fg.ftgs.safetensors"   # under FULL_REL; never synced (splat_contract.is_syncable)
STAGES = ("env", "render", "init", "flatten", "train", "model", "eval", "video", "sog", "background", "report")
PROGRESS_STAGES = ("install", *STAGES)
READS = {"init": ("render",), "flatten": ("render",), "train": ("flatten", "init"), "model": ("train",),
         "eval": ("model", "flatten"), "video": ("model", "flatten"), "sog": ("model",)}
SCRATCH_STAGES = ("render", "init", "flatten", "train")
GPU_STAGES = ("env", "render", "train", "model", "eval", "video", "background")
TIMEOUT_S = {"env": 1800, "render": 6 * 3600, "init": 3600, "flatten": 3600, "train": 24 * 3600, "bench": 1800,
             "model": 1800, "eval": 3600, "blank": 1800, "video": 3600, "sog": 3600, "bg_blend": 1800}
VIDEO_KINDS = ("orbit", "hero")
SOG_BLIND = ("vel_x:f16,vel_y:f16", "vel_z:f16,t_center:f16", "t_duration:f16")  # one texture each (4 bytes max)
CLOCK_EVERY_S = 30.0
MIN_TRAIN_TIMEOUT_S = 60.0   # never start an attempt with less than this left on the cap
REF_ITERATIONS = 30000   # the openftgs defaults' growth / relocation windows are set for this many iterations


@dataclass(frozen=True)
class Splat4dParams:
    """Defaults sized for the RTX 4060 Laptop (8 GB) on Renderbox: see default_budget()."""
    frames: str = ""              # empty = the scene's whole frame range
    cams: int = 32
    heldout: int = 2
    res: int = 1024
    samples: int = 32
    per_frame: int = 3000
    iterations: int = 25000
    n_max: int = 600000
    bg: str = "0,0.6,0"
    min_gain_db: float = 3.0      # the 4D render must beat an empty background frame by this much on held-out cameras
    # openftgs's 4D regularization weight (its default 1e-2 for the whole run). Off: on 72 frames x 32 cameras each Gaussian
    # is seen in few steps, Adam turns the small but constant pull into full-size steps, and opacity collapsed (j717:
    # 66% dead and max opacity 0.09 by step 2000, then divergence at ~11k; 3% dead and max 0.95 with it off).
    lambda_reg: float = 0.0
    max_train_hours: float = 2.5
    checkpoint_every: int = 1000
    background: bool = True
    bg_views: int | None = None   # None = the static splat job's defaults (config [splat])
    bg_steps: int | None = None
    video_height: int = 720
    keep_work: bool = False
    force: bool = False
    cpu: bool = False
    reinstall: bool = False

    @classmethod
    def from_params(cls, params: dict) -> "Splat4dParams":
        picked = {k: params[k] for k in cls.__dataclass_fields__ if params.get(k) is not None}
        return cls(**picked)


def default_budget(p: Splat4dParams | None = None, frames: int = 72) -> dict:
    """The GPU-hour estimate behind the defaults, per stage, from what Renderbox (RTX 4060 Laptop, 8 GB) measured on
    the otter on 2026-12-01: rendering costs ~0.70 s of per-image overhead (Cycles sync of 1.9M fur points) plus
    ~0.57 s at 1024 px / 32 spp (smokes: 0.74 s per image at 256 px / 8 spp, 1.27 s at 1024 px / 32 spp); training
    took 213 ms per step at 1024 px with 82k Gaussians, assumed 1.5x that once the model grows to n_max; the static
    background is the otter's measured splat (2.2 + 47.6 + 1.9 min). Training is capped by max_train_hours, so its line
    never exceeds the cap."""
    p = p or Splat4dParams()
    images = frames * (p.cams + p.heldout + 2)
    px = (p.res / 1024.0) ** 2
    render_h = images * (0.70 + 0.57 * px * (p.samples / 32.0)) / 3600.0
    step_s = 0.213 * px * (1.5 if p.n_max >= 300000 else 1.0)
    train_h = min(p.max_train_hours, p.iterations * step_s / 3600.0)
    bg_h = 0.9 if p.background else 0.0
    rest_h = 0.15
    return {"images": images, "render_h": round(render_h, 2), "train_h": round(train_h, 2), "background_h": bg_h,
            "eval_video_export_h": rest_h, "total_h": round(render_h + train_h + bg_h + rest_h, 2),
            "step_ms_assumed": round(step_s * 1000.0, 1), "train_cap_h": p.max_train_hours}


def scaled_windows(iterations: int) -> dict:
    """Growth and relocation windows scaled to a run shorter than openftgs's 30k reference (a 600-step smoke must not
    start growing at 500 and keep relocating past its end); None at or above the reference (the defaults stand)."""
    if iterations >= REF_ITERATIONS:
        return {}
    s = iterations / REF_ITERATIONS
    at = lambda v: max(1, int(round(v * s)))  # noqa: E731
    return {"growth": {"start": at(500), "stop": at(15000)}, "reloc": {"start": at(500), "stop": at(25000), "every": max(10, at(100))}}


def camera_kind(camera_id: str) -> str:
    """render_video.py names test cameras f<frame>_<name>: orbit, hero, or h00.. (random held-out)."""
    name = camera_id.rsplit("_", 1)[-1] if "_" in camera_id else camera_id
    return "heldout" if name.startswith("h") and name[1:].isdigit() else name


def aggregate_eval(metrics: dict | None, blank: dict | None) -> dict:
    """Per-frame and per-kind PSNR of ftgs eval's METRICS.json (entire.images[]), with the blank-background baseline
    per kind from blank_psnr.py's images list. Kinds: orbit, hero, heldout."""
    images = (((metrics or {}).get("entire") or {}).get("images")) or []
    blank_by_cam = {r.get("camera"): r.get("psnr") for r in ((blank or {}).get("images") or [])}
    frames: dict[int, dict] = {}
    kinds: dict[str, dict] = {}
    for im in images:
        cam, value = im.get("camera"), _num(im.get("psnr"))
        if not isinstance(cam, str) or value is None:
            continue
        kind = camera_kind(cam)
        frame = int(im.get("frame_index") or 0)
        row = frames.setdefault(frame, {"frame": frame, "timestamp": im.get("timestamp")})
        row.setdefault(kind, []).append(value)
        k = kinds.setdefault(kind, {"values": [], "blank": []})
        k["values"].append(value)
        b = _num(blank_by_cam.get(cam))
        if b is not None:
            k["blank"].append(b)
    mean = lambda xs: round(sum(xs) / len(xs), 3) if xs else None  # noqa: E731
    out_frames = []
    for f in sorted(frames):
        row = frames[f]
        out_frames.append({k: (mean(v) if isinstance(v, list) else v) for k, v in row.items()})
    out_kinds = {k: {"n": len(v["values"]), "psnr_mean": mean(v["values"]), "psnr_min": round(min(v["values"]), 3),
                     "blank_mean": mean(v["blank"])} for k, v in kinds.items()}
    scene = (((metrics or {}).get("entire") or {}).get("scene")) or {}
    return {"schema": SCHEMA, "kinds": out_kinds, "frames": out_frames,
            "scene": {k: scene.get(k) for k in ("psnr", "ssim1", "flip") if k in scene},
            "psnr_test": psnr_from_metrics(metrics)}


def quality_gate(kinds: dict, min_gain_db: float) -> dict:
    """Does the 4D model beat an empty background frame on the cameras it never trained on? Every held-out kind with a
    score (orbit, heldout; the run camera too) must gain at least min_gain_db over its blank baseline. The S0 probe's
    rule, applied to the full job: j717 trained 25k steps into a model that scored exactly the blank frame."""
    gains = {}
    for kind in ("orbit", "heldout", "hero"):
        k = kinds.get(kind) or {}
        if k.get("psnr_mean") is not None and k.get("blank_mean") is not None:
            gains[kind] = round(k["psnr_mean"] - k["blank_mean"], 3)
    if not gains:
        return {"ok": False, "gains_db": gains, "min_gain_db": min_gain_db, "reason": "no held-out scores to judge the model by"}
    short = {k: g for k, g in gains.items() if g < min_gain_db}
    reason = None
    if short:
        reason = ("the 4D render is no better than an empty frame on held-out cameras: "
                  + ", ".join(f"{k} {g:+.1f} dB" for k, g in short.items()) + f" (needs +{min_gain_db:g} dB)")
    return {"ok": not short, "gains_db": gains, "min_gain_db": min_gain_db, "reason": reason}


def frames_from_log(text: str) -> tuple[int, int] | None:
    """(frames done, frames total) from render_video.py's "[video] frame F (i/n)" lines; None before the first."""
    import re
    found = re.findall(r"\[video\] frame \d+ \((\d+)/(\d+)\)", text)
    return (int(found[-1][0]), int(found[-1][1])) if found else None


class _TrainClock:
    """Adds the training's wall time to a JSON file every CLOCK_EVERY_S, so the max_train_hours cap holds across
    preemptions and restarts (a killed job never reaches a finally)."""

    def __init__(self, path: Path, base_s: float, every_s: float = CLOCK_EVERY_S):
        self.path, self.base_s, self.every_s = path, base_s, every_s
        self._t0 = time.time()
        self._stop = threading.Event()
        self._thread = None

    @property
    def spent_s(self) -> float:
        return self.base_s + (time.time() - self._t0)

    def _write(self) -> None:
        _write_json(self.path, {"spent_s": round(self.spent_s, 1), "updated_at": _now()})

    def _loop(self) -> None:
        while not self._stop.wait(self.every_s):
            try:
                self._write()
            except OSError:
                pass

    def __enter__(self):
        self._t0 = time.time()
        self._write()
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
        try:
            self._write()
        except OSError:
            pass


def _ffmpeg() -> str | None:
    return shutil.which("ffmpeg")


class Splat4dJob(ProbeJob):
    LABEL = "splat-4d"
    REL = FULL_REL
    WORK_NAME = "splat4d"
    STAGES = STAGES
    READS = READS
    SCRATCH_STAGES = SCRATCH_STAGES
    CLEAN_VERDICTS = ("done", "no-motion")
    TIMEOUT = TIMEOUT_S

    def __init__(self, run_dir: Path, params: Splat4dParams, config, progress: Progress, **kw):
        super().__init__(run_dir, params, config, progress, **kw)
        self.model = self.out / MODEL_REL
        self.clock = self.work / "train_clock.json"
        self.bg_run = self.work / "bg_run" / f"{run_dir.name}__bg4d"

    # signatures ---------------------------------------------------------------------------------------------------
    def compute_signatures(self) -> None:
        from . import ftgs_tool
        st = (self.run / "scene.blend").stat()
        scene = {"bytes": st.st_size, "mtime_ns": st.st_mtime_ns}
        marker = ftgs_tool.installed_info() or {}
        s, p = self.sigs, self.p
        s["env"] = _sig({"ftgs": {k: marker.get(k) for k in ("openftgs", "torch", "gsplat", "installed_at")},
                         "script": _file_sig(SPIKE_DIR / "ftgs_env_check.py")})
        s["render"] = _sig({"scene": scene, "frames": p.frames, "cams": p.cams, "heldout": p.heldout, "orbit": 1,
                            "res": p.res, "samples": p.samples, "layer": "fg",
                            "script": _file_sig(SPIKE_DIR / "render_video.py", SPIKE_DIR / "framespec.py",
                                                SPIKE_DIR / "render_views.py")})
        s["init"] = _sig({"render": s["render"], "per_frame": p.per_frame, "script": _file_sig(SPIKE_DIR / "export_init.py")})
        s["flatten"] = _sig({"render": s["render"], "bg": p.bg, "script": _file_sig(SPIKE_DIR / "flatten_rgba.py")})
        s["train"] = _sig({"flatten": s["flatten"], "init": s["init"], "env": s["env"],
                           "config": json.dumps(self.train_config(), sort_keys=True)})
        s["model"] = _sig({"train": s["train"]})
        s["eval"] = _sig({"model": s["model"], "flatten": s["flatten"], "bg": p.bg, "gate": p.min_gain_db,
                          "script": _file_sig(SPIKE_DIR / "blank_psnr.py")})
        s["video"] = _sig({"model": s["model"], "flatten": s["flatten"], "height": p.video_height,
                           "script": _file_sig(SPIKE_DIR / "ftgs_video.py")})
        s["sog"] = _sig({"model": s["model"], "blind": SOG_BLIND, "converter": splat.SPLAT_TRANSFORM_VERSION,
                         "script": _file_sig(SPIKE_DIR / "ftgs_export_ply.py")})
        s["background"] = _sig({"scene": scene, "on": p.background, "frames": p.frames, "views": p.bg_views,
                                "steps": p.bg_steps, "script": _file_sig(SPIKE_DIR / "render_video.py")})
        s["report"] = _sig({k: s[k] for k in ("eval", "video", "sog", "background")})

    def train_config(self) -> dict:
        cfg = json.loads((SPIKE_DIR / "ftgs_otter_fg.json").read_text(encoding="utf-8"))
        cfg["background"] = [float(x) for x in self.p.bg.split(",")]
        cfg.setdefault("optim", {})["iterations"] = self.p.iterations
        cfg.setdefault("growth", {})["n_max"] = self.p.n_max
        cfg.setdefault("init", {})["points_per_frame"] = self.p.per_frame
        cfg.setdefault("loss", {})["lambda_reg"] = self.p.lambda_reg
        for part, values in scaled_windows(self.p.iterations).items():
            cfg.setdefault(part, {}).update(values)
        return cfg

    def _marker(self, stage: str) -> Path | None:
        return {"env": self.out / "env.json", "render": self.ds / "validate.json", "init": self.init,
                "flatten": self.scene_rgb, "train": None, "model": self.model, "eval": self.out / "frames.json",
                "video": self.out / "video" / "orbit_compare.mp4", "sog": self.out / "sog.json",
                "background": self.out / "background.json", "report": self.out / "summary.json"}[stage]

    def done(self, stage: str) -> bool:
        if not super().done(stage):
            return False
        if stage == "background":  # a failed background is recorded, not fatal; a requeue tries it again
            return bool((_read_json(self.out / "background.json") or {}).get("ok"))
        return True

    def plan(self) -> list[str]:
        """The base plan, plus the report whenever anything else runs (run_all drops summary.json before the stages,
        and a retried background alone must still leave a report that says it worked)."""
        todo = super().plan()
        if todo and "report" not in todo:
            todo.append("report")
        return todo

    def available(self, stage: str) -> bool:
        if stage == "train":
            return (self.train_run / "checkpoint").exists()
        return super().available(stage)

    # stages ---------------------------------------------------------------------------------------------------------
    def stage_render(self) -> dict:
        _disk_check("render", self.work)
        log = self.logs / "render.log"
        for name in ("validate.json", "scene.json", "video_views.json"):
            _rm(self.ds / name)
        args = ["--out", self.ds, "--frames", self.p.frames, "--cams", self.p.cams, "--heldout", self.p.heldout,
                "--orbit", 1, "--res", self.p.res, "--samples", self.p.samples, "--layer", "fg", "--resume"]
        if self.p.cpu:
            args.append("--cpu")
        t0 = time.time()
        try:
            _blender(self.tools(), "render", self.run / "scene.blend", "render_video.py", args, log, self.TIMEOUT["render"])
        except StageError as exc:
            if "nothing moves" in _tail(log):
                raise ProbeFail("render", "no-motion", "nothing moves in this run: use the static splat job") from exc
            raise
        manifest = _read_json(self.ds / "scene.json")
        if not manifest or not manifest.get("images"):
            raise StageError("render", f"render: render_video.py wrote no scene.json; log: {log}")
        missing = [im["path"] for im in manifest["images"] if not (self.ds / im["path"]).is_file()]
        if missing:
            raise StageError("render", f"render: {len(missing)} rendered images are missing (first: {missing[0]})")
        views = _read_json(self.ds / "video_views.json") or {}
        kinds: dict[str, int] = {}
        for im in manifest["images"]:
            k = "train" if im.get("split") == "train" else camera_kind(im["camera"])
            kinds[k] = kinds.get(k, 0) + 1
        return {"n_images": len(manifest["images"]), "kinds": kinds, "frames": views.get("frames"),
                "fps": views.get("fps"), "movers": views.get("movers"), "backend": views.get("backend"),
                "render_s": round(time.time() - t0, 1)}

    def stage_train(self) -> dict:
        _disk_check("train", self.work)
        cfg_path = self.work / "train_config.json"
        attempt = self.work / "train_attempt.sig"
        sig = self.sigs["train"]
        checkpoint = self.train_run / "checkpoint"
        recover_checkpoint(checkpoint)   # a kill between openftgs's two renames leaves it set aside, not gone
        resume = checkpoint.exists() and attempt.is_file() and attempt.read_text().strip() == sig
        if not resume:
            _rm(self.train_run)
            _rm(self.clock)
        self.work.mkdir(parents=True, exist_ok=True)
        _write_json(cfg_path, self.train_config())
        attempt.write_text(sig)
        spent = float((_read_json(self.clock) or {}).get("spent_s") or 0.0)
        budget_s = self.p.max_train_hours * 3600.0
        log = self.logs / "train.log"
        capped = False
        vram_peak = None
        if resume and spent >= budget_s:
            capped = True
            self.progress(f"{self.LABEL}: the training already used its {self.p.max_train_hours:g} h; keeping the last checkpoint")
        else:
            args = [self.scene_rgb, "--init", self.init, "--out", self.train_run, "--config", cfg_path,
                    "--checkpoint-every", self.p.checkpoint_every, "--keep-checkpoints", 1]
            if resume:
                args += ["--resume", checkpoint]
                self.progress(f"{self.LABEL}: resuming the training from its checkpoint ({spent / 3600:.2f} h used)")
            try:
                with splat._VramPeak() as vram, _TrainClock(self.clock, spent):
                    try:
                        # through ftgs_train.py: a checkpoint save that fails for a moment is retried, then skipped (j718)
                        self._py("train", "ftgs_train.py", args, log, max(MIN_TRAIN_TIMEOUT_S, budget_s - spent))
                    finally:
                        vram_peak = vram.peak_mb
            except StageError as exc:
                if "timed out" in str(exc) and checkpoint.exists():
                    capped = True
                    self.progress(f"{self.LABEL}: training stopped at its {self.p.max_train_hours:g} h cap; "
                                  "going on with the last checkpoint")
                else:
                    kind = classify_train_failure(str(exc), _tail(log))
                    if kind:
                        raise ProbeFail("train", kind, splat.scrub_paths(str(exc), {"work": self.work, "run": self.run})) from exc
                    raise
        if not checkpoint.exists():
            raise StageError("train", f"train: ftgs wrote no checkpoint; log: {log}")
        rows_path = self.train_run / "train_log.jsonl"
        row = last_jsonl_row(rows_path) or {}
        if rows_path.is_file():
            shutil.copyfile(rows_path, self.out / "train_log.jsonl")
        spent_total = float((_read_json(self.clock) or {}).get("spent_s") or 0.0)
        reached = checkpoint_iteration(checkpoint)
        n = _num(row.get("num_gaussians", row.get("N")))
        return {"iterations": self.p.iterations, "iteration_reached": reached, "capped": capped,
                "train_s": round(spent_total, 1), "ms_per_step": round(spent_total * 1000.0 / reached, 1) if reached else None,
                "vram_peak_mb": vram_peak, "n_gaussians": int(n) if n is not None else None, "resumed": resume}

    def stage_model(self) -> dict:
        tmp = self.model.with_name(self.model.name + ".partial")
        _rm(tmp)
        self.model.parent.mkdir(parents=True, exist_ok=True)
        self._ftgs("model", ["export", self.train_run / "checkpoint", "--format", "ftgs-if", "--out", tmp],
                   self.logs / "model.log", self.TIMEOUT["model"])
        if not tmp.is_file():
            raise StageError("model", f"model: ftgs export wrote nothing; log: {self.logs / 'model.log'}")
        os.replace(tmp, self.model)
        return {"bytes": self.model.stat().st_size, "iteration": checkpoint_iteration(self.train_run / "checkpoint")}

    def stage_eval(self) -> dict:
        metrics_path = self.out / "metrics.json"
        _rm(metrics_path)
        _rm(self.out / "frames.json")
        self._ftgs("eval", ["eval", self.model, self.scene_rgb, "--split", "test", "--out", metrics_path],
                   self.logs / "eval.log", self.TIMEOUT["eval"])
        blank = self.work / "blank.json"
        _rm(blank)
        self._py("eval", "blank_psnr.py", [self.scene_rgb, "--bg", self.p.bg, "--split", "test", "--out", blank],
                 self.logs / "blank.log", self.TIMEOUT["blank"])
        metrics = _read_json(metrics_path)
        if metrics is None:
            raise StageError("eval", f"eval: ftgs eval wrote no metrics.json; log: {self.logs / 'eval.log'}")
        agg = aggregate_eval(metrics, _read_json(blank))
        agg["gate"] = quality_gate(agg["kinds"], self.p.min_gain_db)
        _write_json(self.out / "frames.json", agg)
        return {"psnr_test": agg["psnr_test"], "kinds": agg["kinds"], "gate": agg["gate"]}

    def stage_video(self) -> dict:
        ffmpeg = _ffmpeg()
        if ffmpeg is None:
            raise StageError("video", "video: ffmpeg is not on PATH (the harness needs it for videos)")
        manifest = _read_json(self.scene_rgb) or {}
        fps = float((manifest.get("metadata") or {}).get("fps") or 24.0)
        present = {camera_kind(im["camera"]) for im in manifest.get("images", []) if im.get("split") == "test"}
        video_dir = self.out / "video"
        out: dict = {}
        for kind in VIDEO_KINDS:
            if kind not in present:
                continue
            wd = self.work / f"video_{kind}"
            _rm(wd)
            log = self.logs / "video.log"
            self._py("video", "ftgs_video.py", ["request", self.scene_rgb, "--kind", kind, "--bg", self.p.bg,
                                                "--out-dir", wd], log, self.TIMEOUT["video"])
            listing = (_read_json(wd / f"{kind}.requests.json") or {}).get("chunks") or []
            for chunk in listing:
                self._ftgs("video", ["render", self.model, "--request", wd / chunk["request"], "--out", wd / chunk["renders"]],
                           log, self.TIMEOUT["video"])
            target = video_dir / f"{kind}_compare.mp4"
            self._py("video", "ftgs_video.py", ["compose", self.scene_rgb, "--kind", kind, "--dir", wd, "--out", target,
                                                "--ffmpeg", ffmpeg, "--fps", fps, "--height", self.p.video_height],
                     log, self.TIMEOUT["video"])
            info = _read_json(target.with_suffix(".json")) or {}
            out[kind] = {"video": target.relative_to(self.out).as_posix(), "frames": info.get("frames"),
                         "psnr_mean": info.get("psnr_mean"), "psnr_min": info.get("psnr_min"),
                         "bytes": target.stat().st_size if target.is_file() else None}
            _rm(wd)
        if "orbit" not in out:
            raise StageError("video", "video: the render has no orbit test cameras (render_video.py --orbit)")
        return out

    def stage_sog(self) -> dict:
        """Advisory: the web export. A failure is recorded in sog.json and the job goes on (the eval video is the
        deliverable; the export is the next step's input)."""
        from .glb_optimize import find_node
        gate = self._info("eval").get("gate") or (_read_json(self.out / "frames.json") or {}).get("gate") or {}
        if gate and not gate.get("ok"):
            # A model no better than an empty frame is a failed job, never "done": stop before the export and the hour of
            # background splatting. The eval video is already made, so the operator can see what it learned.
            raise ProbeFail("eval", "no-better-than-blank", gate.get("reason") or "the 4D render does not beat an empty frame")
        record: dict = {"schema": SCHEMA, "ok": False, "at": _now(), "blind": list(SOG_BLIND),
                        "converter": f"splat-transform@{splat.SPLAT_TRANSFORM_VERSION}"}
        ply = self.work / "fg4d.ply"
        target = self.out / "fg.sog"
        tmp = self.work / "fg.partial.sog"
        log = self.logs / "sog.log"
        try:
            node = find_node()
            if node is None or not splat.SPLAT_TRANSFORM_CLI.is_file():
                raise StageError("sog", "sog: node or splat-transform is not installed on this runner")
            self._py("sog", "ftgs_export_ply.py", [self.model, "--out", ply, "--meta", self.out / "fg.json"], log,
                     self.TIMEOUT["sog"])
            argv = [node, str(splat.SPLAT_TRANSFORM_CLI), "-w", "--no-tty", str(ply), "-r", splat.LOD_ROTATION]
            for group in SOG_BLIND:
                argv += ["--sog-blind", group]
            argv.append(str(tmp))
            splat._run("sog", argv, log, self.TIMEOUT["sog"])
            if not tmp.is_file():
                raise StageError("sog", f"sog: splat-transform wrote nothing; log: {log}")
            os.replace(tmp, target)
            meta = _read_json(self.out / "fg.json") or {}
            record.update(ok=True, file="fg.sog", bytes=target.stat().st_size, count=meta.get("count"))
        except (StageError, OSError) as exc:
            record["error"] = splat.scrub_paths(str(exc), {"work": self.work, "run": self.run})[:2000]
            self.progress(f"warning: {self.LABEL}: web export failed ({record['error'][:200]})")
        finally:
            _rm(ply)
            _rm(tmp)
        _write_json(self.out / "sog.json", record)
        return {k: record.get(k) for k in ("ok", "bytes", "count", "error")}

    def stage_background(self) -> dict:
        """E2: the static scene with the movers hidden, through the existing splat job on a derived run folder in the
        work dir (only its scene.blend); its published files are copied to splat4d/bg/. Recorded, never fatal."""
        record: dict = {"schema": SCHEMA, "ok": False, "at": _now()}
        if not self.p.background:
            record.update(ok=True, skipped=True)
            _write_json(self.out / "background.json", record)
            return {"skipped": True}
        try:
            blend = self.bg_run / "scene.blend"
            blend_sig = self.bg_run / "bg_blend.sig"
            want = self.sigs["background"]
            if not (blend.is_file() and blend_sig.is_file() and blend_sig.read_text().strip() == want):
                self.bg_run.mkdir(parents=True, exist_ok=True)
                _rm(blend)
                _blender(self.tools(), "background", self.run / "scene.blend", "render_video.py",
                         ["--out", self.work / "bg_blend_scratch", "--frames", self.p.frames, "--write-bg-blend", blend],
                         self.logs / "background.log", self.TIMEOUT["bg_blend"])
                if not blend.is_file():
                    raise StageError("background", "background: render_video.py wrote no background blend")
                blend_sig.write_text(want)   # the splat job's own signatures then resume it after a kill
            params = {k: v for k, v in (("views", self.p.bg_views), ("steps", self.p.bg_steps)) if v is not None}
            result = splat.run_splat(self.bg_run, params, self.config, self.progress)
            src = self.bg_run / splat.SPLAT_DIR
            dst = self.out / "bg"
            dst.mkdir(parents=True, exist_ok=True)
            for name in ("views.json", "status.json", "train.json", "sky_equirect.png"):
                if (src / name).is_file():
                    shutil.copyfile(src / name, dst / name)
            if (src / "lod").is_dir():
                _rm(dst / "lod")
                shutil.copytree(src / "lod", dst / "lod")
            train = _read_json(src / "train.json") or {}
            record.update(ok=(dst / "lod" / "lod-meta.json").is_file(), stage=result.get("stage"),
                          quality=result.get("quality"), psnr=(train.get("heldout") or {}).get("psnr_mean"),
                          splats=train.get("splats") or train.get("num_splats"))
            if not record["ok"]:
                record["error"] = f"the splat job ended at stage {result.get('stage')!r} without a LOD"
        except Exception as exc:  # noqa: BLE001 - recorded; the 4D result stands without its background
            record["error"] = splat.scrub_paths(f"{type(exc).__name__}: {exc}", {"work": self.work, "run": self.run})[:2000]
            self.progress(f"warning: {self.LABEL}: background splat failed ({record['error'][:200]})")
        if not record.get("ok"):
            record["logs"] = self._keep_bg_logs()
        _write_json(self.out / "background.json", record)
        return {k: record.get(k) for k in ("ok", "psnr", "splats", "error")}

    def _keep_bg_logs(self) -> str | None:
        """The background splat job's logs live in its work dir, which cleanup() drops after a done 4D job (j719 lost
        the views.log of its failed background that way); keep them under splat4d/logs/bg/."""
        src = splat.work_dir(self.bg_run) / "logs"
        if not src.is_dir():
            return None
        dst = self.logs / "bg"
        dst.mkdir(parents=True, exist_ok=True)
        for log in src.glob("*.log"):
            shutil.copyfile(log, dst / log.name)
        return (dst.relative_to(self.out)).as_posix()

    def stage_report(self) -> dict:
        summary = self.summary(ok_train=True)
        _write_json(self.out / "summary.json", summary)
        return {"verdict": summary["verdict"]}

    # outcome -----------------------------------------------------------------------------------------------------------
    def summary(self, ok_train: bool, failure: ProbeFail | None = None) -> dict:
        recs = self._records()
        env, render, train = self._info("env"), self._info("render"), self._info("train")
        frames = _read_json(self.out / "frames.json") or {}
        sog = _read_json(self.out / "sog.json") or {}
        bg = _read_json(self.out / "background.json") or {}
        video = self._info("video")
        if failure is not None and failure.kind == "no-motion":
            verdict, reasons = "no-motion", [str(failure)]
        elif failure is not None and failure.kind == "prereqs-missing":
            verdict, reasons = "blocked", [str(failure)]
        elif failure is not None:
            verdict, reasons = "fail", [f"{failure.stage}: {failure.kind}"]
            if failure.kind == "no-better-than-blank":
                reasons.append(str(failure))
        else:
            verdict, reasons = "done", []
        warnings = []
        if train.get("capped"):
            warnings.append(f"training stopped at the {self.p.max_train_hours:g} h cap at iteration "
                            f"{train.get('iteration_reached')} of {train.get('iterations')}")
        if sog and not sog.get("ok"):
            warnings.append("web export failed: " + str(sog.get("error"))[:300])
        if bg and not bg.get("ok"):
            warnings.append("background splat failed: " + str(bg.get("error"))[:300])
        minutes = {s: round(float((recs.get(s) or {}).get("seconds") or 0.0) / 60.0, 1) for s in STAGES if s in recs}
        if train.get("train_s") is not None:   # the training's own clock spans every attempt (a stage record only the last)
            minutes["train"] = round(float(train["train_s"]) / 60.0, 1)
        gpu_h = round(sum(minutes.get(s, 0.0) for s in GPU_STAGES) / 60.0, 2)
        kinds = frames.get("kinds") or {}
        return {
            "schema": SCHEMA, "run_id": self.run.name, "verdict": verdict, "reasons": reasons, "warnings": warnings,
            "psnr": {k: (kinds.get(k) or {}).get("psnr_mean") for k in ("orbit", "hero", "heldout")},
            "psnr_blank": {k: (kinds.get(k) or {}).get("blank_mean") for k in ("orbit", "hero", "heldout")},
            "psnr_test": frames.get("psnr_test"),
            "videos": {k: v.get("video") for k, v in video.items() if isinstance(v, dict)},
            "frames": render.get("frames"), "fps": render.get("fps"), "n_images": render.get("n_images"),
            "movers": render.get("movers"),
            "train": {k: train.get(k) for k in ("iterations", "iteration_reached", "capped", "train_s", "ms_per_step",
                                                "vram_peak_mb", "n_gaussians")},
            "web": {"ok": sog.get("ok"), "file": sog.get("file"), "bytes": sog.get("bytes"), "count": sog.get("count")},
            "background": {"ok": bg.get("ok"), "psnr": bg.get("psnr"), "splats": bg.get("splats"),
                           "skipped": bg.get("skipped")},
            "stage_minutes": minutes, "gpu_hours": gpu_h,
            "gpu": env.get("gpu"), "torch": env.get("torch"), "gsplat": env.get("gsplat"), "openftgs": env.get("openftgs"),
            "failure": ({"stage": failure.stage, "kind": failure.kind, "error": str(failure)[:6000]} if failure else None),
            "params": {k: getattr(self.p, k) for k in ("frames", "cams", "heldout", "res", "samples", "per_frame",
                                                       "iterations", "n_max", "bg", "max_train_hours", "background",
                                                       "lambda_reg", "min_gain_db")},
            "finished_at": _now()}

    def final_result(self, summary: dict, ran: list[str]) -> dict:
        return {"status": "done", "verdict": summary.get("verdict"), "reasons": summary.get("reasons"),
                "warnings": summary.get("warnings"), "psnr": summary.get("psnr"), "videos": summary.get("videos"),
                "gpu_hours": summary.get("gpu_hours"), "ran": ran, "dir": self.REL.as_posix()}

    def cleanup(self) -> None:
        if self.p.keep_work:
            return
        _rm(splat.work_dir(self.bg_run))   # the background splat's scratch and model.ply (a data-disk root, if set)
        _rm(self.work)

    def run_all(self) -> dict:
        from .capture import run_motion_verdict
        verdict = run_motion_verdict(self.run)
        if verdict:
            raise RuntimeError(f"run {self.run.name}: the capture found {verdict.replace('-', ' ')} (nothing in the scene "
                               "moves), so there is nothing for a 4D splat; use the static splat job")
        return super().run_all()


def recover_checkpoint(checkpoint: Path) -> bool:
    """openftgs saves a checkpoint by renaming the old one aside (.checkpoint.old-<pid>) and the new one in; a kill
    between the two renames leaves only the set-aside copy. Put the newest set-aside checkpoint back (what
    openftgs.io._recover_set_aside does on its next save), so the job resumes instead of starting over. True when it
    restored one."""
    if checkpoint.exists():
        return False
    aside = [p for p in checkpoint.parent.glob(f".{checkpoint.name}.old-*")
             if p.is_dir() and ((_read_json(p / "manifest.json") or {}).get("format") == "ftgs-checkpoint")]
    if not aside:
        return False
    newest = max(aside, key=lambda p: p.stat().st_mtime)
    os.replace(newest, checkpoint)
    return True


def checkpoint_iteration(checkpoint: Path) -> int | None:
    """The iteration an openftgs checkpoint directory was saved at (its manifest.json)."""
    for name in ("manifest.json", "MANIFEST.json"):
        data = _read_json(checkpoint / name)
        if data is not None:
            it = data.get("iteration")
            return int(it) if isinstance(it, (int, float)) and not isinstance(it, bool) else None
    return None


def run_splat_4d(run_dir: Path, params: dict, config, progress: Progress, tools_resolver=None, installer=None) -> dict:
    return Splat4dJob(run_dir, Splat4dParams.from_params(params), config, progress,
                      tools_resolver=tools_resolver, installer=installer).run_all()
