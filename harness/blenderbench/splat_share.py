"""User intent: turn a finished run's splat into ONE self-contained HTML file that anyone can open by double-click
(no server, no network, CPU only) to look around the scene, starting from the run's hero camera, with the Blender sky
behind it and a small title. This is the way a splat gets shared outside the site; `bench splat-share` is the one door.

Pipeline (splat-transform's SuperSplat-viewer HTML output does the heavy lifting; this module chooses and frames):
  runs/<id>/splat/lod/ (streamed SOG LOD) --pick the finest level whose HTML fits the size budget--> splat-transform
  (-L <level>, no SH because SH palette clustering is hopeless on a CPU, -r 0,0,180 because the viewer flips splats like
  PLY files, hero camera as the viewer's first camera) --> patch the HTML: sky JPEG as skybox, title, no idle orbit.
Reuses splat.py's pinned splat-transform install and glb_optimize.find_node; the sky is shrunk by headless Blender
(blender/sky_jpeg_bpy.py) because the harness carries no image library.
"""
from __future__ import annotations

import base64
import hashlib
import html
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from . import splat as splat_mod

DEFAULT_MAX_MB = 30.0
SKY_SIZE = (2048, 1024)
SKY_JPEG_QUALITY = 85
# The Blender equirect has its centre on +X; the viewer's skybox decodes a quarter turn away (the site's engine uses
# SKY_YAW_DEG = -90 for the same reason). Verified on a brig run: with this roll the horizon cloud band sits where the
# hero render has it.
SKY_ROLL = -0.25
# splat-transform's HTML viewer, like every PLY viewer, flips splats 180 degrees about Z; the LOD is already baked
# Y-up, so counter the flip to keep the scene upright and the hero camera valid.
VIEWER_ROTATION = "0,0,180"
# The viewer reads the camera fov across the window's width in a landscape window, so the hero's vertical fov is
# widened to what a 16:9 window needs for the same vertical framing.
VIEW_ASPECT = 16 / 9
# HTML size model for skipping hopeless levels without building them: viewer shell + ~0.9 x the level's SOG bytes
# (measured on two brig runs, SH dropped: 0.73-0.86).
VIEWER_SHELL_BYTES = 4.4e6
LEVEL_BYTES_RATIO = 0.9
BUILD_TIMEOUT_S = 1800
BOOTSTRAP_RE = re.compile(r'(<script type="application/json" id="sse-bootstrap">)(.*?)(</script>)', re.S)


class ShareError(RuntimeError):
    pass


@dataclass
class ShareResult:
    run_id: str
    path: Path
    level: int
    splats: int
    bytes: int
    sky: bool
    title: str


# --- pure helpers (unit-tested) ---------------------------------------------------------------------

def level_sizes(lod_dir: Path) -> dict[int, int]:
    """Bytes of every chunk folder per LOD level (0 = finest), from lod-meta.json's file list."""
    meta = json.loads((lod_dir / "lod-meta.json").read_text(encoding="utf-8"))
    sizes: dict[int, int] = {}
    for rel in meta["filenames"]:
        level = int(Path(rel).parts[0].split("_")[0])
        folder = lod_dir / Path(rel).parent
        sizes[level] = sizes.get(level, 0) + sum(p.stat().st_size for p in folder.iterdir() if p.is_file())
    return sizes


def estimated_html_bytes(level_bytes: int) -> float:
    return VIEWER_SHELL_BYTES + LEVEL_BYTES_RATIO * level_bytes


def candidate_levels(sizes: dict[int, int], max_bytes: float, forced: int | None = None) -> list[int]:
    """Levels to try, finest first: those the size model says could fit (within 25 percent, the model is rough), then
    the coarsest, so there is always an answer. A forced level is the only candidate."""
    if forced is not None:
        if forced not in sizes:
            raise ShareError(f"level {forced} not in this LOD (levels: {sorted(sizes)})")
        return [forced]
    order = sorted(sizes)
    fits = [lv for lv in order if estimated_html_bytes(sizes[lv]) <= max_bytes * 1.25]
    return fits + ([order[-1]] if order[-1] not in fits else [])


def _quat_rotate(q: list[float], v: list[float]) -> list[float]:
    x, y, z, w = q
    n = math.sqrt(x * x + y * y + z * z + w * w) or 1.0
    x, y, z, w = x / n, y / n, z / n, w / n
    tx, ty, tz = 2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])
    return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)]


