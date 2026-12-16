"""User intent: take a run's finished default splat (400 views x 40k steps) up to the 600 x 60k the user judged best by
adding views and continuing training, never by re-rendering and retraining from scratch (ruling 2026-11-29); the
existing splat keeps serving the viewer and the vote gate until the upgrade is done, and a failed upgrade leaves it
untouched.

How (all staged under <work>/upgrade/, promoted into runs/<id>/splat/ only at the end):
  views    render_views.py --extend <splat/views.json>: the finished set's views stay verbatim and in order (so its
           held-out QA views stay held out), the planner adds the rest given them; --reuse-from <work>/dataset
           hard-links every image whose per-view key matches, so only the new views render.
           Error-driven share (--error-from <model.ply>, upgrade_error_frac of the added views; 2026-11-30): the first
           splat has blind spots the coverage planner cannot see (blurry, floaty or holed from some directions though
           the geometry looked covered), so that share is picked where the finished splat is weakest:
             candidates  the coverage planner's own (shell / hero_nb / interior / detail, free-space checked) plus
                         viewer orbit rings around the hero target at the hero distance and 0.7 of it (kind "orbit");
             cheap score CPU, no render: holes (little opacity-weighted splat area at a surface point) and blur
                         (splats far larger than a hero-distance pixel there) at the points a candidate sees, counted
                         more where it sees them from a direction no finished view had, plus the floaters (opaque
                         splats away from every surface) it sees in front of its subject;
             probes      up to upgrade_error_probes candidates (best cheap score, diverse, every third an orbit pose)
                         and 6 finished views (the floor) rendered in Cycles at 192 px / 16 spp and compared with a CPU
                         rasterisation of the splat (splat_error.py), within upgrade_error_probe_minutes; the
                         measured errors spread to unprobed candidates by pose distance;
             pick        top-K by error with a diversity damping (finished views count as taken); the coverage
                         planner then fills the rest given them, so continue-training, the LR rebase and
                         promote-only-if-not-worse are unchanged.
           Cost per upgrade: ~1-2 GPU-minutes of probe renders plus 3-12 CPU-seconds per probe (splat count); the
           whole pass (cheap score included) is capped by the minutes budget (default 6 min wall); estimate() reports
           it as minutes.probe. The pass never fails the views stage: a model.ply the reader rejects or any error in
           it gives its share to the coverage planner, and status "upgrade".error_views.failed says why. Its picks
           are saved in the staged dataset (error_picks.json, keyed by the finished set, model and settings), so a
           views stage resumed after a kill reuses them instead of probing again.
  trained  Brush 0.3 continues the finished model: its model.ply is the Brush set's init.ply (formats/mod.rs: a set's
           only .ply, or one named init.ply, replaces the points3D init) and --start-iter <its steps> runs only the
           remaining steps. Brush's LR schedulers are stateful (they restart at --lr-mean whatever --start-iter says),
           so the mean/scale rates are re-based to continue the schedule a single run of the target length would have
           (brush_continue_lr). Growth reopens for upgrade_growth_steps so the new views can add splats.
  lod      as the plain job.
  promote  only when the result is not worse than the base (an ok base never gives way to a low_quality upgrade):
           lod/ swapped via lod.prev (restored on failure), views.json + train.json rewritten, model.ply and the kept
           dataset replaced, then status.json last.
status.json (runs/<id>/splat/): "upgrade_attempt" follows the attempt in flight or the last one that did not make it
{state: running|promoting|failed|rejected, views, steps, stage, error?, reason?, from}; "upgrade" is written only by a
promotion {state: done, views, steps, from: {views, steps, quality, splats}, root, sigs, at, ...}, together with
the top-level steps / n_views / quality of what is now served. "stages" keep the base job's records, so a plain splat
job with the same defaults stays up to date (SplatJob.write_status keeps the upgrade's steps / n_views).
"""
from __future__ import annotations

import dataclasses
import math
import os
import time
from pathlib import Path
from typing import Callable

from . import splat as sp
from . import splat_anchors
from .splat import (REPO_ROOT, SPLAT_DIR, Params, SplatJob, StageError, TrainKnobs, _now, _read_json, _rm,
                    _sig, _write_json, keep_dataset, move_atomic, scrub_paths, views_signature)

UPGRADE_DIR = "upgrade"
ATTEMPT_KEY = "upgrade_attempt"
ERROR_PLANNER = "error-v1"  # in the views signature when the error-driven share is on
ERROR_PROBE_RES, ERROR_PROBE_SAMPLES, ERROR_FLOOR_PROBES = 192, 16, 6
ANCHOR_PLANNER = "anchors-v1"  # in the views signature when operator-marked views are given
ANCHOR_SCORE_PX = 256          # the marked views are scored (score_anchors.py) at about this size, before and after
LR_CONTINUE = "continue-v1"  # in the trained signature: how the LR schedule is carried over
# Brush 0.3 TrainConfig defaults (crates/brush-train/src/config.rs at v0.3.0); the job never overrides them.
BRUSH_LR_MEAN, BRUSH_LR_MEAN_END = 2e-5, 1e-6
BRUSH_LR_SCALE, BRUSH_LR_SCALE_END = 1e-2, 6e-3


