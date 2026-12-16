"""User intent: measure whether a splat camera planner is better, on the views a visitor will actually look from:
one planner variant of one run is rendered, trained with Brush and scored on probe views drawn from the viewer
distribution V (shared by every variant of the run), plus floater mass, GPU minutes and a contact sheet. It runs
as a queued runner job like the splat job (resumable, preemptible) and never writes runs/<id>/splat/.

Outputs, runs/<id>/splat_bench/ (outside splat/, so run sync brings them to the dev PC; not on any publish list):
  probes.json                  shared by the run's variants: probe poses + V meta + the signature it was made with
  <variant>/bench.json         {schema, variant, planner, sigs, n_train, n_probe, gpu_minutes, splats, scores,
                                floaters, knobs, params, plan, finished_at}
  <variant>/probe_scores.json  score_heldout.py output (per component, V-weighted, per view)
  <variant>/contact.png        GT | splat for the hero, 3 orbit, 1 look-up and 1 fly probe
  <variant>/views.json         the plan's views.json (copy)
  <variant>/status.json        stage signatures (resume) and the failure, if any
Scratch and model.ply stay in the work dir (splat.work_dir(run)/bench): probes/ shared, <variant>/ per variant.
Stages are signed like the splat job's: a stage is skipped while its outputs exist and its inputs are unchanged.
"""
from __future__ import annotations

import dataclasses
import json
import math
import os
import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from . import splat
from .splat import (Params, StageError, Tools, _blender, _disk_check, _now, _read_json, _rm, _run, _sig,
                    _write_json, SPIKE_DIR, TIMEOUT_S)

SCHEMA = 1
BENCH_DIR = "splat_bench"
STAGES = ("probes", "views", "assemble", "train", "score", "floaters", "report")
STAGES_PRUNE = ("probes", "views", "assemble", "train", "prune", "score", "floaters", "report")  # prune=on variants
VARIANT_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
LOOKUP_PITCH_DEG = 5.0   # a view looks up above this pitch (the plan's lookup_frac rule)
TIMEOUT_S = {**TIMEOUT_S, "probes": 3600, "floaters": 900, "contact": 300, "prune": 900}
Progress = Callable[[str], None]


KNOB_NAMES = ("samples", "denoise", "hires_frac", "hires_res", "volumes", "lpips_weight", "max_splats",
              "growth_grad_threshold", "growth_select_fraction", "growth_stop_iter", "refine_every", "w_hero_nb", "w_idle",
              "hero_cap", "prune", "prune_min_opacity")


@dataclass(frozen=True)
class BenchParams:
    variant: str
    planner: str
    planner_opts: str
    views: int
    steps: int
    resolution: int
    probes: int
    probe_res: int
    probe_samples: int
    probe_seed: int
    force: bool
    # Variant knobs (scene-loading-016, ruling 8). Every default is today's pipeline and stays out of the
    # signatures, so variants finished before the knobs existed stay up to date.
    samples: int = splat.SAMPLES
    denoise: bool = True
    hires_frac: float = 0.0              # share of views at hires_res (importance planner: by res_need)
    hires_res: int = 2048
    volumes: bool = True                 # False: volume objects hidden in the training renders (measurement only)
    lpips_weight: float = 0.0            # Brush --lpips-loss-weight (0 = off)
    max_splats: int | None = None        # None = splat.MAX_SPLATS
    growth_grad_threshold: float | None = None
    growth_select_fraction: float | None = None
    growth_stop_iter: int | None = None  # None = Brush's default (15000: with 15k steps growth never stops)
    refine_every: str | None = None      # None = Brush's default, "auto" = the number of training images, or an int
    w_hero_nb: float | None = None       # V weights (importance planner)
    w_idle: float | None = None
    hero_cap: float | None = None        # ceiling on main-camera-anchored views (ruling 10); None = planner default (off)
    prune: bool = False                  # prune stage between train and score
    prune_min_opacity: float = 0.1

    @property
    def full_planner_opts(self) -> str:
        """planner_opts plus the V-weight and cap knobs, as one "k=v,..." string for the planner spec."""
        extra = [f"{k}={v:g}" for k, v in (("w_hero_nb", self.w_hero_nb), ("w_idle", self.w_idle),
                                           ("hero_cap", self.hero_cap)) if v is not None]
        if extra and self.planner != "importance":
            raise ValueError("w_hero_nb, w_idle and hero_cap need planner importance")
        return ",".join(x for x in (self.planner_opts, *extra) if x)

    def splat_params(self) -> Params:
        return Params(steps=self.steps, views=self.views, resolution=self.resolution, hero_budget=0.4,
                      force=self.force, planner=self.planner, planner_opts=self.full_planner_opts,
                      samples=self.samples, denoise=self.denoise, hires_frac=self.hires_frac,
                      hires_res=self.hires_res, volumes=self.volumes)

    def train_knobs(self, n_train: int | None = None) -> splat.TrainKnobs:
        refine = self.refine_every
        if refine == "auto":
            refine = n_train  # "about the number of training images"
        return splat.TrainKnobs(max_splats=self.max_splats or splat.MAX_SPLATS, lpips_weight=self.lpips_weight,
                                growth_grad_threshold=self.growth_grad_threshold,
                                growth_select_fraction=self.growth_select_fraction,
                                growth_stop_iter=self.growth_stop_iter,
                                refine_every=int(refine) if refine else None)

    def knob_record(self) -> dict:
        """Every knob with its value, for bench.json (defaults included: a reader sees what was run)."""
        return {"samples": self.samples, "denoise": self.denoise, "hires_frac": self.hires_frac,
                "hires_res": self.hires_res, "volumes": self.volumes, "lpips_weight": self.lpips_weight,
                "max_splats": self.max_splats or splat.MAX_SPLATS,
                "growth_grad_threshold": self.growth_grad_threshold,
                "growth_select_fraction": self.growth_select_fraction, "growth_stop_iter": self.growth_stop_iter,
                "refine_every": self.refine_every,
                "w_hero_nb": self.w_hero_nb, "w_idle": self.w_idle, "hero_cap": self.hero_cap,
                "prune": self.prune, "prune_min_opacity": self.prune_min_opacity if self.prune else None}

    def nondefault_knobs(self) -> dict:
        from dataclasses import fields
        out = {}
        for f in fields(self):
            if f.name in KNOB_NAMES and getattr(self, f.name) != f.default:
                out[f.name] = getattr(self, f.name)
        return out

    def train_sig_extra(self) -> dict:
        """The training knobs that differ from today's, for the train signature (empty for a default variant)."""
        extra = self.train_knobs(None).sig_items()
        if self.refine_every:
            extra["refine_every"] = self.refine_every   # "auto" depends on n_train, which the assemble sig covers
        if self.hires_frac > 0:
            extra["max_resolution"] = self.splat_params().max_resolution
        return extra