def hero_pose(camera: dict | None, views: dict | None) -> dict:
    """The viewer's first camera {position, target, fov} in the LOD's Y-up space, from renders/camera.json (glTF Y-up
    quaternion) and views.json (hero_target, Blender Z-up). The target sits where the hero looks at the subject so orbiting
    pivots on it (the site's heroPivotDistance rule). Without a camera, an overview of the trained region."""
    views = views or {}
    ht = views.get("hero_target")
    ht_y = [ht[0], ht[2], -ht[1]] if isinstance(ht, list) and len(ht) == 3 else None
    if camera and camera.get("type", "PERSP") == "PERSP":
        pos = [float(c) for c in camera["position"]]
        fwd = _quat_rotate(camera["quaternion"], [0.0, 0.0, -1.0])
        dist = 0.0
        if ht_y:
            dist = sum((ht_y[i] - pos[i]) * fwd[i] for i in range(3))
        if not dist > 0.5:
            c = views.get("center")
            if isinstance(c, list) and len(c) == 3:
                dist = sum(([c[0], c[2], -c[1]][i] - pos[i]) * fwd[i] for i in range(3))
        if not dist > 0.5:
            dist = float(views.get("radius") or 5.0)
        vfov = math.radians(float(camera.get("fov_y_deg") or 50.0))
        fov = math.degrees(2 * math.atan(math.tan(vfov / 2) * VIEW_ASPECT))
        return {"position": pos, "target": [pos[i] + fwd[i] * dist for i in range(3)], "fov": round(min(fov, 120.0), 3)}
    c = views.get("center") or [0.0, 0.0, 0.0]
    r = float(views.get("radius") or 5.0)
    cy = [c[0], c[2], -c[1]]
    return {"position": [cy[0], cy[1] + r * 0.3, cy[2] + r * 2.0], "target": cy, "fov": 70.0}


def viewer_settings(pose: dict) -> dict:
    """splat-transform's --viewer-settings JSON (ExperienceSettings v2, effects off, black background)."""
    off = {"enabled": False}
    return {
        "version": 2, "tonemapping": "linear", "highPrecisionRendering": False,
        "background": {"color": [0, 0, 0]},
        "postEffectSettings": {
            "sharpness": {**off, "amount": 0}, "bloom": {**off, "intensity": 0.1, "blurLevel": 2},
            "grading": {**off, "brightness": 1, "contrast": 1, "saturation": 1, "tint": [1, 1, 1]},
            "vignette": {**off, "intensity": 0.5, "inner": 0.3, "outer": 0.75, "curvature": 1},
            "fringing": {**off, "intensity": 0.5},
        },
        "animTracks": [], "cameras": [{"initial": pose}], "annotations": [], "startMode": "default",
    }


SITE_URL = "https://blenderbench.realityreprojector.com"
TEMPLATE_DIR = Path(__file__).parent / "share_template"
# Bump when patch_html's own behaviour changes without a template file changing (the cache key includes it).
PATCH_REV = "1"


def template_version() -> str:
    """Identity of the page template (chrome files + patch revision): part of the packed-file cache key, so editing the
    look re-packs instead of serving a stale file."""
    digest = hashlib.sha1(PATCH_REV.encode())
    for name in ("chrome.css", "chrome.html", "chrome.js"):
        digest.update((TEMPLATE_DIR / name).read_bytes())
    return digest.hexdigest()[:10]


def render_chrome(*, title: str, run: str, info: str) -> tuple[str, str, str]:
    """(html, css, js) of the Blender-Bench frame around the viewer, with the task/run/info text escaped in."""
    page = (TEMPLATE_DIR / "chrome.html").read_text(encoding="utf-8")
    for key, value in (("TITLE", title), ("RUN", run), ("INFO", info), ("SITE", SITE_URL)):
        page = page.replace(f"@@{key}@@", html.escape(value))
    return page, (TEMPLATE_DIR / "chrome.css").read_text(encoding="utf-8"), (TEMPLATE_DIR / "chrome.js").read_text(encoding="utf-8")