class UpgradeRefused(RuntimeError):
    """The run has nothing an upgrade can start from (no finished splat, a stale one, another planner...)."""


def brush_continue_lr(start: int, total: int) -> dict:
    """Brush --lr-* values that make a run started at --start-iter start (stateful schedulers restarting at --lr-mean,
    decay = (end / start_lr) ** (1 / total-steps)) follow, step for step, the schedule one run of `total` steps has
    from `start` on: lr(i) = L0 * (E / L0) ** (i / total) for i in start..total, ending at Brush's own end rate."""
    if not 0 < start < total:
        raise ValueError(f"continue from step {start} to {total}: need 0 < start < total")
    out = {}
    for name, l0, end in (("mean", BRUSH_LR_MEAN, BRUSH_LR_MEAN_END), ("scale", BRUSH_LR_SCALE, BRUSH_LR_SCALE_END)):
        ratio = end / l0
        first = l0 * ratio ** (start / total)
        out[f"lr_{name}"] = first
        out[f"lr_{name}_end"] = first * ratio  # keeps the per-step decay of the full-length run
    return out


def _link_or_copy(src: Path, dst: Path) -> None:
    import shutil
    _rm(dst)
    try:
        os.link(src, dst)
    except OSError:
        shutil.copyfile(src, dst)