_NPY_FMT = {"<f8": "d", "<f4": "f", "<i8": "q", "<i4": "i", "|u1": "B", "<u1": "B", "|b1": "B"}


def read_npz(path: Path, keys: tuple[str, ...]) -> dict:
    """Named arrays of an .npz as flat Python lists, without numpy (the harness venv has none; the reach
    check only needs the small grid header and the packed reachable bits)."""
    import struct
    import zipfile
    out = {}
    with zipfile.ZipFile(path) as zf:
        for key in keys:
            data = zf.read(key + ".npy")
            if data[:6] != b"\x93NUMPY":
                raise ValueError(f"{key}: not an .npy member")
            major = data[6]
            hlen, off = (int.from_bytes(data[8:10], "little"), 10) if major == 1 else (int.from_bytes(data[8:12], "little"), 12)
            header = data[off:off + hlen].decode("latin1")
            descr = re.search(r"'descr':\s*'([^']+)'", header).group(1)
            fmt = _NPY_FMT[descr]
            raw = data[off + hlen:]
            n = len(raw) // struct.calcsize(fmt)
            out[key] = list(struct.unpack("<%d%s" % (n, fmt), raw))
    return out


def outside_reach_frac(free_space: Path, positions: list[list[float]]) -> dict:
    """Ruling 4 as a measure: the fraction of camera positions whose voxel is NOT reachable in the scene
    model's fine grid (a position outside the grid counts as outside). numpy-free."""
    arr = read_npz(free_space, ("origin", "cell", "dims", "reachable"))
    (ox, oy, oz), cell, (dx, dy, dz), bits = arr["origin"], arr["cell"][0], [int(d) for d in arr["dims"]], arr["reachable"]
    outside = 0
    for x, y, z in positions:
        i, j, k = (int(math.floor((c - o) / cell)) for c, o in ((x, ox), (y, oy), (z, oz)))
        inside = 0 <= i < dx and 0 <= j < dy and 0 <= k < dz
        flat = (i * dy + j) * dz + k
        if not (inside and bits[flat >> 3] & (0x80 >> (flat & 7))):  # np.packbits: big bit order
            outside += 1
    n = len(positions)
    return {"outside_reach_frac": round(outside / n, 4) if n else None, "n_noncontext": n}


def bench_work(run_dir: Path) -> Path:
    return splat.work_dir(run_dir) / "bench"