def patch_html(text: str, *, title: str, subtitle: str, sky_jpeg: bytes | None, animate: bool, info: str = "") -> tuple[str, list[str]]:
    """Title (tab title + the Blender-Bench frame: title bar, orbit/fly/reset/fullscreen bar, link footer), sky as the
    bootstrap's skyboxUrl, idle orbit off unless animate. Returns the new HTML and the patches that could not apply
    (a future splat-transform may word things differently)."""
    skipped: list[str] = []
    text, n = re.subn(r"<title>.*?</title>", lambda _m: f"<title>{html.escape(title)}</title>", text, count=1, flags=re.S)
    if not n:
        skipped.append("title")
    if sky_jpeg is not None:
        m = BOOTSTRAP_RE.search(text)
        if not m:
            skipped.append("sky")
        else:
            boot = json.loads(m.group(2))
            boot["skyboxUrl"] = "data:image/jpeg;base64," + base64.b64encode(sky_jpeg).decode("ascii")
            text = text[:m.start(2)] + json.dumps(boot, separators=(",", ":")) + text[m.end(2):]
    if not animate:
        marker = "noanim: url.searchParams.has('noanim')"
        if marker in text:
            text = text.replace(marker, "noanim: true", 1)
        else:
            skipped.append("noanim")
    chrome_html, chrome_css, chrome_js = render_chrome(title=title, run=subtitle, info=info)
    body = re.search(r"<body[^>]*>", text)
    if body and "</head>" in text and "</body>" in text:
        text = text.replace("</head>", "<style>" + chrome_css + "</style></head>", 1)
        body = re.search(r"<body[^>]*>", text)
        text = text[:body.end()] + chrome_html + text[body.end():]
        tail = text.rindex("</body>")
        text = text[:tail] + "<script>" + chrome_js + "</script>" + text[tail:]
    else:
        skipped.append("label")
    return text, skipped


def share_filename(run_id: str) -> str:
    """<task>__<model>__rN (the run id without its timestamp)."""
    parts = run_id.split("__")
    return "__".join(parts[:-1] if len(parts) > 3 else parts) + ".html"


# --- tools ------------------------------------------------------------------------------------------

def _primary_checkout() -> Path | None:
    """The main checkout when running from a git worktree (tools live in its .runner/, which worktrees lack)."""
    try:
        out = subprocess.run(["git", "-C", str(splat_mod.REPO_ROOT), "rev-parse", "--git-common-dir"],
                             capture_output=True, text=True, timeout=30).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    return (Path(splat_mod.REPO_ROOT) / out).resolve().parent if out else None


def find_splat_transform() -> list[str]:
    """argv prefix [node, cli.mjs]: this checkout's runner tools, else the primary checkout's, else node on PATH."""
    from .glb_optimize import RUNNER_NODE, find_node
    cli_rel = splat_mod.SPLAT_TRANSFORM_CLI.relative_to(splat_mod.REPO_ROOT)
    node_rel = Path(RUNNER_NODE).relative_to(splat_mod.REPO_ROOT)
    roots = [splat_mod.REPO_ROOT]
    primary = _primary_checkout()
    if primary and primary != splat_mod.REPO_ROOT:
        roots.append(primary)
    env_cli = os.environ.get("BENCH_SPLAT_TRANSFORM_CLI")
    clis = ([Path(env_cli)] if env_cli else []) + [r / cli_rel for r in roots]
    cli = next((c for c in clis if c.is_file()), None)
    if cli is None:
        raise ShareError("splat-transform is not installed (scripts/install-runner-tools.ps1 installs it under "
                         f".runner/tools; looked in {', '.join(str(c) for c in clis)})")
    node = next((str(r / node_rel) for r in roots if (r / node_rel).is_file()), None) or find_node()
    if not node:
        raise ShareError("node is not installed (scripts/install-runner-tools.ps1)")
    return [node, str(cli)]


def _sky_jpeg(blender_exe: Path, sky_png: Path, work: Path) -> bytes | None:
    script = Path(__file__).parent / "blender" / "sky_jpeg_bpy.py"
    out = work / "sky.jpg"
    if not Path(blender_exe).is_file():
        return None
    r = subprocess.run([str(blender_exe), "-b", "--factory-startup", "--python", str(script), "--", str(sky_png), str(out),
                        str(SKY_SIZE[0]), str(SKY_SIZE[1]), str(SKY_JPEG_QUALITY), str(SKY_ROLL)],
                       capture_output=True, text=True, timeout=600)
    return out.read_bytes() if r.returncode == 0 and out.is_file() else None


# --- the job ----------------------------------------------------------------------------------------

def finished_splat(run: Path) -> str | None:
    """None when the run has a finished, quality-ok splat with a LOD; else why not."""
    status_path = run / "splat" / "status.json"
    if not status_path.is_file():
        return "no splat"
    status = json.loads(status_path.read_text(encoding="utf-8"))
    if status.get("stage") != "done":
        return f"splat stage is {status.get('stage')}"
    if status.get("quality") != "ok":
        return f"splat quality is {status.get('quality')}"
    if not (run / "splat" / "lod" / "lod-meta.json").is_file():
        return "no lod/"
    return None


