"""User intent: turn any finished run into a streamed Gaussian-splat preview on whatever runner holds it,
unattended (the runner is the workhorse, not the dev PC): render training views with the sky left out,
render the sky alone as an equirect skybox, train with Brush, compress to the SOG LOD the web viewer streams,
and keep runs/<id>/splat/status.json current after every stage so the /dev/splats tracker can follow it.

Output contract (shared with the web half, scene-loading-011), all under runs/<id>/splat/:
  status.json        {schema, stage: pending|views|trained|lod|done|failed|blank, updated_at, trainer, steps,
                      n_views, hero_budget, error?, ...}; published_at belongs to the publish step, never
                      this job. pending = started, no stage finished yet; blank = the run's hero render is
                      blank, nothing to splat (not a failure)
                     upgrade / upgrade_attempt: the in-place upgrade's record (splat_upgrade.py); once an
                     upgrade is promoted, steps / n_views / quality describe the upgraded splat
  views.json         render_views.py's camera set, points in Blender Z-up: hero (trained, never held out) +
                     "heldout" QA views, plus a "viewer" block once the LOD exists (lod_up "y": the LOD
                     itself is baked Y-up; there is no "up" key because the points are not rotated)
  train.json         training metrics: steps, splat count, held-out PSNR, minutes, quality check
  sky_equirect.png   Blender world and sky spheres, 4096x2048, env-texture layout (centre +X; the viewer's
                     SKY_YAW_DEG assumes it). The sky is never trained into the splat
  lod/lod-meta.json  + chunk folders: streamed SOG v3 LOD (splat-transform 3.12.0, 4 adaptive-25% levels)
model.ply and the training data stay on the runner (work dir below); run sync never ships them.

Stages are idempotent and resumable: a stage is skipped while its outputs exist and were made with the
same inputs (a signature in status.json), so a preempted or killed job restarts at the first unfinished
stage, and a re-queue with other params redoes only what those params change. force redoes everything.
"""
from __future__ import annotations

import errno
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from .splat_contract import SPLAT_DIR  # what may leave the runner: splat_contract.is_syncable only
from .splat_progress import ProgressTracker, checkpoint_every

SCHEMA = 1

REPO_ROOT = Path(__file__).resolve().parents[2]
SPIKE_DIR = REPO_ROOT / "tools" / "splat-spike"
BRUSH_EXE = REPO_ROOT / ".runner" / "tools" / "brush" / "brush_app.exe"
SPLAT_TRANSFORM_CLI = (REPO_ROOT / ".runner" / "tools" / "splat-transform" / "node_modules"
                       / "@playcanvas" / "splat-transform" / "bin" / "cli.mjs")
WORK_DIR_ENV = "BENCH_SPLAT_WORK_DIR"  # data-disk root for work + model.ply (runner -SplatWorkDir setting)
JOB_ID_ENV = "BENCH_JOB_ID"  # set by job_worker for queued jobs: makes force one-shot across requeues
# Without a work dir, scratch and every model.ply (30-210 MB each, kept for re-conversion) land on the
# runs drive. Renderbox' runs drive has ~14 GB free, so the default must refuse unless there is real room.
MIN_FREE_GB_RUNS_DRIVE = 40.0

TRAINER = "brush"
TRAINER_VERSION = "0.3"
SPLAT_TRANSFORM_VERSION = "3.12.0"
# Bump when view_planner.py, scene_model.py or render_views.py change what the importance planner or V produce
# (poses, counts, component draws): it is in the importance views signature and the bench probes signature, so stale
# plans re-render. By convention, not a hash: a comment edit must not re-render a finished splat. The coverage
# planner's signature never includes it (finished production splats stay valid).
PLANNER_VERSION = 2
SAMPLES = 64            # Cycles spp of the training views (the spike's setting)
HELDOUT_EVERY = 10      # every 10th non-hero view is held out for the quality check, on top of `views`
SKY_WIDTH = 4096        # sky_equirect.png is SKY_WIDTH x SKY_WIDTH/2
SKY_LAYOUT = "env-texture-centre+X"  # sky_equirect.py SKY_CAMERA_EULER_DEG; in the sky signature
# VRAM: the spike peaked at 2.9 GB (whole GPU) for 879 k splats at 15k steps on the 8 GB RTX 4060.
# Brush's default cap is 10 M splats; 2 M keeps the worst case at roughly 2.3x the largest measured
# model, inside 8 GB with the 230 MB idle baseline. train.json records the measured peak.
MAX_SPLATS = 2_000_000
ALPHA_WEIGHT = 0.1      # Brush --match-alpha-weight: L1 on alpha for the RGBA (sky-free) views
LOD_LEVELS = 4
LOD_CHUNK_COUNT = 128
LOD_ROTATION = "90,0,0"  # Blender Z-up -> glTF Y-up, baked into every level (viewer-selection doc)
LOD_DECIMATE = "25%"
# Quality check: flag only clear failures. Absolute PSNR says little (the rainy night market scored
# 22 dB and still beat its GLB); a collapsed model or a floater in front of the hero region does.
QA_MIN_MEAN_DB = 18.0
QA_MIN_HERO_NB_DB = 12.0
MIN_FREE_GB = 3.0       # refuse to start a render/train on a nearly full disk
TIMEOUT_S = {"views": 4 * 3600, "sky": 1800, "train": 3 * 3600, "score": 900, "lod": 3600, "prune": 900}

STAGES = ("views", "sky", "trained", "lod")
# status.json "stage" values (the contract): STAGES' tracker names plus pending/done/failed/blank.
STATUS_STAGES = ("pending", "views", "trained", "lod", "done", "failed", "blank")
LOD_VIEWER_BLOCK = 2    # views.json viewer-block version; in the lod signature (v2: lod_up, no "up")
Progress = Callable[[str], None]

# Kept training images (scene-loading-018): the rendered dataset stays under the splat work dir after success,
# within the retention tiers below,
# so the in-place upgrade and re-training skip the 11 min - 1 h render. Only with a data-disk work dir (the
# runs drive is too small), and never part of any signature: finished splats do not re-render for it.
KEEP_IMAGES_ENV = "BENCH_SPLAT_KEEP_IMAGES"        # 0/false/off disables; default on
# Kept-render retention (user ruling 2026-11-29, "30 soft, then between 30 and 60 a 72h policy, and after 60 hard"),
# over the total size of every kept set on a work root and each set's last use (kept_at, renewed when a job reuses
# it): up to soft_gb everything stays, with no expiry; above it, sets unused for soft_hours go (least recently used
# first) until the total is back at soft_gb, while recently used ones stay; hard_gb is never exceeded: keeping a set
# evicts least recently used sets whatever their age, and a set over it on its own is not kept. config.toml [splat]
# keep_renders_soft_gb / keep_renders_hard_gb / keep_renders_soft_hours. Swept at the start and end of every splat,
# splat-upgrade and splat-bench job and hourly by the console, never touching a set of a run a job is working on.
KEEP_SOFT_GB, KEEP_HARD_GB, KEEP_SOFT_HOURS = 30.0, 60.0, 72.0
# Safety net only: never keep a set while the work disk has less than this free (LRU sets go first to free it).
KEEP_SAFETY_FREE_GB = 10.0
KEEP_SAFETY_FREE_GB_ENV = "BENCH_SPLAT_KEEP_SAFETY_FREE_GB"
KEPT_MARKER = "kept.json"  # inside a kept dataset: {kept_at, run, run_id, bytes, files}; kept_at = last kept or used

# Floater prune stage (scene-loading-013): between trained and lod, off until the benchmark shows it helps.
PRUNE_ENV = "BENCH_SPLAT_PRUNE"            # 1/true/on enables
PRUNE_MIN_OPACITY_ENV = "BENCH_SPLAT_PRUNE_MIN_OPACITY"
PRUNE_MIN_OPACITY = 0.1
TIMEOUT_S_PRUNE = 900