class BenchJob:
    def __init__(self, run_dir: Path, params: BenchParams, config, progress: Progress,
                 tools_resolver: Callable | None = None):
        self.run = run_dir
        self.p = params
        self.config = config
        self.progress = progress
        self._resolve = tools_resolver or (lambda cfg: splat.resolve_tools(cfg))
        self._tools: Tools | None = None
        self.shared = run_dir / BENCH_DIR
        self.out = self.shared / params.variant
        self.work = bench_work(run_dir)
        self.pwork = self.work / "probes"                 # shared by the variants
        self.vwork = self.work / params.variant
        self.probe_set = self.pwork / "set"
        self.free_space = self.pwork / "free_space.npz"
        self.dataset = self.vwork / "dataset"
        self.brush_data = self.vwork / "brush_data"
        self.train_out = self.vwork / "train_out"
        self.model = self.vwork / "model.ply"
        self.logs = self.vwork / "logs"
        self.status_path = self.out / "status.json"
        self.status = _read_json(self.status_path) or {}
        self.model_pruned = self.vwork / "model_pruned.ply"
        self.frame = None
        self.sigs: dict[str, str] = {}

    # signatures and records ----------------------------------------------------
    def tools(self) -> Tools:
        if self._tools is None:
            self._tools = self._resolve(self.config)
        return self._tools

    def _records(self) -> dict:
        recs = self.status.get("stages")
        if not isinstance(recs, dict):
            recs = self.status["stages"] = {}
        return recs

    def probes_json(self) -> dict | None:
        return _read_json(self.shared / "probes.json")

    def compute_signatures(self) -> None:
        from .jobs import load_run_metrics, resolve_final_frame
        st = (self.run / "scene.blend").stat()
        scene = {"bytes": st.st_size, "mtime_ns": st.st_mtime_ns}
        metrics, _err = load_run_metrics(self.run)
        self.frame, warning = resolve_final_frame(self.config, metrics)
        if warning:
            self.progress(f"warning: {warning}")
        sp = self.p.splat_params()
        s = self.sigs
        s["probes"] = _sig({"scene": scene, "frame": self.frame, "n": self.p.probes, "res": self.p.probe_res,
                            "samples": self.p.probe_samples, "seed": self.p.probe_seed, "source": "v", "v": 1,
                            "planner_version": splat.PLANNER_VERSION})
        s["views"] = splat.views_signature(scene, self.frame, sp)
        s["assemble"] = _sig({"views": s["views"], "probes": s["probes"]})
        train = {"assemble": s["assemble"], "steps": self.p.steps, "resolution": self.p.resolution,
                 "trainer": splat.TRAINER_VERSION, "max_splats": splat.MAX_SPLATS,
                 "alpha_weight": splat.ALPHA_WEIGHT}
        if self.p.train_sig_extra():
            train["knobs"] = self.p.train_sig_extra()
        s["train"] = _sig(train)
        s["prune"] = _sig({"train": s["train"], "min_opacity": self.p.prune_min_opacity, "v": 1})
        s["score"] = _sig({"train": s["train"]})
        s["floaters"] = _sig({"train": s["train"], "probes": s["probes"]})
        report = {"score": s["score"], "floaters": s["floaters"], "variant": self.p.variant,
                  "planner": self.p.planner, "opts": self.p.planner_opts}
        if self.p.nondefault_knobs():
            report["knobs"] = self.p.nondefault_knobs()
        s["report"] = _sig(report)

    def _marker(self, stage: str) -> Path | None:
        """The file whose presence (with a matching record) means the stage is done. assemble has none: its
        output is scratch (the Brush set) that cleanup drops, so its record alone says done. It must never
        share another stage's marker: a requeue from assemble would delete that stage's output."""
        return {"probes": self.shared / "probes.json", "views": self.out / "views.json",
                "assemble": None,
                "train": self.model, "prune": self.vwork / "prune.json",
                "score": self.out / "probe_scores.json", "floaters": self.vwork / "floaters.json",
                "report": self.out / "bench.json"}[stage]

    def done(self, stage: str) -> bool:
        if stage == "probes":
            pj = self.probes_json()
            return bool(pj and pj.get("sig") == self.sigs["probes"] and self.probe_set.joinpath("views.json").is_file()
                        and self.free_space.is_file() and self._set_intact(self.probe_set))
        rec = self._records().get(stage) or {}
        marker = self._marker(stage)
        return rec.get("sig") == self.sigs[stage] and (marker is None or marker.is_file())

    @staticmethod
    def _set_intact(d: Path) -> bool:
        views = _read_json(d / "views.json")
        return bool(views and isinstance(views.get("views"), list)
                    and all((d / "images" / v["name"]).is_file() for v in views["views"]))

    def plan(self) -> list[str]:
        """Stages to run, in order: the first unfinished one and everything after it, moved back to the
        earliest stage whose scratch input was cleaned up or lost."""
        stages = self.stages
        if self.p.force:
            return list(stages)
        first = next((i for i, s in enumerate(stages) if not self.done(s)), None)
        if first is None:
            return []
        scratch = {"assemble": lambda: self._set_intact(self.dataset),
                   "train": lambda: self.brush_data.joinpath("eval_manifest.json").is_file(),
                   "score": lambda: splat.latest_eval_dir(self.train_out) is not None,
                   # score follows prune: its eval images (train_out) are needed unless the score is already done
                   "prune": lambda: self.model.is_file() and (self.done("score") or splat.latest_eval_dir(self.train_out) is not None),
                   "floaters": lambda: self.model.is_file(),
                   "report": lambda: True}
        i = first
        while i > 1 and stages[i] in scratch and not scratch[stages[i]]():
            i -= 1
        if i < first:
            return list(stages[i:])  # scratch was lost: everything from the earliest stage that can redo it
        # signatures chain, so a later stage that is still done (e.g. score after only prune_min_opacity changed) stays
        return [stages[first]] + [s for s in stages[first + 1:] if not self.done(s)]

    @property
    def stages(self) -> tuple[str, ...]:
        return STAGES_PRUNE if self.p.prune else STAGES

    def write_status(self, current: str | None = None, error: StageError | None = None) -> None:
        st = self.status
        st.update(schema=SCHEMA, run_id=self.run.name, variant=self.p.variant, planner=self.p.planner,
                  updated_at=_now(), current=current)
        if error is not None:
            roots = {"work": self.work, "run": self.run, "runner": splat.REPO_ROOT, "home": Path.home()}
            st.update(stage="failed", failed_stage=error.stage,
                      error=splat.scrub_paths(str(error), roots)[:1000])
        else:
            st.pop("error", None)
            st.pop("failed_stage", None)
            st["stage"] = "done" if self.done("report") else (current or "pending")
        _write_json(self.status_path, st)

    # stages --------------------------------------------------------------------
    def stage_probes(self) -> dict:
        _disk_check("probes", self.pwork)
        for path in (self.shared / "probes.json", self.probe_set, self.free_space):
            _rm(path)
        poses = self.pwork / "probes_in.json"
        _rm(poses)
        log = self.pwork / "logs"
        args = ["--out", poses, "--source", "v", "--n", self.p.probes, "--seed", self.p.probe_seed,
                "--free-space", self.free_space]
        if self.frame is not None:
            args += ["--frame", self.frame]
        blend = self.run / "scene.blend"
        _blender(self.tools(), "probes", blend, "probe_views.py", args, log / "probe_views.log", TIMEOUT_S["probes"])
        data = _read_json(poses)
        if not data or not data.get("views"):
            raise StageError("probes", f"probes: probe_views.py wrote no probes; log: {log / 'probe_views.log'}")
        args = ["--out", self.probe_set, "--views", len(data["views"]), "--res", self.p.probe_res,
                "--samples", self.p.probe_samples, "--planner", f"file:{poses}", "--no-hero",
                "--heldout-every", 0, "--transparent", "--resume"]
        if self.frame is not None:
            args += ["--frame", self.frame]
        t0 = time.time()
        _blender(self.tools(), "probes", blend, "render_views.py", args, log / "probe_render.log", TIMEOUT_S["views"])
        if not self._set_intact(self.probe_set):
            raise StageError("probes", f"probes: the probe views did not render; log: {log / 'probe_render.log'}")
        if not self.free_space.is_file():
            raise StageError("probes", "probes: probe_views.py wrote no free_space.npz")
        data.update(schema=SCHEMA, sig=self.sigs["probes"], rendered_at=_now(),
                    render_s=round(time.time() - t0, 1), res=self.p.probe_res, samples=self.p.probe_samples)
        _write_json(self.shared / "probes.json", data)  # last: its signature means the probe set is complete
        return {"n_probe": len(data["views"]), "counts": data.get("counts"),
                "render_s": data["render_s"]}

    def stage_views(self) -> dict:
        _disk_check("views", self.vwork)
        sp = self.p.splat_params()
        args = splat.view_render_args(self.dataset, sp, self.frame)
        attempt = self.vwork / "views_attempt.sig"
        if self.p.force or not attempt.is_file() or attempt.read_text().strip() != self.sigs["views"]:
            _rm(self.dataset / "render_sig.txt")
            _rm(self.dataset / "render_sig.json")
        self.vwork.mkdir(parents=True, exist_ok=True)
        attempt.write_text(self.sigs["views"])
        _rm(self.dataset / "views.json")
        _rm(self.out / "views.json")
        t0 = time.time()
        _blender(self.tools(), "views", self.run / "scene.blend", "render_views.py", args,
                 self.logs / "views.log", TIMEOUT_S["views"])
        data = _read_json(self.dataset / "views.json")
        if not data or not data.get("views"):
            raise StageError("views", f"views: render_views.py wrote no views.json; log: {self.logs / 'views.log'}")
        if not self._set_intact(self.dataset):
            raise StageError("views", "views: some rendered images are missing")
        _write_json(self.out / "views.json", data)
        return {"n_views": len(data["views"]), "n_heldout": len(data.get("heldout") or []),
                "render_s": round(time.time() - t0, 1)}

    def stage_assemble(self) -> dict:
        _rm(self.brush_data)
        _rm(self.train_out)
        plan_views = _read_json(self.dataset / "views.json") or {}
        n_train = len(plan_views.get("views", [])) - len(plan_views.get("heldout") or [])
        probes = _read_json(self.probe_set / "views.json") or {}
        n_probe = len(probes.get("views", []))
        ed = splat._eval_dataset_module()
        _k, fit = ed.fit_layout(n_train, n_probe)
        if fit != n_probe:
            raise StageError("assemble", f"assemble: Brush cannot split {n_train} train + {n_probe} probe views "
                                         f"exactly (the most it can is {fit} probes); change --probes or --views")
        # The plan's own QA heldouts are a second eval set, so the retrained score can be compared with the
        # production train.json (I10). Brush splits only some counts exactly: the probes must all stay, so
        # keep the most heldouts a layout exists for (possibly none).
        n_held = len(plan_views.get("heldout") or [])
        keep = next(h for h in range(n_held, -1, -1) if ed.fit_layout(n_train, n_probe + h)[1] == n_probe + h)
        specs = [f"probe={self.probe_set}"]
        if keep:
            specs.append(f"heldout={self.dataset}#heldout:{keep}")
        try:
            k, n_tr, n_ev = ed.build_eval_dataset(str(self.dataset), specs, str(self.brush_data), drop_heldout=True)
        except (SystemExit, Exception) as exc:  # noqa: BLE001 - eval_dataset reports with SystemExit
            raise StageError("assemble", f"assemble: could not build the Brush dataset: {exc}") from exc
        return {"split_every": k, "n_train": n_tr, "n_probe": n_probe, "n_heldout": keep,
                "n_heldout_dropped": n_held - keep}

    def stage_train(self) -> dict:
        _disk_check("train", self.vwork)
        manifest = _read_json(self.brush_data / "eval_manifest.json") or {}
        k = manifest.get("split_every")
        _rm(self.train_out)
        n_train = manifest.get("n_train")
        argv = splat.brush_argv(self.tools().brush, self.brush_data, self.train_out, self.p.steps,
                                self.p.splat_params().max_resolution, k, self.p.train_knobs(n_train))
        t0 = time.time()
        with splat._VramPeak() as vram:
            _run("train", argv, self.logs / "train.log", TIMEOUT_S["train"], cwd=self.vwork)
        train_s = time.time() - t0
        produced = self.train_out / "model.ply"
        splats = splat.ply_vertex_count(produced) if produced.is_file() else None
        if not splats:
            raise StageError("train", f"train: Brush produced no usable model.ply; log: {self.logs / 'train.log'}")
        if splat.latest_eval_dir(self.train_out) is None:
            raise StageError("train", f"train: Brush wrote no eval images; log: {self.logs / 'train.log'}")
        splat.move_atomic(produced, self.model)  # the eval images stay in train_out for the score stage
        return {"splats": splats, "train_s": round(train_s, 1), "vram_peak_mb": vram.peak_mb}

    def _manifest_part(self, name: str, folder: Path) -> Path:
        """eval_manifest.json cut down to the eval images that come from one source folder (the probe set and
        the plan's heldouts share view_NNNN names, so they are scored apart, each against its own kinds)."""
        manifest = _read_json(self.brush_data / "eval_manifest.json") or {}
        want = os.path.normcase(os.path.abspath(folder / "images"))
        keep = [m for m in manifest.get("images", [])
                if m.get("eval") and os.path.normcase(os.path.abspath(os.path.dirname(m["source"]))) == want]
        path = self.vwork / name
        _write_json(path, {**manifest, "images": keep})
        return path

    def stage_score(self) -> dict:
        probes = self.probes_json() or {}
        weights = ((probes.get("viewer_dist") or {}).get("weights")) or {}
        eval_dir = splat.latest_eval_dir(self.train_out)
        # kind comes from the probe set (V component), not from eval_dataset's tag: a --no-hero set's
        # view_0000 is tagged "hero" there
        scores = splat.score_views(self.tools(), self._manifest_part("manifest_probe.json", self.probe_set),
                                   eval_dir, self.probe_set / "views.json", self.out / "probe_scores.json",
                                   self.logs / "score.log", weights)
        if not scores or not scores.get("views"):
            _rm(self.out / "probe_scores.json")
            raise StageError("score", f"score: no probe view was scored; log: {self.logs / 'score.log'}")
        held = None
        _rm(self.out / "heldout_scores.json")
        if ((self._records().get("assemble") or {}).get("info") or {}).get("n_heldout"):
            held = splat.score_views(self.tools(), self._manifest_part("manifest_heldout.json", self.dataset),
                                     eval_dir, self.dataset / "views.json", self.out / "heldout_scores.json",
                                     self.logs / "score_heldout.log")
        used = self._contact_sheet(eval_dir, scores)
        return {"n_scored": scores.get("n"), "n_heldout_scored": (held or {}).get("n"),
                "contact": bool(used), "contact_pairs": used}

    def _contact_sheet(self, eval_dir: Path, scores: dict) -> list[dict]:
        """Hero + 3 orbit + 1 look-up + 1 fly probe, GT | splat. A sheet problem never fails the job."""
        probes = self.probes_json() or {}
        by_name = {v["name"]: v for v in (_read_json(self.probe_set / "views.json") or {}).get("views", [])}
        # probes.json names are probe_NN; the rendered set renames them view_NNNN in the same order
        pitch = {rendered["name"]: src.get("pitch_deg")
                 for src, rendered in zip(probes.get("views", []), by_name.values())}
        rows = {r["name"]: r for r in scores.get("views", [])}
        kind = lambda n: by_name[n].get("kind")  # noqa: E731
        names = [n for n in sorted(rows) if n in by_name]
        pick = [n for n in names if kind(n) == "hero"][:1] + [n for n in names if kind(n) == "orbit"][:3]
        up = sorted((n for n in names if pitch.get(n) is not None and n not in pick),
                    key=lambda n: -pitch[n])[:1]
        pick += up + [n for n in names if kind(n) == "fly" and n not in pick][:1]
        probe_entries = (_read_json(self._manifest_part("manifest_probe.json", self.probe_set)) or {}).get("images", [])
        pairs = []
        for n in pick:
            gt = self.probe_set / "images" / n
            # eval entries of the probe set only: train and probe images share view_NNNN names
            pred = next((eval_dir / (Path(m["name"]).stem + ".png") for m in probe_entries
                         if os.path.basename(m["source"]) == n), None)
            if pred is not None and pred.is_file() and gt.is_file():
                label = f"{kind(n)} {n[:-4]}" + (f" pitch {pitch[n]:+.0f}" if pitch.get(n) is not None else "")
                pairs.append([label, str(gt), str(pred)])
        if not pairs:
            return []
        pairs_path = self.vwork / "contact_pairs.json"
        _write_json(pairs_path, {"pairs": pairs})
        out = self.out / "contact.png"
        _rm(out)
        expr = ("import sys, json; sys.path.insert(0, %s); import montage; "
                "montage.contact_sheet([tuple(p) for p in json.load(open(%s))['pairs']], %s)"
                % (json.dumps(str(SPIKE_DIR)), json.dumps(str(pairs_path)), json.dumps(str(out))))
        try:
            _run("score", [*self.tools().blender, "-b", "--factory-startup", "--python-expr", expr],
                 self.logs / "contact.log", TIMEOUT_S["contact"])
        except StageError as exc:
            self.progress(f"warning: contact sheet failed: {exc}")
            return []
        return [{"label": p[0], "pred": Path(p[2]).name} for p in pairs] if out.is_file() else []

    def _free_space(self) -> tuple[Path, str]:
        free = self.dataset / "free_space.npz"  # the importance planner's own scene model, when it wrote one
        return (free, "plan") if free.is_file() else (self.free_space, "probes")

    def stage_prune(self) -> dict:
        """Drop splats centred in reachable free space (scene-loading-013, training side). The quality scores
        stay those of the unpruned model: Brush's eval images come from training, and nothing here renders a PLY."""
        free, source = self._free_space()
        out = self.vwork / "prune.json"
        _rm(out)
        _rm(self.model_pruned)
        expr = ("import sys, json; sys.path.insert(0, %s); import splat_floaters as sf; "
                "r = sf.prune_ply(%s, %s, %s, min_opacity=%s); json.dump(dict(r), open(%s, 'w'))"
                % (json.dumps(str(SPIKE_DIR)), json.dumps(str(self.model)), json.dumps(str(self.model_pruned)),
                   json.dumps(str(free)), json.dumps(self.p.prune_min_opacity), json.dumps(str(out))))
        _run("prune", [*self.tools().blender, "-b", "--factory-startup", "--python-expr", expr],
             self.logs / "prune.log", TIMEOUT_S["prune"])
        data = _read_json(out)
        if not data or not self.model_pruned.is_file():
            raise StageError("prune", f"prune: splat_floaters.prune_ply wrote no result; log: {self.logs / 'prune.log'}")
        data.update(free_space=source, min_opacity=self.p.prune_min_opacity)
        _write_json(out, data)
        return {k: data.get(k) for k in ("kept", "pruned", "pruned_mass_frac")} | {"free_space": source}

    def stage_floaters(self) -> dict:
        free, source = self._free_space()
        ply = self.model  # always the raw model: the classifier that prunes must not grade its own output
        out = self.vwork / "floaters.json"
        _rm(out)
        _blender(self.tools(), "floaters", None, "splat_floaters.py",
                 ["--ply", ply, "--free-space", free, "--out", out], self.logs / "floaters.log",
                 TIMEOUT_S["floaters"])
        data = _read_json(out)
        if not data:
            raise StageError("floaters", f"floaters: no result written; log: {self.logs / 'floaters.log'}")
        data["free_space"] = source
        data["model"] = "raw"
        _write_json(out, data)
        return {"mass_frac": data.get("mass_frac"), "free_space": source}

    def stage_report(self) -> dict:
        recs = self._records()
        scores = _read_json(self.out / "probe_scores.json") or {}
        plan_views = _read_json(self.out / "views.json") or {}
        floaters = _read_json(self.vwork / "floaters.json") or {}
        pruned = _read_json(self.vwork / "prune.json") if self.p.prune else None
        per = scores.get("per_component") or {}
        views = plan_views.get("views") or []
        counts: dict[str, int] = {}
        for v in views:
            counts[v.get("kind")] = counts.get(v.get("kind"), 0) + 1
        n = len(views) - len(plan_views.get("heldout") or [])
        plan = dict(plan_views.get("plan") or {})
        pitches = [v.get("pitch_deg") for v in views]
        if "lookup_frac" not in plan and views and all(p is not None for p in pitches):
            plan["lookup_frac"] = round(sum(p > LOOKUP_PITCH_DEG for p in pitches) / len(views), 4)
        if "context_frac" not in plan and views:
            plan["context_frac"] = round(counts.get("context", 0) / len(views), 4)
        # sky_above_frac: the importance planner's "nothing straight above the camera" count (about 1.0 in any
        # open-air scene, so it says nothing about ruling 4 there); None for the coverage baseline, which has none
        sky_above = plan.get("outside_frac", (plan_views.get("scene_model") or {}).get("outside_frac"))
        held_out = set(plan_views.get("heldout") or [])
        cams = [[v["matrix_world"][r][3] for r in range(3)] for v in views
                if v.get("kind") != "context" and v.get("name") not in held_out and v.get("matrix_world")]
        reach = outside_reach_frac(self.free_space, cams) if self.free_space.is_file() and cams else \
            {"outside_reach_frac": None, "n_noncontext": len(cams)}
        report = {
            "schema": SCHEMA, "variant": self.p.variant, "planner": self.p.planner,
            "planner_opts": self.p.full_planner_opts, "sigs": dict(self.sigs),
            "n_train": (recs.get("assemble") or {}).get("info", {}).get("n_train", n),
            "n_probe": (recs.get("assemble") or {}).get("info", {}).get("n_probe", scores.get("n")),
            "gpu_minutes": {
                "render": round(((recs.get("views") or {}).get("info") or {}).get("render_s", 0) / 60, 2),
                "train": round(((recs.get("train") or {}).get("info") or {}).get("train_s", 0) / 60, 2),
                "probe_render": round(((self.probes_json() or {}).get("render_s") or 0) / 60, 2),
                **({"prune": round(((recs.get("prune") or {}).get("seconds") or 0) / 60, 2)} if self.p.prune else {})},
            "splats": ((recs.get("train") or {}).get("info") or {}).get("splats"),
            "scores": {"v_weighted_psnr": scores.get("v_weighted_psnr"), "v_weighted_ssim": scores.get("v_weighted_ssim"),
                       "per_component": per, "worst_decile_psnr": scores.get("worst_decile_psnr"),
                       "heldout_legacy": self._heldout_legacy()},
            "floaters": {k: floaters.get(k) for k in ("mass_frac", "count", "volume_mass", "particle_mass", "model")},
            "prune": ({k: pruned.get(k) for k in ("kept", "pruned", "pruned_mass_frac", "free_space", "min_opacity")}
                      | {"scores_model": "unpruned"}) if pruned else None,
            "knobs": self.p.knob_record(),
            # every job parameter as run (views, steps, resolution, probes ...): the hub forgets old jobs
            "params": dataclasses.asdict(self.p),
            "plan": {"lookup_frac": plan.get("lookup_frac"), "context_frac": plan.get("context_frac"),
                     **reach, "reach_source": "probes free_space.npz (the same scene model for every variant)",
                     "sky_above_frac": sky_above, "counts": counts,
                     "hero_anchored_frac": round(sum(counts.get(k, 0) for k in ("hero", "hero_nb", "idle"))
                                                 / max(len(views), 1), 4),
                     "hires": (plan_views.get("render_knobs") or {}).get("hires")},
            "finished_at": _now()}
        _write_json(self.out / "bench.json", report)
        return {"v_weighted_psnr": report["scores"]["v_weighted_psnr"]}

    def _heldout_legacy(self) -> dict:
        """The plan's QA heldouts, retrained here, next to the production splat's own train.json score: a gap
        beyond ~1 dB that is not explained by steps means the bench retrain is not today's pipeline (I10)."""
        held = _read_json(self.out / "heldout_scores.json")
        prod = ((_read_json(self.run / splat.SPLAT_DIR / "train.json") or {}).get("heldout")) or {}
        prod_steps = (_read_json(self.run / splat.SPLAT_DIR / "train.json") or {}).get("steps")
        if not held or held.get("psnr_masked_mean") is None:
            return {"psnr_masked_mean": None, "n": 0,
                    "reason": "no plan heldouts in the eval split (Brush could not split them exactly with the probes)"}
        mine, theirs = held["psnr_masked_mean"], prod.get("psnr_masked_mean")
        return {"psnr_masked_mean": mine, "n": held.get("n"), "production_psnr_masked_mean": theirs,
                "gap_db": round(mine - theirs, 3) if theirs is not None else None,
                "bench_steps": self.p.steps, "production_steps": prod_steps,
                "note": "bench retrain vs the run's splat/train.json heldout score; different views if the planner differs"}

    # driver --------------------------------------------------------------------
    def cleanup(self, keep_dataset: bool = False) -> None:
        """Success: drop the scratch (Brush set, eval images, and the dataset unless kept); keep model.ply, logs,
        the probe set."""
        for name in ("dataset", "brush_data", "train_out", "contact_pairs.json", "views_attempt.sig"):
            if name == "dataset" and keep_dataset:
                continue
            _rm(self.vwork / name)

    def keep_or_drop_dataset(self) -> bool:
        """The splat job's rule (scene-loading-018): keep the rendered dataset when kept images are on, a data-disk
        work dir exists and the retention tiers allow (splat.keep_dataset); least recently used sets (any job) go first. Sizes in
        status.json."""
        root = os.environ.get(splat.WORK_DIR_ENV, "").strip()
        if not splat.keep_images_default() or not root or not self._set_intact(self.dataset):
            return False
        rec = splat.keep_dataset(self.dataset, self.run, root=Path(root), variant=self.p.variant, config=self.config)
        self.status["kept_dataset"] = rec
        return bool(rec["kept"])

    def force_applies(self) -> bool:
        """force is one-shot per job id: a preempted forced job resumes instead of starting over."""
        return splat.force_one_shot(self.status, self.p.force)

    def run_all(self) -> dict:
        if not (self.run / "scene.blend").is_file():
            raise RuntimeError(f"run {self.run.name} has no scene.blend; nothing to benchmark")
        from .capture import run_hero_is_blank
        if run_hero_is_blank(self.run):
            raise RuntimeError(f"run {self.run.name} has a blank hero render; nothing to benchmark")
        self.compute_signatures()
        force = self.force_applies()
        self.p = BenchParams(**{**self.p.__dict__, "force": force})
        todo = self.plan()
        if not todo:
            self.progress(f"splat-bench {self.run.name}/{self.p.variant}: up to date")
            return {"status": "up-to-date", "variant": self.p.variant, "ran": []}
        splat.check_disk_policy(self.run)
        self.progress(f"splat-bench {self.run.name}/{self.p.variant}: stages {', '.join(todo)}")
        if force:
            token = os.environ.get(splat.JOB_ID_ENV, "").strip()
            if token:
                self.status["force_token"] = token
        for stage in todo:
            marker = self._marker(stage)
            if stage != "probes" and marker is not None:
                _rm(marker)
            self._records().pop(stage, None)
        ran = {}
        for stage in todo:
            self.write_status(current=stage)
            self.progress(f"splat-bench {self.run.name}/{self.p.variant}: {stage}")
            t0 = time.time()
            try:
                info = getattr(self, f"stage_{stage}")()
            except StageError as exc:
                self.write_status(error=exc)
                raise
            except Exception as exc:  # noqa: BLE001 - still a failed stage
                err = StageError(stage, f"{stage}: {type(exc).__name__}: {exc}")
                self.write_status(error=err)
                raise err from exc
            if stage != "probes":
                self._records()[stage] = {"sig": self.sigs[stage], "at": _now(), "seconds": round(time.time() - t0, 1),
                                          "info": info}
            ran[stage] = info
            self.write_status(current=stage)
        self.cleanup(keep_dataset=self.keep_or_drop_dataset())
        self.write_status()
        report = _read_json(self.out / "bench.json") or {}
        return {"status": "done", "variant": self.p.variant, "ran": list(ran),
                "v_weighted_psnr": (report.get("scores") or {}).get("v_weighted_psnr"),
                "floater_mass": (report.get("floaters") or {}).get("mass_frac"), "details": ran}


def run_splat_bench(run_dir: Path, params: dict, config, progress: Progress,
                    tools_resolver: Callable | None = None) -> dict:
    variant = params.get("variant")
    if not isinstance(variant, str) or not VARIANT_RE.match(variant):
        raise ValueError("param 'variant' for splat-bench is required and must match [a-z0-9-]+ (e.g. baseline)")
    knobs = {k: params[k] for k in KNOB_NAMES if params.get(k) is not None}
    refine = knobs.get("refine_every")
    if refine is not None and refine != "auto" and not str(refine).isdigit():
        raise ValueError("param 'refine_every' for splat-bench must be 'auto' or a whole number")
    if refine is not None:
        knobs["refine_every"] = str(refine)
    p = BenchParams(variant=variant, planner=params["planner"], planner_opts=params["planner_opts"],
                    views=params["views"], steps=params["steps"], resolution=params["resolution"],
                    probes=params["probes"], probe_res=params["probe_res"], probe_samples=params["probe_samples"],
                    probe_seed=params["probe_seed"], force=params["force"], **knobs)
    return BenchJob(run_dir, p, config, progress, tools_resolver).run_all()