class SplatUpgrade(SplatJob):
    """A SplatJob whose outputs, dataset, model and status are staged under <work>/upgrade/."""

    def __init__(self, run_dir: Path, target: Params, config, progress: Callable[[str], None],
                 tools_resolver: Callable | None = None, knobs: TrainKnobs | None = None, growth_steps: int = 0,
                 error: dict | None = None, anchors: dict | None = None):
        super().__init__(run_dir, target, config, progress, tools_resolver, prune=False, knobs=knobs)
        self.growth_steps = growth_steps
        self.error = error or {"frac": 0.0, "probes": 0, "probe_minutes": 0.0}
        self.anchors = anchors or {"items": [], "frac": 0.0, "per_max": 0}
        self.real_out = self.out
        self.real_status_path = self.status_path
        self.base_status = dict(self.status)
        self.base_model = self.model
        self.base_dataset = self.dataset
        self.stage_root = self.work / UPGRADE_DIR
        self.out = self.stage_root / "out"
        self.dataset = self.stage_root / "dataset"
        self.model = self.stage_root / "model.ply"
        self.pruned_model = self.model.with_name("model.pruned.ply")
        self.prune_record = self.stage_root / "prune.json"
        self.status_path = self.stage_root / "status.json"
        self.status = _read_json(self.status_path) or {}
        self.base_steps = 0
        self.base_views = 0
        self.base: dict = {}

    # base ----------------------------------------------------------------------------------------
    def check_base(self) -> None:
        """Refuse unless runs/<id>/splat/ holds a finished, current coverage splat with its model.ply (describe_base),
        and the target only raises its levers (check_target). Sets base_steps / base_views / base (the "from" record)."""
        info = describe_base(self.run, self.frame)
        problems = check_target(info, self.p)
        if problems:
            raise UpgradeRefused("; ".join(problems))
        self.base_steps, self.base_views = info["steps"], info["views"]
        self.root, self.base_ident = info["root"], info["ident"]
        self.base = {k: info[k] for k in ("views", "steps", "resolution", "samples", "quality", "splats", "n_rendered",
                                          "upgraded")}
        self.status["base"] = self._base_record()  # persisted with the staged status: a re-run of promote needs it

    def _base_record(self) -> dict:
        return {"from": self.base, "root": self.root, "ident": self.base_ident, "steps": self.base_steps,
                "views": self.base_views}

    def _load_base(self, rec: dict) -> None:
        self.base, self.root, self.base_ident = rec["from"], rec["root"], rec["ident"]
        self.base_steps, self.base_views = int(rec["steps"]), int(rec["views"])

    def at_target(self) -> bool:
        prev = self.base_status.get("upgrade") or {}
        return prev.get("state") == "done" and all(
            (prev.get(k) or 0) >= getattr(self.p, k) for k in ("views", "steps", "resolution", "samples"))

    # SplatJob hooks ---------------------------------------------------------------------------------
    def stages(self) -> list[str]:
        return ["views", "trained", "lod"]  # the sky does not change; prune stays off

    def _contract_stage(self) -> str:
        reached = None
        for stage in self.stages():
            if not self.done(stage):
                break
            reached = stage
        return "done" if reached == "lod" else reached or "pending"

    def compute_signatures(self) -> None:
        super().compute_signatures()
        if not getattr(self, "base_ident", None):
            return  # first call (check_base needs self.frame); run_all calls again once the base is known
        views = {"target": self.sigs["views"], "extends": self.base_ident}
        if self.error["frac"] > 0:
            views["error"] = {"v": ERROR_PLANNER, **self.error, "res": ERROR_PROBE_RES, "samples": ERROR_PROBE_SAMPLES}
        if self.anchors["items"]:
            views["anchors"] = {"v": ANCHOR_PLANNER, **self.anchors, "size": ANCHOR_SCORE_PX}
        self.sigs["views"] = _sig(views)
        self.sigs["trained"] = _sig({"views": self.sigs["views"], "steps": self.p.steps, "start": self.base_steps,
                                     "trainer": sp.TRAINER_VERSION, "max_splats": sp.MAX_SPLATS,
                                     "alpha_weight": sp.ALPHA_WEIGHT, "lr": LR_CONTINUE,
                                     "knobs": self.knobs.sig_items()})
        self.sigs["lod"] = self._lod_sig()

    def extra_view_args(self) -> list:
        args = ["--extend", self.real_out / "views.json"]
        if self.error["frac"] > 0:
            args += ["--error-from", self.base_model, "--error-frac", str(self.error["frac"]),
                     "--error-probes", str(self.error["probes"]), "--error-probe-res", str(ERROR_PROBE_RES),
                     "--error-probe-samples", str(ERROR_PROBE_SAMPLES),
                     "--error-probe-minutes", str(self.error["probe_minutes"])]
        if self.anchors["items"]:
            self.stage_root.mkdir(parents=True, exist_ok=True)
            _write_json(self.stage_root / "anchors.json", self.anchors)
            args += ["--anchors", self.stage_root / "anchors.json"]
        kept = (self.base_dataset / "images").is_dir()
        if self.rerenders_all():
            self.progress(f"splat-upgrade {self.run.name}: {self.p.resolution} px / {self.p.samples} spp differs from the "
                          f"finished renders ({self.base.get('resolution')} px / {self.base.get('samples')} spp): "
                          f"every view renders again")
        elif kept:
            args += ["--reuse-from", self.base_dataset]
            sp.renew_kept(self.base_dataset)  # reused: last in line for the retention tiers
        else:
            self.progress(f"splat-upgrade {self.run.name}: the finished set's renders were not kept; "
                          f"its {self.base.get('n_rendered')} views render again")
        return args

    def resume_args(self, brush_data: Path) -> list[str]:
        _link_or_copy(self.base_model, brush_data / "init.ply")  # Brush: the set's only .ply is the init
        lr = brush_continue_lr(self.base_steps, self.p.steps)
        return ["--start-iter", str(self.base_steps),
                *[a for k, v in lr.items() for a in ("--" + k.replace("_", "-"), repr(v))]]

    def resume_step(self) -> int:
        return self.base_steps

    def rerenders_all(self) -> bool:
        """A resolution or samples change: no finished image matches its key, every view renders again."""
        return bool(self.base) and (self.p.resolution != self.base.get("resolution")
                                    or self.p.samples != self.base.get("samples"))

    def stage_views(self) -> dict:
        info = super().stage_views()
        if self.anchors["items"]:  # the finished model at the marked poses, scored with the same rasteriser as afterwards
            info["anchors_before"] = self._score_anchors(self.base_model, "before")
        return info

    def _score_anchors(self, model: Path, tag: str) -> dict:
        """score_anchors.py (Blender's numpy + OIIO, CPU) for the held-out marked views of the staged dataset. Scoring is a
        report: a failure is recorded and never fails the upgrade."""
        out = self.stage_root / f"anchors_{tag}.json"
        try:
            _rm(out)
            sp._blender(self.tools(), "views", None, "score_anchors.py",
                        ["--model", model, "--views", self.dataset / "views.json", "--images", self.dataset / "images",
                         "--out", out, "--size", ANCHOR_SCORE_PX], self.logs / f"anchors_{tag}.log", sp.TIMEOUT_S["score"])
            return _read_json(out) or {"error": "score_anchors wrote nothing"}
        except Exception as exc:  # noqa: BLE001 - a report, never a failed stage
            return {"error": self._scrub(f"{type(exc).__name__}: {exc}")[:300]}

    def anchor_report(self, records: dict, views: dict | None) -> list[dict] | None:
        """Per marked view: how many cameras it got and the held-out marked pose's PSNR before and after (same
        rasteriser, same Cycles image), from the staged views / trained stage records."""
        if not self.anchors["items"]:
            return None
        info = lambda k: (records.get(k) or {}).get("info") or {}  # noqa: E731
        rows = {k: {r.get("anchor"): r for r in (info(s).get(key) or {}).get("views", [])}
                for k, s, key in (("before", "views", "anchors_before"), ("after", "trained", "anchors_after"))}
        errors = [e for e in ((info("views").get("anchors_before") or {}).get("error"),
                              (info("trained").get("anchors_after") or {}).get("error")) if e]
        planned = {p["id"]: p for p in (((views or {}).get("plan") or {}).get("anchors") or {}).get("items", [])}
        out = []
        for item in self.anchors["items"]:
            b, a = rows["before"].get(item["id"]) or {}, rows["after"].get(item["id"]) or {}
            pick = lambda r: r.get("psnr_masked") if r.get("psnr_masked") is not None else r.get("psnr")  # noqa: E731
            before, after = pick(b), pick(a)
            out.append({"id": item["id"], "note": item.get("note") or "", "views": (planned.get(item["id"]) or {}).get("n"),
                        "before_psnr": before, "after_psnr": after,
                        "delta_db": round(after - before, 2) if before is not None and after is not None else None,
                        **({"error": errors[0]} if errors else {})})
        return out

    def stage_trained(self) -> dict:
        info = super().stage_trained()
        if self.anchors["items"]:
            info["anchors_after"] = self._score_anchors(self.model, "after")
        train = _read_json(self.out / "train.json") or {}
        train["upgrade"] = {"from": self.base, "start_step": self.base_steps, "lr": LR_CONTINUE,
                            **brush_continue_lr(self.base_steps, self.p.steps),
                            "growth_stop_iter": self.knobs.growth_stop_iter}
        _write_json(self.out / "train.json", train)
        return info

    def cleanup(self, keep_dataset: bool = False) -> None:
        """Scratch only; never the base set in <work>/dataset (SplatJob.cleanup would drop it)."""
        for name in ("brush_data", "train_out", "lod_tmp", "heldout.json"):
            _rm(self.work / name)
        if not keep_dataset:
            _rm(self.dataset)
        _rm(self.out / "lod.partial")

    def cleanup_after_failure(self) -> None:
        """The new renders stay for the next attempt (they render only once), visible to the keep budget."""
        self.cleanup(keep_dataset=True)
        if self.dataset.is_dir():
            _write_json(self.dataset / sp.KEPT_MARKER, {"kept": True, "failed": True, "upgrade": True, "kept_at": _now(),
                                                        "run": str(self.run), "run_id": self.run.name})

    def keep_or_drop_dataset(self) -> bool:
        return True  # promote decides

    def write_status(self, current: str | None = None, error: StageError | None = None) -> None:
        super().write_status(current, error)
        if error is not None:
            self.mark(state="failed", failed_stage=error.stage, error=self.status.get("error"))
        elif current is not None:
            self.mark(state="running", stage=current)

    # real status -------------------------------------------------------------------------------------
    def _scrub(self, message: str) -> str:
        roots = {"work": self.work, "run": self.run, "runner": REPO_ROOT, "home": Path.home()}
        return scrub_paths(message, roots)[:1000]

    def mark(self, **fields) -> None:
        """Update status.json "upgrade_attempt" in runs/<id>/splat/ (read fresh; nothing else in it changes)."""
        st = _read_json(self.real_status_path) or {}
        rec = st.get(ATTEMPT_KEY) if isinstance(st.get(ATTEMPT_KEY), dict) else {}
        if fields.get("state") == "running" and rec.get("state") != "running":
            rec = {"started_at": _now()}
        for k in ("error", "failed_stage", "reason", "stage"):
            rec.pop(k, None)
        rec.update(views=self.p.views, steps=self.p.steps, resolution=self.p.resolution, samples=self.p.samples,
                   rerender_all=self.rerenders_all(), error_frac=self.error["frac"], updated_at=_now(), **fields)
        if self.base:
            rec["from"] = self.base
        if self.anchors["items"]:
            rec["anchors"] = len(self.anchors["items"])
        st[ATTEMPT_KEY] = rec
        _write_json(self.real_status_path, st)

    # driver ------------------------------------------------------------------------------------------
    def run_all(self) -> dict:
        if not (self.run / "scene.blend").is_file():
            raise UpgradeRefused(f"run {self.run.name} has no scene.blend")
        super().compute_signatures()  # self.frame for the base check
        attempt = self.base_status.get(ATTEMPT_KEY) or {}
        if attempt.get("state") == "promoting" and self.status.get("stage") == "done" and self.status.get("base"):
            # killed while promoting: part of the upgrade may already be in place, so the base cannot be re-read
            self._load_base(self.status["base"])
            self.compute_signatures()
            return self.promote({"status": "done", "ran": []})
        if self.at_target():
            self.progress(f"splat-upgrade {self.run.name}: already at {self.p.views} views x {self.p.steps} steps, "
                          f"{self.p.resolution} px, {self.p.samples} spp")
            return {"status": "up-to-date", "stage": "done", "ran": []}
        self.check_base()
        try:
            self.mark(state="running", stage="pending")
            result = super().run_all()
            if self.status.get("stage") != "done":
                raise StageError("promote", f"promote: the staged upgrade is not complete ({self.status.get('stage')})")
            return self.promote(result)
        except StageError as exc:
            st = _read_json(self.real_status_path) or {}
            if (st.get(ATTEMPT_KEY) or {}).get("state") not in ("failed", "rejected"):
                self.mark(state="failed", failed_stage=exc.stage, error=self._scrub(str(exc)))
            raise
        except Exception as exc:
            self.mark(state="failed", error=self._scrub(f"{type(exc).__name__}: {exc}"))
            raise

    def promote(self, result: dict) -> dict:
        """Swap the staged upgrade into runs/<id>/splat/, or reject it. Re-runnable after a kill mid-way: each step
        skips what an earlier attempt already moved."""
        new_q, base_q = self.status.get("quality"), self.base.get("quality")
        if base_q == "ok" and new_q != "ok" and new_q != "unscored":
            reason = f"upgrade quality {new_q} is worse than the finished splat's {base_q}; kept the finished splat"
            self.mark(state="rejected", reason=reason, quality=new_q)
            raise StageError("promote", f"promote: {reason}")
        self.mark(state="promoting")
        staged_train = _read_json(self.out / "train.json") or {}
        lod, prev = self.real_out / "lod", self.real_out / "lod.prev"
        if (self.out / "lod" / "lod-meta.json").is_file():
            if lod.exists():
                _rm(prev)
                os.replace(lod, prev)  # same folder: instant, and restored below if the copy fails
            try:
                move_atomic(self.out / "lod", lod)
            except BaseException:
                if prev.exists() and not lod.exists():
                    os.replace(prev, lod)
                raise
        upgrade_info = {"views": self.p.views, "steps": self.p.steps, "resolution": self.p.resolution,
                        "samples": self.p.samples, "from": self.base}
        views = _read_json(self.out / "views.json")
        records_early = self.status.get("stages") or {}
        if self.error["frac"] > 0:
            emeta = ((views or {}).get("plan") or {}).get("error") or {}
            upgrade_info["error_views"] = {"frac": self.error["frac"], "n": emeta.get("n"), "by": emeta.get("by"),
                                           "probes": (emeta.get("probes") or {}).get("candidates")}
            if emeta.get("failed"):  # the pass fell back to coverage only: say why
                upgrade_info["error_views"]["failed"] = self._scrub(str(emeta["failed"]))[:300]
        report = self.anchor_report(records_early, views)
        if report is not None:
            upgrade_info["anchors"] = report
        if views is not None:
            views.setdefault("viewer", {})["splat"] = upgrade_info  # viewer metadata: what this splat is
            _write_json(self.real_out / "views.json", views)
        if staged_train:
            _write_json(self.real_out / "train.json", staged_train)
        if self.model.is_file():
            move_atomic(self.model, self.base_model)
        kept = None
        if self.dataset.is_dir():
            _rm(self.dataset / sp.KEPT_MARKER)
            _rm(self.base_dataset)  # its images live on as hard links in the upgraded set
            os.replace(self.dataset, self.base_dataset)  # both under the work root
            kept = {"kept": False, "reason": "kept images are off or there is no data-disk work dir"}
            if self.keep_images and os.environ.get(sp.WORK_DIR_ENV, "").strip() \
                    and self.dataset_intact_at(self.base_dataset):
                kept = keep_dataset(self.base_dataset, self.run, config=self.config)
            if not kept["kept"]:
                _rm(self.base_dataset)
        records = self.status.get("stages") or {}
        st = _read_json(self.real_status_path) or {}
        st.update(updated_at=_now(), steps=self.p.steps, n_views=self.p.views, resolution=self.p.resolution,
                  quality=new_q, stage="done", current=None)
        st.pop("published_at", None)  # outputs changed: an earlier publish no longer matches them
        if kept is not None:
            st["kept_dataset"] = kept
        st.pop(ATTEMPT_KEY, None)
        st["upgrade"] = {"state": "done", **upgrade_info, "root": self.root, "at": _now(), "updated_at": _now(),
                         "sigs": {k: self.sigs[k] for k in ("views", "trained", "lod")},
                         "stages": {k: (records.get(k) or {}).get("info") for k in self.stages()},
                         "splats": staged_train.get("splats"),
                         "minutes": round(sum((records.get(k) or {}).get("seconds", 0) for k in self.stages()) / 60, 1)}
        _write_json(self.real_status_path, st)
        if self.anchors["items"]:  # kept in the viewer, shown as applied, not planned again until re-armed
            splat_anchors.mark_applied(self.run, [item["id"] for item in self.anchors["items"]])
        _rm(prev)
        _rm(self.stage_root)
        self.progress(f"splat-upgrade {self.run.name}: now {self.p.views} views x {self.p.steps} steps, "
                      f"{self.p.resolution} px, {self.p.samples} spp (from {self.base_views} x {self.base_steps}), "
                      f"quality {new_q}")
        return {**result, "status": "done", "upgraded": upgrade_info, "quality": new_q}

    def dataset_intact_at(self, folder: Path) -> bool:
        saved, self.dataset = self.dataset, folder
        try:
            return self.dataset_intact()
        finally:
            self.dataset = saved