class StageError(RuntimeError):
    def __init__(self, stage: str, message: str):
        self.stage = stage
        super().__init__(message)


@dataclass(frozen=True)
class Params:
    steps: int
    views: int
    resolution: int
    hero_budget: float
    force: bool
    planner: str = "coverage"   # coverage (today's pipeline) | importance (viewer-distribution planner)
    planner_opts: str = ""      # "k=v,..." appended to the planner spec (the bench's context=0 variant)
    # Render knobs (splat-bench variants, scene-loading-016). The defaults are today's pipeline and are left
    # out of the signature, so a finished splat never re-renders.
    samples: int = SAMPLES      # Cycles spp of the training views
    denoise: bool = True
    hires_frac: float = 0.0     # share of views rendered at hires_res (those whose footprint needs it most)
    hires_res: int = 2048
    volumes: bool = True        # False hides volume objects in the training renders (measurement only)
    # Coverage planner's turnaround ring share (config.toml [splat] ring_share, 0 = off); None = the planner's own
    # default. Not in the views signature: finished splats stay valid, a re-plan with the ring needs force.
    ring: float | None = None

    @property
    def max_resolution(self) -> int:
        """What Brush's --max-resolution must allow: the largest view rendered."""
        return max(self.resolution, self.hires_res) if self.hires_frac > 0 else self.resolution


@dataclass(frozen=True)
class TrainKnobs:
    """Brush training knobs a benchmark variant may change. None / 0 = Brush's own default (flag not passed)."""
    max_splats: int = MAX_SPLATS
    lpips_weight: float = 0.0
    growth_grad_threshold: float | None = None
    growth_select_fraction: float | None = None
    growth_stop_iter: int | None = None
    refine_every: int | None = None

    def sig_items(self) -> dict:
        """Only the non-default knobs, so the default pipeline's signature is unchanged."""
        base = TrainKnobs()
        return {k: v for k, v in self.__dict__.items() if v != getattr(base, k)}


@dataclass(frozen=True)
class Tools:
    blender: list[str]          # argv prefix
    brush: list[str]
    splat_transform: list[str]  # [node, cli.mjs]


# --- paths, files, signatures ------------------------------------------------------------------

def work_dir(run_dir: Path) -> Path:
    root = os.environ.get(WORK_DIR_ENV, "").strip()
    return Path(root) / run_dir.name if root else run_dir / SPLAT_DIR / "work"


