"""User intent: the shareable-splat-HTML command picks a level that fits, frames the hero camera, patches the HTML and
refuses unfinished splats, without needing the real splat-transform or a GPU."""
import json
import math
import re
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from blenderbench import splat_share as ss

BOOT = '<script type="application/json" id="sse-bootstrap">{"settings":{},"contentUrl":"data:x"}</script>'
SHELL = ("<html><head><title>SuperSplat Viewer</title>" + BOOT + "</head><body>"
         "<script>const o={noanim: url.searchParams.has('noanim'),};</script></body></html>")


def make_run(tmp_path, sizes=((100,), (10,)), stage="done", quality="ok"):
    run = tmp_path / "brig__model-x__r1__20261130-000000"
    lod = run / "splat" / "lod"
    names = []
    for level, folder_sizes in enumerate(sizes):
        for i, n in enumerate(folder_sizes):
            d = lod / f"{level}_{i}"
            d.mkdir(parents=True)
            (d / "means.webp").write_bytes(b"x" * n)
            names.append(f"{level}_{i}/meta.json")
    (lod / "lod-meta.json").write_text(json.dumps({"filenames": names, "counts": [1000 // (4 ** i) for i in range(len(sizes))]}))
    (run / "splat" / "status.json").write_text(json.dumps({"stage": stage, "quality": quality}))
    (run / "splat" / "views.json").write_text(json.dumps({"hero_target": [0, 0, 10], "center": [0, 0, 5], "radius": 20}))
    (run / "renders").mkdir()
    (run / "renders" / "camera.json").write_text(json.dumps(
        {"type": "PERSP", "position": [0, 0, 20], "quaternion": [0, 0, 0, 1], "fov_y_deg": 50}))
    (run / "metrics.json").write_text(json.dumps({"task": "brig", "slug": "model-x/think", "rep": 1}))
    return run


def test_level_sizes_sums_chunk_folders_per_level(tmp_path):
    run = make_run(tmp_path, sizes=((30, 70), (10,)))
    assert ss.level_sizes(run / "splat" / "lod") == {0: 100, 1: 10}


def test_candidate_levels_skip_hopeless_levels_but_always_end_at_the_coarsest():
    mb = 1_000_000
    sizes = {0: 40 * mb, 1: 9 * mb, 2: 2 * mb, 3: 1 * mb}
    assert ss.candidate_levels(sizes, 30 * mb) == [1, 2, 3]
    assert ss.candidate_levels({0: 100 * mb, 1: 80 * mb}, 10 * mb) == [1]
    assert ss.candidate_levels(sizes, 30 * mb, forced=0) == [0]
    with pytest.raises(ss.ShareError):
        ss.candidate_levels(sizes, 30 * mb, forced=9)


def test_hero_pose_looks_at_the_hero_target_in_y_up_with_a_widened_fov():
    cam = {"type": "PERSP", "position": [0, 0, 20], "quaternion": [0, 0, 0, 1], "fov_y_deg": 50}
    pose = ss.hero_pose(cam, {"hero_target": [0, 5, 3]})  # Blender Z-up (0,5,3) -> Y-up (0,3,-5)
    assert pose["position"] == [0, 0, 20]
    assert pose["target"] == pytest.approx([0, 0, 20 - 25])  # 25 along -Z, the camera's forward
    assert pose["fov"] == pytest.approx(math.degrees(2 * math.atan(math.tan(math.radians(25)) * 16 / 9)), abs=1e-2)


def test_hero_pose_without_a_camera_frames_the_trained_region():
    pose = ss.hero_pose(None, {"center": [0, 0, 5], "radius": 10})
    assert pose["target"] == [0, 5, 0]
    assert pose["position"][2] > 0


def test_patch_html_titles_skies_and_stills_the_viewer():
    text, skipped = ss.patch_html(SHELL, title="A <brig>", subtitle="m", sky_jpeg=b"jpegbytes", animate=False)
    assert skipped == []
    assert "<title>A &lt;brig&gt;</title>" in text and 'id="bb-title"' in text and "A &lt;brig&gt;</span>" in text
    assert "noanim: true" in text
    boot = json.loads(ss.BOOTSTRAP_RE.search(text).group(2))
    assert boot["skyboxUrl"].startswith("data:image/jpeg;base64,") and boot["contentUrl"] == "data:x"
    animated, _ = ss.patch_html(SHELL, title="t", subtitle="s", sky_jpeg=None, animate=True)
    assert "noanim: url.searchParams.has('noanim')" in animated and "skyboxUrl" not in animated


def test_patch_html_reports_what_it_could_not_patch():
    _, skipped = ss.patch_html("<html></html>", title="t", subtitle="s", sky_jpeg=b"x", animate=False)
    assert set(skipped) == {"title", "sky", "noanim", "label"}


def test_share_filename_drops_the_timestamp():
    assert ss.share_filename("brig-at-sunrise__gemini-4-neon-think-xhigh__r1__20261129-190818") == \
        "brig-at-sunrise__gemini-4-neon-think-xhigh__r1.html"


@pytest.mark.parametrize("stage,quality,why", [("trained", "ok", "stage"), ("done", "flagged", "quality")])
def test_finished_splat_refuses_unfinished_or_flagged(tmp_path, stage, quality, why):
    assert why in ss.finished_splat(make_run(tmp_path, stage=stage, quality=quality))


FAKE_TOOL = '''
import sys
a = sys.argv[1:]
level = int(a[a.index("-L") + 1])
size = {0: 5000, 1: 500, 2: 100}[level]
open(a[-1], "w").write(%r.replace("</body>", "<!--" + "x" * size + "--></body>"))
open(a[-1] + ".argv", "w").write(" ".join(a))
''' % SHELL


def test_share_run_picks_the_finest_level_that_fits_and_patches(tmp_path, monkeypatch):
    run = make_run(tmp_path, sizes=((4000,), (700,), (90,)))
    fake = tmp_path / "fake_tool.py"
    fake.write_text(FAKE_TOOL)
    monkeypatch.setattr(ss, "find_splat_transform", lambda: [sys.executable, str(fake)])
    monkeypatch.setattr(ss, "VIEWER_SHELL_BYTES", 0)
    config = SimpleNamespace(blender_exe=tmp_path / "none.exe", tasks_root=tmp_path / "tasks")
    msgs = []
    res = ss.share_run(run, tmp_path / "out", config, max_mb=0.001, sky=False, progress=msgs.append)  # 1000 bytes
    assert res.level == 1 and res.path.name == "brig__model-x__r1.html"
    assert any("level 1" in m for m in msgs)
    assert "noanim: true" in res.path.read_text(encoding="utf-8")
    assert not list((tmp_path / "out").glob("*.part"))


def test_share_run_keeps_the_coarsest_when_nothing_fits(tmp_path, monkeypatch):
    run = make_run(tmp_path, sizes=((4000,), (700,), (90,)))
    fake = tmp_path / "fake_tool.py"
    fake.write_text(FAKE_TOOL)
    monkeypatch.setattr(ss, "find_splat_transform", lambda: [sys.executable, str(fake)])
    config = SimpleNamespace(blender_exe=tmp_path / "none.exe", tasks_root=tmp_path / "tasks")
    res = ss.share_run(run, tmp_path / "out", config, max_mb=0.00001, sky=False, progress=lambda m: None)
    assert res.level == 2


def test_share_run_refuses_an_unfinished_splat(tmp_path):
    config = SimpleNamespace(blender_exe=tmp_path / "none.exe", tasks_root=tmp_path / "tasks")
    with pytest.raises(ss.ShareError):
        ss.share_run(make_run(tmp_path, stage="views"), tmp_path / "out", config)


def test_patch_html_frames_the_viewer_in_the_blender_bench_chrome_and_escapes_what_it_shows():
    text, skipped = ss.patch_html(SHELL, title='<img src=x onerror=alert(1)> "q"', subtitle="m/<b>x</b> · r1", sky_jpeg=None,
                                  animate=False, info="LOD 1 · 5 splats")
    assert skipped == []
    assert "<img src=x" not in text and "<b>x</b>" not in text
    for needle in ('id="bb-orbit"', 'id="bb-fly"', 'id="bb-reset"', 'id="bb-full"', "made with Blender-Bench", "LOD 1 · 5 splats", ss.SITE_URL):
        assert needle in text
    head, body = text.split("<body>", 1)
    assert ".bl-btn" in head and "<script>" in body.rsplit("</body>", 1)[0].rsplit("</script>", 1)[-1] + "<script>"


def test_the_chrome_asks_for_nothing_from_the_network_beyond_the_site_link():
    page, css, js = ss.render_chrome(title="t", run="r", info="i")
    assert re.findall(r"https?://[^\s\"')]+", page + css + js) == [ss.SITE_URL]
    assert "url(" not in css and "@import" not in css and "fetch(" not in js and "XMLHttpRequest" not in js
    assert "box-shadow" not in css and "transform" not in css  # flat, no motion


def test_template_version_changes_with_the_template(monkeypatch, tmp_path):
    before = ss.template_version()
    (tmp_path / "chrome.css").write_text("a")
    (tmp_path / "chrome.html").write_text("b")
    (tmp_path / "chrome.js").write_text("c")
    monkeypatch.setattr(ss, "TEMPLATE_DIR", tmp_path)
    assert ss.template_version() != before


def _fake_tool_config(tmp_path, monkeypatch):
    fake = tmp_path / "fake_tool.py"
    fake.write_text(FAKE_TOOL)
    monkeypatch.setattr(ss, "find_splat_transform", lambda: [sys.executable, str(fake)])
    monkeypatch.setattr(ss, "VIEWER_SHELL_BYTES", 0)
    return SimpleNamespace(blender_exe=tmp_path / "none.exe", tasks_root=tmp_path / "tasks")


def test_share_run_cached_packs_once_then_serves_the_file_and_repacks_when_the_lod_changes(tmp_path, monkeypatch):
    run = make_run(tmp_path, sizes=((4000,), (700,), (90,)))
    config = _fake_tool_config(tmp_path, monkeypatch)
    first, was_cached = ss.share_run_cached(run, config, max_mb=0.001, sky=False, progress=lambda m: None)
    assert not was_cached and first.path.parent == run / "splat" / "share" and first.level == 1
    monkeypatch.setattr(ss, "find_splat_transform", lambda: (_ for _ in ()).throw(AssertionError("repacked")))
    again, was_cached = ss.share_run_cached(run, config, max_mb=0.001, sky=False)
    assert was_cached and again.path == first.path and (again.level, again.splats) == (first.level, first.splats)
    assert "LOD 1" in first.path.read_text(encoding="utf-8")
    monkeypatch.undo()
    config = _fake_tool_config(tmp_path, monkeypatch)
    (run / "splat" / "lod" / "lod-meta.json").write_text(json.dumps({"filenames": ["0_0/meta.json", "1_0/meta.json", "2_0/meta.json"], "counts": [9, 8, 7]}))
    third, was_cached = ss.share_run_cached(run, config, max_mb=0.001, sky=False, progress=lambda m: None)
    assert not was_cached and third.path != first.path
    assert sorted(p.name for p in (run / "splat" / "share").iterdir() if p.suffix == ".html") == [third.path.name]  # older key dropped


def test_share_run_cached_refuses_an_unfinished_splat(tmp_path):
    config = SimpleNamespace(blender_exe=tmp_path / "none.exe", tasks_root=tmp_path / "tasks")
    with pytest.raises(ss.ShareError):
        ss.share_run_cached(make_run(tmp_path, stage="views"), config)


def test_sweep_leftovers_removes_only_old_part_files_and_work_dirs(tmp_path):
    import os
    import time
    share = tmp_path / "runs" / "r1" / "splat" / "share"
    share.mkdir(parents=True)
    tmp = tmp_path / "tmp"
    tmp.mkdir()
    old = time.time() - 7200
    for p in (share / "a.html.part", tmp / "splat-share-old"):
        p.mkdir() if p.name.startswith("splat-share") else p.write_text("x")
        os.utime(p, (old, old))
    (share / "b.html.part").write_text("x")          # young: may be a pack running now
    (share / "c.html").write_text("done")            # a finished file is never touched
    (tmp / "splat-share-new").mkdir()
    (tmp / "other-old").mkdir()
    os.utime(tmp / "other-old", (old, old))          # not ours
    removed = ss.sweep_leftovers(tmp_path / "runs", temp_dir=tmp)
    assert sorted(p.name for p in removed) == ["a.html.part", "splat-share-old"]
    assert (share / "b.html.part").exists() and (share / "c.html").exists()
    assert (tmp / "splat-share-new").exists() and (tmp / "other-old").exists()