# Choices the "Increase fidelity" panel offers (each only at or above the finished splat's own value).
LEVER_CHOICES = {"views": (400, 500, 600, 800, 1000), "steps": (40000, 50000, 60000, 80000, 100000),
                 "resolution": (1024, 1536, 2048), "samples": (32, 64, 128)}
MAX_RESOLUTION = 2048
MB_PER_VIEW_1024 = 1.2  # a kept 1024 px training view on disk (night market: 451 views = 0.55 GB, 674 = 0.8 GB)


def _final_frame(run_dir: Path, config):
    from .jobs import load_run_metrics, resolve_final_frame
    metrics, _err = load_run_metrics(run_dir)
    return resolve_final_frame(config, metrics)[0]


def _set_intact(dataset: Path) -> bool:
    views = _read_json(dataset / "views.json")
    if not views or not isinstance(views.get("views"), list):
        return False
    return all((dataset / "images" / v["name"]).is_file() for v in views["views"])


def describe_base(run_dir: Path, frame) -> dict:
    """The finished splat an upgrade starts from: its levers (views, steps, resolution, samples), quality, the root
    (first) job's settings and timings, whether its renders are kept. Raises UpgradeRefused when there is none: no
    finished coverage splat, its model.ply gone, or scene.blend changed since it was rendered."""
    out = run_dir / SPLAT_DIR
    st = _read_json(out / "status.json") or {}
    if st.get("stage") != "done":
        raise UpgradeRefused(f"no finished splat to upgrade (status stage {st.get('stage')!r}); run the splat job first")
    if st.get("planner", "coverage") != "coverage":
        raise UpgradeRefused(f"only coverage-planner splats can be upgraded (this one: {st.get('planner')})")
    views = _read_json(out / "views.json") or {}
    train = _read_json(out / "train.json") or {}
    if not isinstance(views.get("views"), list) or not train.get("steps"):
        raise UpgradeRefused("splat/views.json or splat/train.json is missing or unreadable")
    if not sp.model_path(run_dir).is_file():
        raise UpgradeRefused("the finished model.ply is gone; re-run the splat job")
    prev = st.get("upgrade") if (st.get("upgrade") or {}).get("state") == "done" else None
    resolution = int(views.get("res") or st.get("resolution"))
    samples = int(views.get("samples") or sp.SAMPLES)
    root = dict((prev or {}).get("root") or {})
    root = {"views": int(root.get("views") or st.get("n_views")), "steps": int(root.get("steps") or st.get("steps")),
            "resolution": int(root.get("resolution") or (resolution if not prev else st.get("resolution"))),
            "samples": int(root.get("samples") or samples)}
    # Still the scene it was rendered from: the root job's own views signature, recomputed.
    root_p = Params(steps=root["steps"], views=root["views"], resolution=root["resolution"],
                    hero_budget=float(st.get("hero_budget")), force=False, planner="coverage", samples=root["samples"])
    blend = (run_dir / "scene.blend").stat()
    scene = {"bytes": blend.st_size, "mtime_ns": blend.st_mtime_ns}
    recorded = ((st.get("stages") or {}).get("views") or {}).get("sig")
    if views_signature(scene, frame, root_p) != recorded:
        raise UpgradeRefused("the finished splat no longer matches scene.blend (changed since it was rendered); "
                             "re-run the splat job first")
    steps = int(train["steps"])
    ident = _sig({"views": recorded, "trained": train.get("sig"), "steps": steps, "n": len(views["views"]),
                  "prev": (prev or {}).get("sigs")})
    dataset = sp.work_dir(run_dir) / "dataset"
    return {"views": int(st.get("n_views") or 0), "steps": steps, "resolution": resolution, "samples": samples,
            "hero_budget": float(st.get("hero_budget")), "quality": st.get("quality"), "splats": train.get("splats"),
            "n_rendered": len(views["views"]), "upgraded": bool(prev), "root": root, "ident": ident,
            "renders_kept": _set_intact(dataset), "kept_dataset": st.get("kept_dataset"),
            "records": st.get("stages") or {}}