def model_path(run_dir: Path) -> Path:
    """The raw Brush PLY, kept for re-conversion. Inside splat/ unless a data-disk work root is set."""
    root = os.environ.get(WORK_DIR_ENV, "").strip()
    return (Path(root) / run_dir.name if root else run_dir / SPLAT_DIR) / "model.ply"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _sig(data: dict) -> str:
    return hashlib.sha1(json.dumps(data, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:16]


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def _read_json(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def force_one_shot(status: dict, force: bool, key: str = "force_token") -> bool:
    """force is one-shot per queued job id: a preempted forced job resumes instead of starting over. The caller
    saves status afterwards (the token is kept in status[key])."""
    if not force:
        return False
    token = os.environ.get(JOB_ID_ENV, "").strip()
    return not token or status.get(key) != token


def _rm(path: Path) -> None:
    """Remove a file or tree this job owns (stage outputs, scratch)."""
    if path.is_dir():
        shutil.rmtree(path, ignore_errors=True)
    else:
        path.unlink(missing_ok=True)


def _cross_device(exc: OSError) -> bool:
    return exc.errno == errno.EXDEV or getattr(exc, "winerror", None) == 17  # ERROR_NOT_SAME_DEVICE


def move_atomic(src: Path, dst: Path) -> None:
    """The one way a finished file or folder goes from the work dir to its final place. The work dir
    may be on a data disk (D:) while runs/ is on C:, where os.replace fails (WinError 17), so a
    cross-drive move copies into a "<name>.partial" sibling inside the destination folder, flushes it,
    then renames it into place there: readers never see a half-written dst, and a failed copy leaves
    no partial behind. src is removed once dst is complete."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    if src.is_dir() and dst.exists():
        _rm(dst)  # a folder cannot be renamed over an existing one
    try:
        os.replace(src, dst)
        return
    except OSError as exc:
        if not _cross_device(exc):
            raise
    partial = dst.with_name(dst.name + ".partial")
    _rm(partial)
    try:
        if src.is_dir():
            shutil.copytree(src, partial)
        else:
            with open(src, "rb") as fin, open(partial, "wb") as fout:
                shutil.copyfileobj(fin, fout, 1 << 20)
                fout.flush()
                os.fsync(fout.fileno())
        if src.is_dir() and dst.exists():
            _rm(dst)
        os.replace(partial, dst)  # same folder: same drive
    except BaseException:
        _rm(partial)
        raise
    _rm(src)


_ABS_PATH = re.compile(r"(?<![\w>.-])(?:[A-Za-z]:)?(?:[\\/][^\\/\s;\"'()]+){2,}")


def scrub_paths(message: str, roots: dict[str, Path]) -> str:
    """status.json leaves the runner (sync, publish): no absolute runner paths in it. Known roots become
    <name>/..., any other absolute path its file name."""
    for name, root in sorted(roots.items(), key=lambda kv: -len(str(kv[1]))):
        for form in {str(root), root.as_posix()}:
            message = message.replace(form, f"<{name}>")
    return _ABS_PATH.sub(lambda m: re.split(r"[\\/]", m.group(0))[-1], message)


def ply_vertex_count(path: Path) -> int | None:
    try:
        with open(path, "rb") as f:
            for _ in range(64):
                line = f.readline()
                if not line or line.strip() == b"end_header":
                    break
                parts = line.split()
                if parts[:2] == [b"element", b"vertex"] and len(parts) == 3:
                    return int(parts[2])
    except (OSError, ValueError):
        return None
    return None


def _tree_bytes(path: Path) -> tuple[int, int]:
    files = [p for p in path.rglob("*") if p.is_file()]
    return len(files), sum(p.stat().st_size for p in files)


def total_views(train_views: int, every: int = HELDOUT_EVERY) -> int:
    """Views to render so that `train_views` remain after every `every`th non-hero view is held out."""
    total = train_views
    while every > 0 and total - (total - 1) // every < train_views:
        total += 1
    return total


PLANNERS = ("coverage", "importance")


def planner_spec(planner: str, hero_budget: float, opts: str = "", ring: float | None = None) -> str:
    """render_views --planner value. hero_budget and the turnaround ring share belong to the coverage planner only."""
    spec = f"coverage,hero={hero_budget:g}" if planner == "coverage" else planner
    if planner == "coverage" and ring is not None:
        spec += f",ring={ring:g}"
    return f"{spec},{opts}" if opts else spec


def views_signature(scene: dict, frame, p: Params) -> str:
    """Signature of the rendered view set. For planner coverage with no opts the dict is exactly the one
    finished splats were signed with (no re-render); importance swaps hero_budget for its opts."""
    data = {"scene": scene, "frame": frame, "views": p.views, "resolution": p.resolution,
            "hero_budget": p.hero_budget, "samples": SAMPLES, "heldout_every": HELDOUT_EVERY,
            "film": "transparent", "planner": p.planner}
    if p.planner != "coverage":
        del data["hero_budget"]
        data["planner_version"] = PLANNER_VERSION
    if p.planner_opts:
        data["planner_opts"] = p.planner_opts
    data["samples"] = p.samples
    if not p.denoise:
        data["denoise"] = False
    if p.hires_frac > 0:
        data["hires"] = [p.hires_frac, p.hires_res]
    if not p.volumes:
        data["volumes"] = False
    return _sig(data)


def view_render_args(out: Path, p: Params, frame) -> list:
    """render_views.py arguments of a job's training views (held-out QA views come on top of p.views)."""
    args = ["--out", out, "--views", total_views(p.views), "--res", p.resolution, "--samples", p.samples,
            "--planner", planner_spec(p.planner, p.hero_budget, p.planner_opts, p.ring),
            "--heldout-every", HELDOUT_EVERY, "--transparent", "--resume"]
    if not p.denoise:
        args.append("--no-denoise")
    if p.hires_frac > 0:
        args += ["--hires-frac", p.hires_frac, "--hires-res", p.hires_res]
    if not p.volumes:
        args.append("--no-volumes")
    if frame is not None:
        args += ["--frame", frame]
    return args


def brush_argv(brush: list[str], data: Path, out: Path, steps: int, resolution: int, split_every: int | None,
               knobs: TrainKnobs | None = None) -> list[str]:
    """The Brush command line of one training run (the job and the benchmark train identically)."""
    # Several checkpoints instead of one at the end: each writes an eval_<iter>/ folder and a model.ply
    # that the progress tracker reads (Brush logs nothing to a pipe). The last one is still at the final step.
    every = checkpoint_every(steps)
    argv = [*brush, str(data),
            "--total-steps", str(steps), "--max-resolution", str(resolution),
            "--max-splats", str((knobs or TrainKnobs()).max_splats), "--match-alpha-weight", str(ALPHA_WEIGHT),
            "--export-every", str(every), "--export-path", str(out),
            "--export-name", "model.ply", "--seed", "42"]
    k = knobs or TrainKnobs()
    if k.lpips_weight:
        argv += ["--lpips-loss-weight", str(k.lpips_weight)]
    if k.growth_grad_threshold is not None:
        argv += ["--growth-grad-threshold", str(k.growth_grad_threshold)]
    if k.growth_select_fraction is not None:
        argv += ["--growth-select-fraction", str(k.growth_select_fraction)]
    if k.growth_stop_iter is not None:
        argv += ["--growth-stop-iter", str(k.growth_stop_iter)]
    if k.refine_every:
        argv += ["--refine-every", str(k.refine_every)]
    if split_every:
        argv += ["--eval-split-every", str(split_every), "--eval-every", str(every), "--eval-save-to-disk"]
    return argv


def latest_eval_dir(train_out: Path) -> Path | None:
    evals = sorted((p for p in train_out.glob("eval_*") if p.is_dir() and p.name[5:].isdigit()),
                   key=lambda p: int(p.name[5:]))
    return evals[-1] if evals else None


def score_views(tools: Tools, manifest: Path, eval_dir: Path, views: Path, out: Path, log: Path,
                weights: dict | None = None) -> dict | None:
    """score_heldout.py (Blender's numpy + OIIO) over one Brush eval folder. Raises StageError on a tool
    failure; returns the scores dict (None if the tool wrote nothing)."""
    _rm(out)
    args = ["--manifest", manifest, "--eval-dir", eval_dir, "--views", views, "--out", out]
    if weights:
        args += ["--weights", json.dumps(weights)]
    _blender(tools, "trained", None, "score_heldout.py", args, log, TIMEOUT_S["score"])
    return _read_json(out)


# --- tools and processes -----------------------------------------------------------------------

def resolve_tools(config) -> Tools:
    """The pinned tools runner setup installs (runner-tools.json). Raises naming every missing one."""
    from .glb_optimize import find_node
    node = find_node()
    missing = []
    blender = Path(config.blender_exe)
    if not blender.is_file():
        missing.append(f"blender ({blender})")
    if not BRUSH_EXE.is_file():
        missing.append(f"brush ({BRUSH_EXE})")
    if node is None:
        missing.append("node")
    if not SPLAT_TRANSFORM_CLI.is_file():
        missing.append(f"splat-transform ({SPLAT_TRANSFORM_CLI})")
    if missing:
        raise RuntimeError("splat tools missing: " + "; ".join(missing)
                           + " - rerun setup-and-start-runner.ps1 (it installs them from runner-tools.json)")
    return Tools([str(blender)], [str(BRUSH_EXE)], [node, str(SPLAT_TRANSFORM_CLI)])


def _run(stage: str, argv: list[str], log_path: Path, timeout_s: float, cwd: Path | None = None,
         env: dict | None = None) -> None:
    """Run one tool headless (no window: CREATE_NO_WINDOW), output appended to log_path; its whole
    tree is killed on timeout. Raises StageError with the most telling log line on failure. env replaces the
    default blender_env() (the 4D jobs pass the MSVC + CUDA build environment)."""
    from .blender.launcher import _kill_tree, blender_env
    from .material_preview import error_summary
    log_path.parent.mkdir(parents=True, exist_ok=True)
    start = log_path.stat().st_size if log_path.exists() else 0
    kwargs: dict = {}
    if sys.platform == "win32":
        kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
    else:
        kwargs["start_new_session"] = True
    with open(log_path, "ab") as log:
        log.write(("\n[%s] $ %s\n" % (_now(), subprocess.list2cmdline(argv))).encode("utf-8"))
        log.flush()
        try:
            proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                    cwd=str(cwd) if cwd else None,
                                    env=env if env is not None else blender_env(), **kwargs)
        except OSError as exc:
            raise StageError(stage, f"{stage}: could not start {argv[0]}: {exc}") from exc
        try:
            rc = proc.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            _kill_tree(proc)
            raise StageError(stage, f"{stage}: timed out after {timeout_s / 60:.0f} min; log: {log_path}")
    if rc != 0:
        with open(log_path, "rb") as f:
            f.seek(start)
            text = f.read().decode("utf-8", errors="replace")
        raise StageError(stage, f"{stage}: exit {rc}: {error_summary(text)}; log: {log_path}")


def _blender(tools: Tools, stage: str, blend: Path | None, script: str, args: list[str],
             log_path: Path, timeout_s: float) -> None:
    argv = [*tools.blender, "-b", "--factory-startup"]  # never windowed; user addons never load
    if blend is not None:
        argv.append(str(blend))
    argv += ["--python", str(SPIKE_DIR / script), "--", *[str(a) for a in args]]
    _run(stage, argv, log_path, timeout_s)


class _VramPeak:
    """Whole-GPU used memory sampled with nvidia-smi while Brush trains (the spike's measure)."""

    def __init__(self, interval_s: float = 5.0):
        self.interval_s = interval_s
        self.peak_mb: int | None = None
        self._stop = threading.Event()
        self._thread = None

    def _sample(self) -> None:
        exe = shutil.which("nvidia-smi")
        if exe is None:
            return
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        while not self._stop.is_set():
            try:
                out = subprocess.run([exe, "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                                     capture_output=True, text=True, timeout=10, creationflags=flags).stdout
                used = max(int(x) for x in out.split() if x.strip().isdigit())
                self.peak_mb = max(self.peak_mb or 0, used)
            except (OSError, ValueError, subprocess.SubprocessError):
                pass
            self._stop.wait(self.interval_s)

    def __enter__(self):
        self._thread = threading.Thread(target=self._sample, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=15)


def _spike_module(name):
    spec = importlib.util.spec_from_file_location("splat_" + name, SPIKE_DIR / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _eval_dataset_module():
    return _spike_module("eval_dataset")


def _disk_check(stage: str, path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    free_gb = shutil.disk_usage(path).free / 1024 ** 3
    if free_gb < MIN_FREE_GB:
        raise StageError(stage, f"{stage}: only {free_gb:.1f} GB free at {path} (need {MIN_FREE_GB:g}); "
                                f"set {WORK_DIR_ENV} to a data disk")


def check_disk_policy(run_dir: Path) -> None:
    """Refuse unless the scratch + raw model have a home: a configured data-disk work dir, or a runs
    drive with MIN_FREE_GB_RUNS_DRIVE free (model.ply is kept per run and adds up over a batch)."""
    if os.environ.get(WORK_DIR_ENV, "").strip():
        return
    free_gb = shutil.disk_usage(run_dir).free / 1024 ** 3
    if free_gb < MIN_FREE_GB_RUNS_DRIVE:
        raise RuntimeError(
            f"no splat work dir is set and the runs drive has only {free_gb:.0f} GB free (need "
            f"{MIN_FREE_GB_RUNS_DRIVE:g} GB to keep scratch and model.ply there): set a data-disk folder "
            f"with setup-and-start-runner.ps1 -SplatWorkDir D:\\bench-splat (saved as splat_work_dir "
            f"in .runner\\settings.json)")


# --- kept training images ----------------------------------------------------------------------

def _env_flag(name: str, default: bool) -> bool:
    raw = os.environ.get(name, "").strip().lower()
    if not raw:
        return default
    return raw not in ("0", "false", "off", "no")


def keep_images_default() -> bool:
    return _env_flag(KEEP_IMAGES_ENV, True)


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "").strip() or default)
    except ValueError:
        return default


@dataclass(frozen=True)
class KeepPolicy:
    soft_gb: float = KEEP_SOFT_GB
    hard_gb: float = KEEP_HARD_GB
    soft_hours: float = KEEP_SOFT_HOURS


def keep_policy(config=None) -> KeepPolicy:
    """The retention tiers from config.toml [splat] (defaults 30 GB soft, 60 GB hard, 72 h)."""
    s = getattr(config, "splat", None)
    pick = lambda name, default: float(getattr(s, name, None) or default)  # noqa: E731
    return KeepPolicy(pick("keep_renders_soft_gb", KEEP_SOFT_GB), pick("keep_renders_hard_gb", KEEP_HARD_GB),
                      pick("keep_renders_soft_hours", KEEP_SOFT_HOURS))


def keep_safety_free_gb() -> float:
    return _env_float(KEEP_SAFETY_FREE_GB_ENV, KEEP_SAFETY_FREE_GB)


def kept_bytes(dataset: Path, meta: dict | None) -> int:
    """A kept set's size: its marker's record, else measured (a failed job's set carries no size)."""
    size = (meta or {}).get("bytes")
    return int(size) if isinstance(size, (int, float)) and size > 0 else _tree_bytes(dataset)[1]


def renew_kept(dataset: Path) -> None:
    """A job reused this kept set: it becomes the most recently used one (evicted last). No marker, no-op."""
    meta = _read_json(dataset / KEPT_MARKER)
    if meta and meta.get("kept_at"):
        meta["kept_at"] = _now()
        _write_json(dataset / KEPT_MARKER, meta)


def kept_usage(root: Path) -> dict:
    """What the kept renders on a work root use: {sets, bytes}."""
    sets = kept_datasets(root) if root.is_dir() else []
    return {"sets": len(sets), "bytes": sum(kept_bytes(d, m) for _a, d, m in sets)}


def _free_gb(path: Path) -> float:
    return shutil.disk_usage(path).free / 1024 ** 3


def kept_datasets(root: Path) -> list[tuple[str, Path, dict]]:
    """Every kept dataset under a work root, oldest first: (kept_at, dataset dir, marker)."""
    found = []
    for marker in [*root.glob(f"*/dataset/{KEPT_MARKER}"), *root.glob(f"*/bench/*/dataset/{KEPT_MARKER}"),
                   *root.glob(f"*/upgrade/dataset/{KEPT_MARKER}")]:  # an unfinished upgrade's renders (splat_upgrade)
        meta = _read_json(marker)
        if meta and meta.get("kept_at"):
            found.append((str(meta["kept_at"]), marker.parent, meta))
    return sorted(found, key=lambda t: t[0])


def _evict(dataset: Path, meta: dict, reason: str = "evicted for disk space") -> None:
    """Drop one kept dataset and say so in its run's status.json (best effort: the run may be gone)."""
    _rm(dataset)
    run = meta.get("run")
    variant = meta.get("variant")  # a splat-bench variant's dataset: its own status.json, not the splat job's
    status_path = (Path(run) / "splat_bench" / variant / "status.json" if variant else Path(run) / SPLAT_DIR / "status.json") if run else None
    if meta.get("upgrade"):
        status_path = None  # an unfinished upgrade's set: the run's own kept_dataset record is about another set
    status = _read_json(status_path) if status_path else None
    if status is not None and "kept_dataset" in status:
        status["kept_dataset"] = {"kept": False, "reason": reason, "evicted_at": _now()}
        _write_json(status_path, status)


_GIB = 1024 ** 3


def _age_hours(kept_at: str, now: datetime) -> float:
    try:
        return (now - datetime.fromisoformat(kept_at)).total_seconds() / 3600
    except (TypeError, ValueError):
        return float("inf")  # unreadable time: treat as long unused


def _label(root: Path, dataset: Path) -> str:
    """How an evicted set is named: its run id (or run id/upgrade, run id/bench/variant)."""
    try:
        return dataset.parent.relative_to(root).as_posix()
    except ValueError:
        return dataset.parent.name


def _protected(root: Path, dataset: Path, protect_runs) -> bool:
    try:
        return dataset.relative_to(root).parts[0] in protect_runs
    except (ValueError, IndexError):
        return False


def _apply_tiers(root: Path, policy: KeepPolicy, extra_bytes: int = 0, skip: Path | None = None,
                 protect_runs=(), now: datetime | None = None) -> tuple[list[str], int]:
    """Evict kept sets on root by the tiers, least recently used first. extra_bytes: a set about to be kept (counted,
    never evicted). Sets of protect_runs are counted but never evicted. Returns (evicted labels, total bytes after)."""
    now = now or datetime.now(timezone.utc)
    sets = [(at, d, m, kept_bytes(d, m)) for at, d, m in kept_datasets(root)
            if skip is None or d.resolve() != skip.resolve()]
    total = extra_bytes + sum(b for *_x, b in sets)
    evicted = []
    for at, d, m, b in sets:  # least recently used first
        if total <= policy.soft_gb * _GIB:
            break
        if _protected(root, d, protect_runs):
            continue
        if total > policy.hard_gb * _GIB:
            reason = f"evicted: over the {policy.hard_gb:g} GB hard limit"
        elif _age_hours(at, now) >= policy.soft_hours:
            reason = f"evicted: unused {policy.soft_hours:g} h while over the {policy.soft_gb:g} GB soft limit"
        else:
            continue  # used within soft_hours: stays even above the soft limit
        _evict(d, m, reason)
        total -= b
        evicted.append(_label(root, d))
    return evicted, total


def sweep_kept(root: Path, config=None, protect_runs=(), now: datetime | None = None) -> list[str]:
    """Apply the retention tiers to the kept sets on a work root (the jobs' start/end and the console's hourly sweep:
    the 72 h tier needs time to pass). Sets of runs in protect_runs are never touched. Returns what was evicted."""
    if not root.is_dir():
        return []
    return _apply_tiers(root, keep_policy(config), protect_runs=set(protect_runs), now=now)[0]


def sweep_work_root(config=None, protect_runs=()) -> list[str]:
    """sweep_kept on this machine's data-disk work root (none set: nothing is ever kept, nothing to sweep)."""
    root = os.environ.get(WORK_DIR_ENV, "").strip()
    return sweep_kept(Path(root), config, protect_runs) if root else []


def keep_dataset(dataset: Path, run_dir: Path, root: Path | None = None, variant: str | None = None,
                 config=None, protect_runs=()) -> dict:
    """Decide whether a finished job's rendered dataset stays. Returns the status.json record
    {kept, bytes?, files?, kept_at?, evicted?, reason?}; the caller deletes the dataset when kept is False.
    The retention tiers (KeepPolicy) decide which other sets make room; a set over the hard limit on its own is not
    kept. Safety net: while the disk has less than KEEP_SAFETY_FREE_GB free, LRU sets go too, and if that is still
    not enough this one is not kept."""
    policy = keep_policy(config)
    safety = keep_safety_free_gb()
    root = root or dataset.parent.parent  # <root>/<run id>/dataset (a bench variant passes the work root)
    protect = set(protect_runs)
    files, size = _tree_bytes(dataset)
    if size > policy.hard_gb * _GIB:
        return {"kept": False, "reason": f"over the {policy.hard_gb:g} GB hard limit on its own ({size / _GIB:.1f} GB)"}
    evicted, _total = _apply_tiers(root, policy, extra_bytes=size, skip=dataset, protect_runs=protect)
    for _at, other, meta in kept_datasets(root):  # safety net: a nearly full disk
        if _free_gb(root) >= safety:
            break
        if other.resolve() == dataset.resolve() or _protected(root, other, protect):
            continue
        _evict(other, meta, f"evicted: the work disk had under {safety:g} GB free")
        evicted.append(_label(root, other))
    if _free_gb(root) < safety:
        return {"kept": False, "reason": f"the work disk has under {safety:g} GB free", "evicted": evicted}
    rec = {"kept": True, "bytes": size, "files": files, "kept_at": _now()}
    _write_json(dataset / KEPT_MARKER, {**rec, "run": str(run_dir), "run_id": run_dir.name,
                                         **({"variant": variant} if variant else {})})
    if evicted:
        rec["evicted"] = evicted
    return rec


# --- the job -----------------------------------------------------------------------------------

class SplatJob:
    def __init__(self, run_dir: Path, params: Params, config, progress: Progress,
                 tools_resolver: Callable | None = None, keep_images: bool | None = None,
                 prune: bool | None = None, prune_min_opacity: float | None = None,
                 knobs: TrainKnobs | None = None):
        """keep_images / prune default to their env settings (kept images on, prune off); neither is in
        any views/train signature, so flipping them never re-renders or re-trains a finished splat."""
        self.keep_images = keep_images_default() if keep_images is None else keep_images
        self.prune_on = _env_flag(PRUNE_ENV, False) if prune is None else prune
        try:
            env_opacity = float(os.environ.get(PRUNE_MIN_OPACITY_ENV, "").strip() or PRUNE_MIN_OPACITY)
        except ValueError:
            env_opacity = PRUNE_MIN_OPACITY
        self.prune_min_opacity = env_opacity if prune_min_opacity is None else prune_min_opacity
        self.knobs = knobs or TrainKnobs()   # growth knobs; non-default ones are in the trained signature
        self.run = run_dir
        self.p = params
        self.config = config
        self.progress = progress
        self._resolve = tools_resolver or (lambda cfg: resolve_tools(cfg))  # looked up late (tests)
        self._tools: Tools | None = None
        self.out = run_dir / SPLAT_DIR
        self.work = work_dir(run_dir)
        self.dataset = self.work / "dataset"
        self.logs = self.work / "logs"
        self.model = model_path(run_dir)
        self.pruned_model = self.model.with_name("model.pruned.ply")
        self.prune_record = self.work / "prune.json"
        self.status_path = self.out / "status.json"
        self.status = _read_json(self.status_path) or {}
        self.frame = None
        self.sigs: dict[str, str] = {}

    # status ------------------------------------------------------------------
    def _records(self) -> dict:
        recs = self.status.get("stages")
        if not isinstance(recs, dict):
            recs = self.status["stages"] = {}
        return recs

    def _outputs(self, stage: str) -> list[Path]:
        return {"views": [self.out / "views.json"],
                "sky": [self.out / "sky_equirect.png"],
                "trained": [self.out / "train.json", self.model],
                "prune": [self.prune_record, self.pruned_model],
                "lod": [self.out / "lod"]}[stage]

    def done(self, stage: str) -> bool:
        rec = self._records().get(stage) or {}
        marker = {"views": self.out / "views.json", "sky": self.out / "sky_equirect.png",
                  "trained": self.out / "train.json", "prune": self.prune_record,
                  "lod": self.out / "lod" / "lod-meta.json"}[stage]
        if stage == "prune" and marker.is_file() and (_read_json(marker) or {}).get("skipped") \
                and (self.dataset / "free_space.npz").is_file():
            return False  # skipped for want of the grid, which is back: retry
        return rec.get("sig") == self.sigs[stage] and marker.is_file()

    def _contract_stage(self) -> str:
        reached = None
        for stage in ("views", "trained", "lod"):
            if not self.done(stage):
                break
            reached = stage
        if reached == "lod" and self.done("sky"):
            return "done"
        return reached or "pending"

    def write_status(self, current: str | None = None, error: StageError | None = None) -> None:
        st = self.status
        upgraded = st.get("upgrade") if isinstance(st.get("upgrade"), dict) and st["upgrade"].get("state") == "done" else None
        st.update(schema=SCHEMA, run_id=self.run.name, updated_at=_now(),
                  trainer=f"{TRAINER}@{TRAINER_VERSION}", steps=self.p.steps, n_views=self.p.views,
                  hero_budget=self.p.hero_budget, resolution=self.p.resolution, current=current)
        if upgraded:  # the outputs are the upgrade's (splat_upgrade): what they hold, not this job's params
            st.update(steps=upgraded["steps"], n_views=upgraded["views"],
                      resolution=upgraded.get("resolution", st["resolution"]))
        if self.p.planner != "coverage":
            st["planner"] = self.p.planner  # additive: coverage statuses stay byte-for-byte as before
        else:
            st.pop("planner", None)
        st.pop("published_at", None)  # outputs changed: an earlier publish no longer matches them
        if error is not None:
            roots = {"work": self.work, "run": self.run, "runner": REPO_ROOT, "home": Path.home()}
            st.update(stage="failed", failed_stage=error.stage, error=scrub_paths(str(error), roots)[:1000])
        else:
            st.pop("error", None)
            st.pop("failed_stage", None)
            st["stage"] = self._contract_stage()
        _write_json(self.status_path, st)

    def _record(self, stage: str, seconds: float, **extra) -> None:
        self._records()[stage] = {"sig": self.sigs[stage], "at": _now(), "seconds": round(seconds, 1), **extra}

    def _invalidate(self, stage: str) -> None:
        for path in self._outputs(stage):
            _rm(path)
        self._records().pop(stage, None)

    # planning ----------------------------------------------------------------
    def compute_signatures(self) -> None:
        from .jobs import load_run_metrics, resolve_final_frame
        blend = self.run / "scene.blend"
        st = blend.stat()
        scene = {"bytes": st.st_size, "mtime_ns": st.st_mtime_ns}
        metrics, _err = load_run_metrics(self.run)
        self.frame, warning = resolve_final_frame(self.config, metrics)
        if warning:
            self.progress(f"warning: {warning}")
        self.sigs["views"] = views_signature(scene, self.frame, self.p)
        self.sigs["sky"] = _sig({"scene": scene, "frame": self.frame, "width": SKY_WIDTH, "layout": SKY_LAYOUT})
        self.sigs["trained"] = _sig({"views": self.sigs["views"], "steps": self.p.steps,
                                     "trainer": TRAINER_VERSION, "max_splats": MAX_SPLATS,
                                     "alpha_weight": ALPHA_WEIGHT,
                                     **({"knobs": self.knobs.sig_items()} if self.knobs.sig_items() else {})})
        if self.prune_on:
            self.sigs["prune"] = _sig({"trained": self.sigs["trained"], "min_opacity": self.prune_min_opacity,
                                       "stage": 1})
        self.sigs["lod"] = self._lod_sig()

    def _lod_sig(self) -> str:
        """Signature of what the LOD is built from. The prune part is present only while a prune of this
        configuration actually applied; off, or skipped for want of a grid, the LOD is the raw model's and
        signs exactly as before prune existed (so a later run with the grid retries prune and rebuilds)."""
        lod_sig = {"trained": self.sigs["trained"], "tool": SPLAT_TRANSFORM_VERSION,
                   "levels": LOD_LEVELS, "chunks": LOD_CHUNK_COUNT, "rotation": LOD_ROTATION,
                   "decimate": LOD_DECIMATE, "viewer_block": LOD_VIEWER_BLOCK}
        rec = _read_json(self.prune_record) if self.prune_on else None
        if rec and not rec.get("skipped") and rec.get("sig") == self.sigs.get("prune"):
            lod_sig["prune"] = self.sigs["prune"]
        return _sig(lod_sig)

    def dataset_intact(self) -> bool:
        views = _read_json(self.dataset / "views.json")
        if not views or not isinstance(views.get("views"), list):
            return False
        return all((self.dataset / "images" / v["name"]).is_file() for v in views["views"])

    def plan(self) -> list[str]:
        """Stages to (re)run, in order. A done stage reruns only when a later stage needs its
        intermediate (the dataset images, the raw PLY) and that was cleaned up or lost."""
        stages = self.stages()
        if self.p.force:
            return stages
        need = {s: not self.done(s) for s in stages}
        if need["lod"] and not need["trained"] and not self.model.is_file():
            need["trained"] = True
        if need["trained"] and not need["views"] and not self.dataset_intact():
            need["views"] = True
        if need["trained"] and (self.status.get("upgrade") or {}).get("state") == "done":
            need["views"] = True  # the kept set is the upgrade's: re-render (per-view keys reuse the base views)
        if need["views"]:
            need["trained"] = need["lod"] = True
            # A pre-separation panorama contains only the world. Refresh it
            # alongside a new capture, leaving completed runs untouched.
            if not self._records().get("sky", {}).get("info", {}).get("includes_sky_shells"):
                need["sky"] = True
        if need["trained"]:
            need["lod"] = True
        if "prune" in need:
            if need["trained"]:
                need["prune"] = True
            if need["prune"]:
                need["lod"] = True
        return [s for s in stages if need[s]]

    def stages(self) -> list[str]:
        """STAGES, with the optional prune between trained and lod when it is switched on."""
        return [s for s in ("views", "sky", "trained", "prune", "lod") if s != "prune" or self.prune_on]

    def tools(self) -> Tools:
        if self._tools is None:
            self._tools = self._resolve(self.config)
        return self._tools

    # stages ------------------------------------------------------------------
    def stage_views(self) -> dict:
        _disk_check("views", self.work)
        args = view_render_args(self.dataset, self.p, self.frame)
        # Images from an interrupted render are reused only when it was this same attempt (same
        # signature, so the same scene file and settings); render_views also checks the poses.
        args += self.extra_view_args()
        attempt = self.dataset.parent / "views_attempt.sig"
        if self.p.force or not attempt.is_file() or attempt.read_text().strip() != self.sigs["views"]:
            _rm(self.dataset / "render_sig.txt")
            _rm(self.dataset / "render_sig.json")
        attempt.parent.mkdir(parents=True, exist_ok=True)
        attempt.write_text(self.sigs["views"])
        _rm(self.dataset / "views.json")  # written last by render_views: its presence means complete
        _rm(self.dataset / KEPT_MARKER)  # a re-render is a new dataset; kept again (or not) at the end
        log = self.logs / "views.log"
        start = log.stat().st_size if log.exists() else 0
        _blender(self.tools(), "views", self.run / "scene.blend", "render_views.py", args, log, TIMEOUT_S["views"])
        data = _read_json(self.dataset / "views.json")
        if not data or not data.get("views"):
            # Blender exits 0 after an exception in a --python script, so say what the script printed (j719's
            # background splat reported only "wrote no views.json", and its log went with the work dir)
            from .material_preview import error_summary
            with open(log, "rb") as f:
                f.seek(start)
                why = error_summary(f.read().decode("utf-8", errors="replace"))
            raise StageError("views", f"views: render_views.py wrote no views.json ({why}); log: {log}")
        if not self.dataset_intact():
            raise StageError("views", "views: some rendered images are missing")
        heldout = set(data.get("heldout") or [])
        hero = [v["name"] for v in data["views"] if v.get("kind") == "hero"]
        if heldout & set(hero):
            raise StageError("views", "views: the hero view was held out (it must be trained)")
        data["splat_job"] = {"schema": SCHEMA, "frame_convention": "blender-z-up",
                             "n_train": len(data["views"]) - len(heldout), "n_heldout": len(heldout),
                             "hero": hero[0] if hero else None, "transparent_film": True,
                             "sky": "sky_equirect.png"}
        _write_json(self.out / "views.json", data)
        return {"n_views": len(data["views"]), "n_heldout": len(heldout), "backend": data.get("backend"),
                "render_s_per_view": data.get("render_s_per_view"),
                **{k: data[k] for k in ("rendered_views", "reused_views", "resumed_views") if k in data}}

    def extra_view_args(self) -> list:
        """More render_views.py arguments (the upgrade extends a finished set); none for the plain job."""
        return []

    def resume_args(self, brush_data: Path) -> list[str]:
        """More Brush arguments, after the Brush set is built (the upgrade continues a finished model)."""
        return []

    def resume_step(self) -> int:
        """The step training starts from: 0, or the finished model's step count for an upgrade."""
        return 0

    def stage_sky(self) -> dict:
        partial = self.work / "sky_equirect.partial.png"
        _rm(partial)
        args = ["--out", partial, "--width", SKY_WIDTH]
        if self.frame is not None:
            args += ["--frame", self.frame]
        _blender(self.tools(), "sky", self.run / "scene.blend", "sky_equirect.py", args,
                 self.logs / "sky.log", TIMEOUT_S["sky"])
        if not partial.is_file() or partial.stat().st_size == 0:
            raise StageError("sky", f"sky: no image written; log: {self.logs / 'sky.log'}")
        move_atomic(partial, self.out / "sky_equirect.png")  # work dir (data disk) -> run dir
        return {"width": SKY_WIDTH, "height": SKY_WIDTH // 2, "projection": "equirect",
                "includes_sky_shells": True,
                "frame_convention": "blender-z-up, env-texture layout: image centre looks along +X"}

    def stage_trained(self) -> dict:
        # A retained dataset may predate the pre-render coverage check.
        manifest = _read_json(self.dataset / "views.json") or {}
        try:
            _spike_module("plan_quality").check_coverage(manifest.get("plan") or {})
        except ValueError as exc:
            raise StageError("trained", f"{exc} Force a fresh view plan.") from exc
        _disk_check("trained", self.work)
        brush_data, train_out = self.work / "brush_data", self.work / "train_out"
        _rm(brush_data)
        _rm(train_out)
        try:
            split = _eval_dataset_module().split_dataset(str(self.dataset), str(brush_data))
        except (SystemExit, Exception) as exc:  # noqa: BLE001 - eval_dataset reports with SystemExit
            raise StageError("trained", f"trained: could not build the Brush dataset: {exc}") from exc
        k = split["split_every"]
        argv = brush_argv(self.tools().brush, brush_data, train_out, self.p.steps, self.p.resolution, k,
                         self.knobs) + self.resume_args(brush_data)
        t0 = time.time()
        with _VramPeak() as vram:
            _run("trained", argv, self.logs / "train.log", TIMEOUT_S["train"], cwd=self.work)
        train_s = time.time() - t0
        produced = train_out / "model.ply"
        splats = ply_vertex_count(produced) if produced.is_file() else None
        if not splats:
            raise StageError("trained", f"trained: Brush produced no usable model.ply; log: {self.logs / 'train.log'}")
        heldout, quality = self._score(split, train_out)
        move_atomic(produced, self.model)
        train = {"schema": SCHEMA, "trainer": TRAINER, "trainer_version": TRAINER_VERSION,
                 "steps": self.p.steps, "resolution": self.p.resolution, "max_splats": MAX_SPLATS,
                 "match_alpha_weight": ALPHA_WEIGHT, "n_train": split["n_train"], "n_heldout": split["n_eval"],
                 "splats": splats, "ply_bytes": self.model.stat().st_size,
                 "minutes": round(train_s / 60, 2), "vram_peak_mb": vram.peak_mb,
                 "heldout": heldout, "quality": quality, "sig": self.sigs["trained"], "finished_at": _now()}
        _write_json(self.out / "train.json", train)
        self.status["quality"] = quality["status"]
        return {"splats": splats, "minutes": train["minutes"], "quality": quality["status"],
                "vram_peak_mb": vram.peak_mb}

    def _score(self, split: dict, train_out: Path) -> tuple[dict | None, dict]:
        """Held-out PSNR (Blender's numpy, headless) and the clear-failure check. A scoring problem
        never fails the job: the model is fine, it just goes unscored."""
        if not split["split_every"]:
            return None, {"status": "unscored", "reasons": ["no held-out views"]}
        eval_dir = latest_eval_dir(train_out)
        if eval_dir is None:
            return None, {"status": "unscored", "reasons": ["Brush wrote no eval images"]}
        out = self.work / "heldout.json"
        try:
            scores = score_views(self.tools(), self.work / "brush_data" / "eval_manifest.json", eval_dir,
                                 self.dataset / "views.json", out, self.logs / "score.log")
        except StageError as exc:
            return None, {"status": "unscored", "reasons": [f"scoring failed: {exc}"]}
        if not scores or scores.get("psnr_masked_mean") is None:
            return scores, {"status": "unscored", "reasons": ["no scored held-out views"]}
        reasons = []
        mean = scores["psnr_masked_mean"]
        rows = [v for v in scores.get("views", []) if v.get("psnr_masked") is not None]
        gate = [v["psnr_masked"] for v in rows if v.get("kind") != "anchor"]
        if rows and not gate:  # only operator-marked weak views were held out: measured, never a gate for the splat
            return scores, {"status": "unscored", "reasons": ["only operator-marked views were held out"]}
        if gate and len(gate) < len(rows):  # operator-marked weak views are held out to be measured, not to gate the splat
            mean = sum(gate) / len(gate)
        if mean < QA_MIN_MEAN_DB:
            reasons.append(f"held-out mean {mean:.1f} dB < {QA_MIN_MEAN_DB:g}")
        near = [v for v in scores.get("views", []) if v.get("kind") == "hero_nb"
                and v.get("psnr_masked") is not None]
        near_mean = sum(v["psnr_masked"] for v in near) / len(near) if near else None
        if near_mean is not None and near_mean < QA_MIN_MEAN_DB:
            reasons.append(f"hero-neighbourhood mean {near_mean:.1f} dB < {QA_MIN_MEAN_DB:g}")
        worst = min(near, key=lambda v: v["psnr_masked"], default=None)
        if worst is not None and worst["psnr_masked"] < QA_MIN_HERO_NB_DB:
            reasons.append(f"hero-neighbourhood view {worst['name']} at {worst['psnr_masked']:.1f} dB "
                           f"< {QA_MIN_HERO_NB_DB:g} (floater near the hero?)")
        return scores, {"status": "low_quality" if reasons else "ok", "reasons": reasons,
                        "hero_nb_mean_db": near_mean,
                        "thresholds": {"mean_db": QA_MIN_MEAN_DB, "hero_nb_mean_db": QA_MIN_MEAN_DB, "hero_nb_min_db": QA_MIN_HERO_NB_DB}}

    def stage_prune(self) -> dict:
        """Drop floaters (reachable free space, opacity above the floor) from the raw model into
        model.pruned.ply; model.ply stays untouched. Needs the planner's own free_space.npz in the dataset
        (importance planner); without it the stage records itself as skipped and lod reads the raw model."""
        free = self.dataset / "free_space.npz"
        _rm(self.pruned_model)
        base = {"min_opacity": self.prune_min_opacity, "sig": self.sigs["prune"]}
        if not self.model.is_file():
            raise StageError("prune", f"prune: the raw model is missing ({self.model})")
        if not free.is_file():
            rec = {**base, "skipped": "no free_space.npz in the dataset (the coverage planner writes none)"}
            _write_json(self.prune_record, rec)
            return {"skipped": rec["skipped"]}
        result = self.work / "prune_result.json"
        _rm(result)
        _blender(self.tools(), "prune", None, "splat_floaters.py",
                 ["--ply", self.model, "--free-space", free, "--prune", self.pruned_model,
                  "--min-opacity", self.prune_min_opacity, "--out", result],
                 self.logs / "prune.log", TIMEOUT_S["prune"])
        data = _read_json(result)
        _rm(result)
        if not data or not self.pruned_model.is_file():
            raise StageError("prune", f"prune: no result written; log: {self.logs / 'prune.log'}")
        if not ply_vertex_count(self.pruned_model):
            _rm(self.pruned_model)
            raise StageError("prune", "prune: nothing would be left of the model")
        info = {"kept": data.get("kept"), "pruned": data.get("pruned"),
                "pruned_mass_frac": data.get("pruned_mass_frac")}
        _write_json(self.prune_record, {**base, **info})
        return info

    def lod_source(self) -> Path:
        """The PLY the LOD is built from: the pruned model when the prune stage ran and removed something."""
        rec = _read_json(self.prune_record) if self.prune_on else None
        if rec and not rec.get("skipped") and self.pruned_model.is_file():
            return self.pruned_model
        return self.model

    def stage_lod(self) -> dict:
        if not self.model.is_file():
            raise StageError("lod", f"lod: the raw model is missing ({self.model})")
        source = self.lod_source()
        tmp = self.work / "lod_tmp"
        partial = tmp / "lod"  # built in the work dir, then handed to the run dir as a whole tree
        _rm(tmp)
        _rm(partial)
        tmp.mkdir(parents=True)
        st = [*self.tools().splat_transform, "-w", "--no-tty"]
        d1, d2, d3 = (tmp / f"d{i}.ply" for i in (1, 2, 3))
        log = self.logs / "lod.log"
        t0 = time.time()
        # The viewer-selection doc's export contract, verbatim: adaptive decimation (uniform -d
        # starves the sky), the Y-up rotation baked into every level, SOG v3 (LOD output is v3).
        _run("lod", [*st, str(source), "-r", LOD_ROTATION, "--decimate-adaptive", LOD_DECIMATE, str(d1)],
             log, TIMEOUT_S["lod"])
        _run("lod", [*st, str(d1), "--decimate-adaptive", LOD_DECIMATE, str(d2)], log, TIMEOUT_S["lod"])
        _run("lod", [*st, str(d2), "--decimate-adaptive", LOD_DECIMATE, str(d3)], log, TIMEOUT_S["lod"])
        _run("lod", [*st, str(source), "-r", LOD_ROTATION, "-l", "0", str(d1), "-l", "1", str(d2), "-l", "2",
                     str(d3), "-l", "3", "--lod-chunk-count", str(LOD_CHUNK_COUNT),
                     str(partial / "lod-meta.json")], log, TIMEOUT_S["lod"])
        if not (partial / "lod-meta.json").is_file():
            raise StageError("lod", f"lod: splat-transform wrote no lod-meta.json; log: {log}")
        move_atomic(partial, self.out / "lod")
        _rm(tmp)
        n_files, n_bytes = _tree_bytes(self.out / "lod")
        views = _read_json(self.out / "views.json") or {}
        # lod_up: the LOD tree is baked Y-up (-r 90,0,0). No "up" key: the camera points above stay in
        # Blender Z-up, and the viewer (lib/splatView.ts parseSplatFrame) rotates them itself.
        views["viewer"] = {"format": "sog-lod", "entry": "lod/lod-meta.json", "sog_version": 3,
                           "lod_levels": LOD_LEVELS, "lod_up": "y", "sh_degree": 3,
                           "num_splats": ply_vertex_count(source), "bytes": n_bytes, "files": n_files,
                           "renderer": "playcanvas@2.24.2+jclamp", "profile": "pc-parity-v1",
                           "converter": f"splat-transform@{SPLAT_TRANSFORM_VERSION}"}
        _write_json(self.out / "views.json", views)
        return {"files": n_files, "bytes": n_bytes, "seconds": round(time.time() - t0, 1)}

    def cleanup(self, keep_dataset: bool = False) -> None:
        """Drop the scratch (Brush set, eval images, partial outputs; the rendered views unless
        keep_dataset); keep model.ply and logs. Runs on success and on a failed stage. A killed process
        never gets here, so a preempted render keeps its images and resumes."""
        for name in ("brush_data", "train_out", "lod_tmp", "heldout.json", "sky_equirect.partial.png",
                     *(() if keep_dataset else ("dataset",))):
            _rm(self.work / name)
        for stale in ("lod.partial", "sky_equirect.png.partial"):  # move_atomic leftovers of a killed copy
            _rm(self.out / stale)

    def keep_or_drop_dataset(self) -> bool:
        """After a fully successful job: keep the rendered dataset (scene-loading-018) when kept images are on,
        a data-disk work dir exists (the runs drive is too small), the set is complete and the disk floor
        allows. Records the outcome in status.json "kept_dataset" (sizes only, no paths)."""
        if not self.keep_images or not os.environ.get(WORK_DIR_ENV, "").strip() or not self.dataset_intact():
            return False
        rec = keep_dataset(self.dataset, self.run, config=self.config)
        self.status["kept_dataset"] = rec
        return bool(rec["kept"])

    def cleanup_after_failure(self) -> None:
        """With a data-disk work dir there is room to keep the rendered views, so a rerun after a sky,
        train or lod failure resumes without re-rendering (11 min to 1 h per run). Without one the
        renders go: the runs drive is small (MIN_FREE_GB_RUNS_DRIVE)."""
        keep = bool(os.environ.get(WORK_DIR_ENV, "").strip())
        self.cleanup(keep_dataset=keep)
        if keep and self.dataset.is_dir():  # visible to the keep budget, so a later keep can evict it
            _write_json(self.dataset / KEPT_MARKER, {"kept": True, "failed": True, "kept_at": _now(),
                                                     "run": str(self.run), "run_id": self.run.name})

    def check_disk_policy(self) -> None:
        check_disk_policy(self.run)

    def force_applies(self) -> bool:
        """force is one-shot per job: a preempted or restarted forced job (same job id) resumes instead
        of re-rendering from view 0 every time it is requeued."""
        if not self.p.force:
            return False
        token = os.environ.get(JOB_ID_ENV, "").strip()
        return not token or self.status.get("force_token") != token

    def blank_source(self) -> bool:
        from .capture import run_hero_is_blank
        return run_hero_is_blank(self.run)

    # driver --------------------------------------------------------------------
    def run_all(self) -> dict:
        if not (self.run / "scene.blend").is_file():
            raise RuntimeError(f"run {self.run.name} has no scene.blend; nothing to splat")
        if self.blank_source():
            # The hero rendered blank (12 such status-ok runs exist): skipped, not failed.
            if self.status.get("stage") != "blank":
                self.status = {"schema": SCHEMA, "run_id": self.run.name, "stage": "blank", "updated_at": _now(),
                               "reason": "hero render is blank (capture hero_stats)"}
                _write_json(self.status_path, self.status)
            self.progress(f"splat {self.run.name}: blank hero render, skipped")
            return {"status": "blank", "stage": "blank", "ran": []}
        self.compute_signatures()
        force = self.force_applies()
        self.p = Params(**{**self.p.__dict__, "force": force})
        todo = self.plan()
        if not todo:
            self.progress(f"splat {self.run.name}: up to date")
            return {"status": "up-to-date", "stage": self._contract_stage(), "ran": [],
                    "quality": self.status.get("quality")}
        self.check_disk_policy()
        self.progress(f"splat {self.run.name}: stages {', '.join(todo)}")
        if force:
            token = os.environ.get(JOB_ID_ENV, "").strip()
            if token:
                self.status["force_token"] = token  # consumed: a requeue of this job resumes
        for stage in todo:  # outputs of every stage about to run, and their records, go first
            self._invalidate(stage)
        if "views" in todo:
            self.status.pop("kept_dataset", None)  # the old set is being replaced
        elif "trained" in todo:
            renew_kept(self.dataset)  # retraining on the kept renders: most recently used now
        if "views" in todo or "trained" in todo:
            self.status.pop("upgrade", None)  # the base is rebuilt: an earlier upgrade of it no longer applies
            self.status.pop("upgrade_attempt", None)  # nor a staged one (splat_upgrade), which must never be promoted
        if self.p.force:
            self.status.pop("quality", None)
        ran = {}
        tracker = self.start_progress([s for s in todo if s in STAGES])  # the tracker knows the core stages only
        try:
            for stage in todo:
                self.write_status(current=stage)
                self.progress(f"splat {self.run.name}: {stage}")
                if stage in STAGES:
                    tracker.begin(stage)
                t0 = time.time()
                try:
                    info = getattr(self, f"stage_{stage}")()
                except StageError as exc:
                    if stage in STAGES:
                        tracker.fail(stage, str(exc))
                    self.write_status(error=exc)
                    self.cleanup_after_failure()
                    raise
                except Exception as exc:  # noqa: BLE001 - still a failed stage for the tracker
                    err = StageError(stage, f"{stage}: {type(exc).__name__}: {exc}")
                    if stage in STAGES:
                        tracker.fail(stage, str(err))
                    self.write_status(error=err)
                    self.cleanup_after_failure()
                    raise err from exc
                self._record(stage, time.time() - t0, **({"info": info} if info else {}))
                ran[stage] = info
                if stage == "prune":
                    self.sigs["lod"] = self._lod_sig()  # the LOD is built from what prune actually produced
                if stage in STAGES:
                    tracker.finish(stage)
                self.write_status()
            self.cleanup(keep_dataset=True)  # scratch first: the keep decision must see the space it frees
            if not self.keep_or_drop_dataset():
                _rm(self.dataset)
            self.write_status()
        finally:
            tracker.stop()  # last write: the final or failed state stays in progress.json
        return {"status": "done", "stage": self.status.get("stage"), "ran": list(ran),
                "quality": self.status.get("quality"), "details": ran}

    def start_progress(self, todo: list[str]) -> ProgressTracker:
        """The live progress file (work/progress.json) the console and the runner window read."""
        def hero_name() -> str | None:
            views = _read_json(self.dataset / "views.json") or {}
            entries = views.get("views")
            return next((v.get("name") for v in entries if isinstance(v, dict) and v.get("kind") == "hero"), None) \
                if isinstance(entries, list) else None

        try:
            dataset_rel = self.dataset.relative_to(self.work).as_posix()
        except ValueError:
            dataset_rel = "dataset"
        tracker = ProgressTracker(self.work, self.run.name, steps=self.p.steps,
                                  views_total=total_views(self.p.views), writer=_write_json,
                                  planned=todo, hero_name=hero_name, dataset=dataset_rel,
                                  start_step=self.resume_step())
        tracker.set_ply_counter(ply_vertex_count)
        tracker.start()
        return tracker


def resolve_job_params(params: dict, config) -> tuple[Params, TrainKnobs]:
    """The job's Params and training knobs: each param the job did not set (None / absent) takes the default
    from config.toml [splat] (config.SplatSettings), the one place the splat defaults live."""
    from .config import SplatSettings
    d = getattr(config, "splat", None) or SplatSettings()

    def pick(name):
        value = params.get(name)
        return getattr(d, name) if value is None else value

    p = Params(steps=pick("steps"), views=pick("views"), resolution=pick("resolution"),
               hero_budget=pick("hero_budget"), force=params.get("force", False), planner=pick("planner"),
               samples=pick("samples"), ring=d.ring_param)
    knobs = TrainKnobs(growth_grad_threshold=pick("growth_grad_threshold"),
                       growth_select_fraction=pick("growth_select_fraction"),
                       growth_stop_iter=pick("growth_stop_iter"))
    return p, knobs


def run_splat(run_dir: Path, params: dict, config, progress: Progress,
              tools_resolver: Callable | None = None) -> dict:
    p, knobs = resolve_job_params(params, config)
    return SplatJob(run_dir, p, config, progress, tools_resolver, keep_images=params.get("keep_images"),
                    prune=params.get("prune"), prune_min_opacity=params.get("prune_min_opacity"),
                    knobs=knobs).run_all()