def _read(path: Path):
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None


def run_title(run: Path, config) -> tuple[str, str]:
    metrics = _read(run / "metrics.json") or {}
    task_id = metrics.get("task") or run.name.split("__")[0]
    title = task_id
    try:
        from .task_variants import resolve_task
        title = resolve_task(Path(config.tasks_root), task_id).title
    except Exception:
        pass
    slug = metrics.get("slug") or metrics.get("model") or "model"
    return title, f"{slug} · r{metrics.get('rep', 1)}"


def share_run(run: Path, out_dir: Path, config, *, max_mb: float = DEFAULT_MAX_MB, level: int | None = None,
              sh_bands: int = 0, animate: bool = False, sky: bool = True, dest_name: str | None = None,
              progress: Callable[[str], None] = print) -> ShareResult:
    """One run -> out_dir/<task>__<model>__rN.html (or dest_name). Raises ShareError when the splat is unfinished or
    nothing fits."""
    why = finished_splat(run)
    if why:
        raise ShareError(f"{run.name}: {why}")
    lod_dir = run / "splat" / "lod"
    meta = _read(lod_dir / "lod-meta.json")
    sizes = level_sizes(lod_dir)
    max_bytes = max_mb * 1e6
    tool = find_splat_transform()
    views = _read(run / "splat" / "views.json") or {}
    pose = hero_pose(_read(run / "renders" / "camera.json"), views)
    title, subtitle = run_title(run, config)
    rotations = (["-r", "90,0,0"] if (views.get("viewer") or {}).get("lod_up") == "z" else []) + ["-r", VIEWER_ROTATION]

    out_dir.mkdir(parents=True, exist_ok=True)
    progress(f"{run.name}: preparing the page ({len(sizes)} detail levels)")
    work = Path(tempfile.mkdtemp(prefix="splat-share-"))
    try:
        (work / "settings.json").write_text(json.dumps(viewer_settings(pose)), encoding="utf-8")
        sky_png = run / "splat" / "sky_equirect.png"
        if sky and sky_png.is_file():
            progress(f"{run.name}: shrinking the sky image")
        sky_jpg = _sky_jpeg(Path(config.blender_exe), sky_png, work) if sky and sky_png.is_file() else None
        if sky and sky_jpg is None:
            progress(f"{run.name}: no sky (sky_equirect.png or Blender missing/failed), continuing without it")
        order = candidate_levels(sizes, max_bytes, level)
        chosen: tuple[int, Path] | None = None
        for i, lv in enumerate(order):
            built = work / f"level{lv}.html"
            progress(f"{run.name}: building level {lv} ({meta['counts'][lv]:,} splats)")
            cmd = [*tool, "-w", "-g", "cpu", "--no-tty", "-L", str(lv), str(lod_dir / "lod-meta.json"),
                   "-H", str(sh_bands), *rotations, "--viewer-settings", str(work / "settings.json"), str(built)]
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=BUILD_TIMEOUT_S)
            if r.returncode != 0 or not built.is_file():
                raise ShareError(f"{run.name}: splat-transform failed for level {lv}: {(r.stdout + r.stderr)[-600:]}")
            chosen = (lv, built)
            size = built.stat().st_size + len(sky_jpg or b"") * 4 // 3
            if size <= max_bytes or level is not None:
                break
            if i == len(order) - 1:
                progress(f"{run.name}: nothing fits {max_mb:g} MB; keeping the coarsest level ({size / 1e6:.1f} MB)")
            else:
                progress(f"{run.name}: level {lv} is {size / 1e6:.1f} MB, over {max_mb:g} MB; trying coarser")
        assert chosen is not None
        lv, built = chosen
        info = f"LOD {lv} · {int(meta['counts'][lv]):,} splats · {size / 1e6:.1f} MB" + ("" if sh_bands else " · no SH")
        text, skipped = patch_html(built.read_text(encoding="utf-8"), title=title, subtitle=subtitle,
                                   sky_jpeg=sky_jpg, animate=animate, info=info)
        for what in skipped:
            progress(f"{run.name}: could not patch {what} (splat-transform's HTML changed?)")
        dest = out_dir / (dest_name or share_filename(run.name))
        tmp = dest.with_suffix(".html.part")
        tmp.write_text(text, encoding="utf-8")
        tmp.replace(dest)
        return ShareResult(run.name, dest, lv, int(meta["counts"][lv]), dest.stat().st_size,
                           sky_jpg is not None and "sky" not in skipped, title)
    finally:
        shutil.rmtree(work, ignore_errors=True)