def check_target(base: dict, p: Params) -> list[str]:
    """Why the target is not an upgrade of the base ([] = it is). Levers only go up; training must continue."""
    out = []
    if p.views < base["views"]:
        out.append(f"{p.views} views is fewer than the finished splat's {base['views']}")
    if p.steps <= base["steps"]:
        out.append(f"training continues past the finished {base['steps']} steps: choose more steps")
    if p.resolution < base["resolution"]:
        out.append(f"{p.resolution} px is below the finished {base['resolution']} px")
    if p.resolution > MAX_RESOLUTION:
        out.append(f"{p.resolution} px is above the {MAX_RESOLUTION} px limit")
    if p.samples < base["samples"]:
        out.append(f"{p.samples} spp is below the finished {base['samples']} spp")
    return out


def probe_minutes(base: dict, s_view: float, p: Params, error: dict) -> dict:
    """What the error-driven share's probes cost: per probe a Cycles render at ERROR_PROBE_RES / ERROR_PROBE_SAMPLES
    (the measured per-view time scaled by pixels and samples, plus ~0.5 s of per-render overhead) and a CPU
    rasterisation of the splat (~3 s + 6 s per million splats at 192 px, measured 2026-11-30 on 150k / 840k-splat
    models), for the candidate probes plus the floor views, after the cheap score; the pass stops starting probes
    once the minutes budget would be passed (it may overrun by one)."""
    if not error or error.get("frac", 0) <= 0 or error.get("probes", 0) <= 0:
        return {"probes": 0, "gpu": 0.0, "total": 0.0}
    n = int(error["probes"]) + ERROR_FLOOR_PROBES
    msplats = (base.get("splats") or 1_000_000) / 1e6
    gpu_s = (s_view * (ERROR_PROBE_RES / p.resolution) ** 2 * (ERROR_PROBE_SAMPLES / max(1, p.samples))) + 0.5
    cpu_s = 3.0 + 6.0 * msplats
    cheap_s = 5.0 + 10.0 * msplats  # reading the model, holes / blur, the floater BVH queries (inside the budget)
    budget = float(error.get("probe_minutes") or 0) * 60
    n_fit = int(min(n, max(1, (budget - cheap_s) // (gpu_s + cpu_s) + 1)))
    total = cheap_s + n_fit * (gpu_s + cpu_s)
    return {"probes": n_fit, "gpu": round(n_fit * gpu_s / 60, 1), "total": round(total / 60, 1)}


def anchor_estimate(new_views: int, anchors: dict | None) -> dict:
    """How the added views split: the marked views' focus regions take their share first (view_planner.plan_anchor_views)."""
    items = (anchors or {}).get("items") or []
    if not items:
        return {"anchors": 0, "views": 0}
    import importlib.util
    spec = importlib.util.spec_from_file_location("anchor_views", sp.SPIKE_DIR / "anchor_views.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    counts = mod.budget(new_views, len(items), anchors["frac"], anchors["per_max"])
    return {"anchors": len(items), "views": sum(counts), "per_anchor": counts, "frac": anchors["frac"]}


def estimate(base: dict, p: Params, error: dict | None = None, anchors: dict | None = None) -> dict:
    """What an upgrade to p costs, from the root job's own timings scaled by pixels and samples (Cycles and Brush both
    scale roughly with pixel count): which views render, the minutes per stage, the kept renders' disk afterwards."""
    rec, root = base["records"], base["root"]
    px = (p.resolution / root["resolution"]) ** 2
    vinfo = (rec.get("views") or {}).get("info") or {}
    s_view = vinfo.get("render_s_per_view")
    if not s_view and (rec.get("views") or {}).get("seconds"):
        s_view = rec["views"]["seconds"] / max(1, vinfo.get("n_views") or base["n_rendered"])
    s_view = (s_view or 0.0) * px * (p.samples / root["samples"])
    tseconds = (rec.get("trained") or {}).get("seconds")
    s_step = (tseconds / root["steps"]) * px if tseconds else 0.0
    rerender_all = p.resolution != base["resolution"] or p.samples != base["samples"]
    total = sp.total_views(p.views)
    new = max(0, total - base["n_rendered"])
    n_render = total if rerender_all or not base["renders_kept"] else new
    reason = None
    if rerender_all:
        reason = (f"{p.resolution} px / {p.samples} spp differs from the finished renders ({base['resolution']} px / "
                  f"{base['samples']} spp): all {total} views render again at the new setting")
    elif not base["renders_kept"]:
        reason = f"the finished renders were not kept: its {base['n_rendered']} views render again too"
    kd = base.get("kept_dataset") or {}
    mb_view = (kd["bytes"] / max(1, kd["files"]) / 2 ** 20) if kd.get("kept") and kd.get("bytes") else MB_PER_VIEW_1024
    mb_view *= (p.resolution / (base["resolution"] if kd.get("kept") else 1024)) ** 2
    minutes = {"render": round(n_render * s_view / 60, 1), "train": round(max(0, p.steps - base["steps"]) * s_step / 60, 1),
               "lod": round(((rec.get("lod") or {}).get("seconds") or 0) / 60, 1)}
    anchor_est = anchor_estimate(new, anchors)
    probe = probe_minutes(base, s_view, p, error or {})
    if probe["probes"]:
        minutes["probe"] = probe["total"]
    minutes["total"] = round(sum(minutes.values()), 1)
    s_view_base = s_view / (((p.resolution / base["resolution"]) ** 2) * (p.samples / base["samples"]))
    return {"views_total": total, "render_views": n_render, "reuse_views": total - n_render, "new_views": new,
            "base_rerender_minutes": round(base["n_rendered"] * s_view_base / 60, 1),
            "rerender_all": rerender_all, "rerender_reason": reason, "minutes": minutes,
            "known": {"render": bool(s_view), "train": bool(s_step)},
            "disk_gb": round(total * mb_view / 1024, 2),
            "anchors": anchor_est,
            "error": {"frac": (error or {}).get("frac", 0.0),
                      "views": int(round((error or {}).get("frac", 0.0) * max(0, new - anchor_est["views"]))),  # of what is left
                      "probes": probe["probes"], "gpu_minutes": probe["gpu"], "minutes": probe["total"]}}


def plan_upgrade(run_dir: Path, params: dict, config) -> dict:
    """The "Increase fidelity" panel's view of one run: the finished splat's levers, the choices, the prefilled target,
    what it would cost and whether it can start. Never raises for a run without a finished splat (eligible False)."""
    from .config import SplatSettings
    d = getattr(config, "splat", None) or SplatSettings()
    st = _read_json(run_dir / SPLAT_DIR / "status.json") or {}
    out = {"run_id": run_dir.name, "eligible": False, "attempt": st.get(ATTEMPT_KEY), "upgrade": st.get("upgrade")}
    if not (run_dir / "scene.blend").is_file():
        return {**out, "reason": "no scene.blend on this runner"}
    try:
        base = describe_base(run_dir, _final_frame(run_dir, config))
    except UpgradeRefused as exc:
        return {**out, "reason": str(exc)}
    defaults = {"views": max(d.upgrade_views, base["views"]), "steps": max(d.upgrade_steps, base["steps"]),
                "resolution": base["resolution"], "samples": base["samples"]}
    target = {k: int(params.get(k) or defaults[k]) for k in defaults}
    error = resolve_error_params(params, config)
    saved = splat_anchors.load(run_dir)
    anchors = resolve_anchor_params(params, config, saved)
    p = Params(steps=target["steps"], views=target["views"], resolution=target["resolution"],
               hero_budget=base["hero_budget"], force=False, planner="coverage", samples=target["samples"],
               ring=d.ring_param)
    problems = check_target(base, p)
    levers = {k: sorted({base[k], defaults[k], *[c for c in LEVER_CHOICES[k] if c >= base[k]]}) for k in LEVER_CHOICES}
    levers["resolution"] = [r for r in levers["resolution"] if r <= MAX_RESOLUTION]
    public = {k: base[k] for k in ("views", "steps", "resolution", "samples", "quality", "splats", "n_rendered",
                                   "upgraded", "renders_kept")}
    kd = base.get("kept_dataset") or {}
    root = os.environ.get(sp.WORK_DIR_ENV, "").strip()
    usage = sp.kept_usage(Path(root)) if root else None
    renders = {"kept": base["renders_kept"], "work_dir": bool(root),
               "reason": None if base["renders_kept"] else (kd.get("reason") if kd.get("kept") is False else
                                                            "not kept (no data-disk work dir, or kept images off)"),
               **{f"{k}": v for k, v in sp.keep_policy(config).__dict__.items()},
               "used_gb": round(usage["bytes"] / 1024 ** 3, 2) if usage else None,
               "sets": usage["sets"] if usage else None}
    return {**out, "eligible": not problems, "reason": "; ".join(problems) or None, "base": public,
            "defaults": defaults, "target": target, "levers": levers, "estimate": estimate(base, p, error, anchors), "renders": renders,
            "error": error, "anchors": saved, "anchor_plan": {"frac": anchors["frac"], "per_max": anchors["per_max"]},
            "growth_steps": d.upgrade_growth_steps}


def resolve_upgrade_params(params: dict, config, base_status: dict, base_views: dict) -> tuple[Params, TrainKnobs, int]:
    """Target views/steps from the job params, else config.toml [splat] upgrade_views / upgrade_steps; resolution and
    samples from the params, else the finished splat's (raising either re-renders every view); growth knobs from
    [splat], growth reopened for upgrade_growth_steps after the finished model's step."""
    from .config import SplatSettings
    d = getattr(config, "splat", None) or SplatSettings()

    def pick(name, default):
        value = params.get(name)
        return default if value is None else value

    views = int(pick("views", d.upgrade_views))
    steps = int(pick("steps", d.upgrade_steps))
    growth_steps = int(pick("growth_steps", d.upgrade_growth_steps))
    resolution = int(pick("resolution", base_views.get("res") or base_status.get("resolution") or d.resolution))
    samples = int(pick("samples", base_views.get("samples") or d.samples))
    target = Params(steps=steps, views=views, resolution=resolution,
                    hero_budget=float(base_status.get("hero_budget", d.hero_budget)), force=bool(params.get("force")),
                    planner="coverage", samples=samples, ring=d.ring_param)
    return target, TrainKnobs(growth_grad_threshold=d.growth_grad_threshold,
                              growth_select_fraction=d.growth_select_fraction,
                              growth_stop_iter=d.growth_stop_iter), growth_steps


def resolve_error_params(params: dict, config) -> dict:
    """The error-driven share from the job params, else config.toml [splat] upgrade_error_*."""
    from .config import SplatSettings
    d = getattr(config, "splat", None) or SplatSettings()

    def pick(name, default, kind):
        value = params.get(name)
        return kind(default if value is None else value)

    frac = min(max(pick("error_frac", d.upgrade_error_frac, float), 0.0), 1.0)
    return {"frac": frac, "probes": max(0, pick("error_probes", d.upgrade_error_probes, int)),
            "probe_minutes": max(0.0, pick("error_probe_minutes", d.upgrade_error_probe_minutes, float))}


def resolve_anchor_params(params: dict, config, saved: list | None = None) -> dict:
    """The operator-marked weak views of this upgrade: the job's `anchors` param (validated again here: a job file can be
    hand-made), else `saved` (the plan's preview of runs/<id>/splat/anchors.json), and their share of the added views
    (anchor_frac) and most views per anchor (anchor_views), else config.toml [splat] upgrade_anchor_*."""
    from .config import SplatSettings
    d = getattr(config, "splat", None) or SplatSettings()
    items = splat_anchors.sanitize_list(params.get("anchors"))
    if items is None and saved:  # applied ones (a finished upgrade already planned for them) wait until re-armed
        items = splat_anchors.sanitize_list([{k: v for k, v in a.items() if k != "created_at"} for a in splat_anchors.active(saved)])
    frac = params.get("anchor_frac")
    per_max = params.get("anchor_views")
    return {"items": items or [], "frac": min(max(float(d.upgrade_anchor_frac if frac is None else frac), 0.0), 1.0),
            "per_max": max(1, int(d.upgrade_anchor_views if per_max is None else per_max))}


def run_splat_upgrade(run_dir: Path, params: dict, config, progress: Callable[[str], None],
                      tools_resolver: Callable | None = None) -> dict:
    out = run_dir / SPLAT_DIR
    base_status = _read_json(out / "status.json") or {}
    base_views = _read_json(out / "views.json") or {}
    target, knobs, growth_steps = resolve_upgrade_params(params, config, base_status, base_views)
    job = SplatUpgrade(run_dir, target, config, progress, tools_resolver, knobs, growth_steps,
                       resolve_error_params(params, config), resolve_anchor_params(params, config))
    train = _read_json(out / "train.json") or {}
    start = int(train.get("steps") or 0)
    if growth_steps > 0 and start:  # growth reopens for the first growth_steps of the continuation
        job.knobs = dataclasses.replace(knobs, growth_stop_iter=start + growth_steps)
    return job.run_all()