# --- on-demand packing with a cache (the console's download endpoint and the CLI share share_run) --------

SHARE_CACHE_DIR = "share"
LEFTOVER_MIN_AGE_S = 3600  # younger than this may belong to a pack that is running right now (the CLI's, say)


def sweep_leftovers(runs_root: Path, *, min_age_s: float = LEFTOVER_MIN_AGE_S, now: float | None = None,
                    temp_dir: Path | None = None) -> list[Path]:
    """Remove what an interrupted pack left behind: `.html.part` files in runs/*/splat/share/ and splat-share-* work
    dirs in the temp dir, when older than min_age_s. Returns what it removed."""
    import time
    cutoff = (time.time() if now is None else now) - min_age_s
    removed: list[Path] = []
    candidates = list(Path(runs_root).glob(f"*/splat/{SHARE_CACHE_DIR}/*.html.part"))
    tmp = Path(temp_dir) if temp_dir is not None else Path(tempfile.gettempdir())
    candidates += [p for p in tmp.glob("splat-share-*") if p.is_dir()]
    for path in candidates:
        try:
            if path.stat().st_mtime > cutoff:
                continue
            shutil.rmtree(path, ignore_errors=True) if path.is_dir() else path.unlink()
            removed.append(path)
        except OSError:
            continue
    return removed


def share_cache_key(run: Path, config, *, max_mb: float = DEFAULT_MAX_MB, level: int | None = None,
                    sh_bands: int = 0, animate: bool = False, sky: bool = True) -> str:
    """Identity of the packed file: the LOD, the hero framing, the sky, the title text, the size budget and the page
    template. Any change (a splat upgrade replaces the LOD in place) makes a new key, so a stale file is never served."""
    digest = hashlib.sha1()
    splat_dir = run / "splat"
    for rel in (splat_dir / "lod" / "lod-meta.json", run / "renders" / "camera.json", splat_dir / "views.json"):
        digest.update(rel.read_bytes() if rel.is_file() else b"-")
    sky_png = splat_dir / "sky_equirect.png"
    digest.update(f"{sky_png.stat().st_size}:{sky_png.stat().st_mtime_ns}".encode() if sky_png.is_file() else b"-")
    digest.update(json.dumps([list(run_title(run, config)), template_version(), max_mb, level, sh_bands, animate, sky]).encode())
    return digest.hexdigest()[:16]


def cached_share(run: Path, config, **opts) -> ShareResult | None:
    """The packed file for these options when it is already on disk (no splat-transform needed), else None."""
    if finished_splat(run):
        return None
    key = share_cache_key(run, config, **opts)
    folder = run / "splat" / SHARE_CACHE_DIR
    page, meta = folder / f"{key}.html", folder / f"{key}.json"
    if not (page.is_file() and meta.is_file()):
        return None
    try:
        info = json.loads(meta.read_text(encoding="utf-8"))
        return ShareResult(run.name, page, int(info["level"]), int(info["splats"]), page.stat().st_size,
                           bool(info["sky"]), str(info["title"]))
    except (OSError, ValueError, KeyError):
        return None


def share_run_cached(run: Path, config, *, progress: Callable[[str], None] = print, **opts) -> tuple[ShareResult, bool]:
    """(result, was_cached). Packs into runs/<id>/splat/share/<key>.html next to the splat (never synced between
    machines: splat/ has an allowlist) and drops files of older keys."""
    hit = cached_share(run, config, **opts)
    if hit:
        return hit, True
    why = finished_splat(run)
    if why:
        raise ShareError(f"{run.name}: {why}")
    key = share_cache_key(run, config, **opts)
    folder = run / "splat" / SHARE_CACHE_DIR
    res = share_run(run, folder, config, dest_name=f"{key}.html", progress=progress, **opts)
    (folder / f"{key}.json").write_text(json.dumps(
        {"level": res.level, "splats": res.splats, "sky": res.sky, "title": res.title, "bytes": res.bytes}), encoding="utf-8")
    for old in folder.iterdir():
        if old.is_file() and not old.name.startswith(key):
            old.unlink(missing_ok=True)
    return res, False
