"""User intent: pin the animate-variant model (ids, synthesis, who gets one) so the generated tasks keep matching the
operator's rulings U1/U4/U7/U9 and the real tasks/ directory always resolves."""
from pathlib import Path

import pytest

import json

from blenderbench.outputs import outputs_for_run
from blenderbench.task_variants import (
    has_variant, list_tasks, load_template, make_variant, parse_variant_id, resolve_task, variant_id,
    variant_unavailable_reason,
)
from blenderbench.tasks import load_task

TASKS_ROOT = Path(__file__).resolve().parents[2] / "tasks"

TEMPLATE = """---
kind: animate
template_version: v3
category: animation
skill: animation
animation: {frames: 120, fps: 24}
capture: video
budget: {tool_calls: 200}
modes: [full]
---
Open scene from "{base_title}".

{hint_line}

Runs frame 1 to {frames} at {fps} fps.
"""


def _base(**extra) -> str:
    meta = {"id": "chest", "title": "Stylized chest", "category": "modeling", "difficulty": "3",
            "capture": "stills", "prompt_version": "v4", **extra}
    return "---\n" + "\n".join(f"{k}: {v}" for k, v in meta.items()) + "\n---\nBuild a chest.\n"


@pytest.fixture
def root(tmp_path):
    (tmp_path / "_variants").mkdir()
    (tmp_path / "_variants" / "animate.md").write_text(TEMPLATE, encoding="utf-8")
    (tmp_path / "chest.md").write_text(_base(), encoding="utf-8")
    return tmp_path


def test_variant_id_round_trip():
    assert variant_id("brig-at-sunrise") == "brig-at-sunrise~animate"
    assert parse_variant_id("brig-at-sunrise~animate") == ("brig-at-sunrise", "animate")


@pytest.mark.parametrize("bad", ["a~animate~animate", "chest~wiggle", "Chest~animate", "chest", "~animate",
                                 "chest~", "c~animate"])
def test_parse_rejects(bad):
    assert parse_variant_id(bad) is None


def test_variant_id_rejects_unknown_kind_and_bad_base():
    with pytest.raises(ValueError):
        variant_id("chest", "wiggle")
    with pytest.raises(ValueError):
        variant_id("chest~animate")


def test_resolve_plain_and_variant(root):
    assert resolve_task(root, "chest").id == "chest"
    v = resolve_task(root, "chest~animate")
    assert (v.id, v.variant, v.base_task, v.depends_on) == ("chest~animate", "animate", "chest", "chest")
    assert v.title == "Stylized chest · animated"
    assert (v.category, v.capture, v.modes, v.skill) == ("animation", "video", ("full",), "animation")
    assert (v.anim_frames, v.anim_fps, v.has_animation, v.deliverable) == (120, 24, True, "scene")
    assert (v.start_blend, v.references, v.budget_tool_calls) == (None, (), 200)
    assert v.difficulty == 3 and v.variant_template_version == "v3" and v.prompt_version == "v1"


def test_resolve_rejects_malformed_and_unavailable(root):
    for bad in ("chest~animate~animate", "chest~wiggle", "Chest~animate"):
        with pytest.raises(ValueError):
            resolve_task(root, bad)
    with pytest.raises(FileNotFoundError):
        resolve_task(root, "nope~animate")
    with pytest.raises(FileNotFoundError):
        resolve_task(root, "nope")


def test_prompt_without_and_with_hint(root):
    plain = resolve_task(root, "chest~animate").prompt
    assert plain == 'Open scene from "Stylized chest".\n\nRuns frame 1 to 120 at 24 fps.'
    (root / "chest.md").write_text(
        _base(animate_hint="the lid swings open and the coins glint"), encoding="utf-8")
    v = resolve_task(root, "chest~animate")
    assert "What should move: the lid swings open and the coins glint" in v.prompt
    assert v.animate_hint == "the lid swings open and the coins glint"


def test_frames_override_versions_and_breaking(root):
    (root / "chest.md").write_text(
        _base(animate_frames=168, animate_prompt_version="v3", animate_prompt_breaking="[v2]"), encoding="utf-8")
    v = resolve_task(root, "chest~animate")
    assert v.anim_frames == 168 and "frame 1 to 168 at 24 fps" in v.prompt
    assert (v.prompt_version, v.prompt_breaking) == ("v3", ("v2",))
    assert load_task(root / "chest.md").prompt_version == "v4"  # the base's own version is untouched


def test_status_follows_base(root):
    (root / "chest.md").write_text(_base(status="archived"), encoding="utf-8")
    assert resolve_task(root, "chest~animate").status == "archived"


@pytest.mark.parametrize("extra,why", [
    ({"capture": "video"}, "already animated"),
    ({"animation": "{frames: 60, fps: 24}"}, "already animated"),
    ({"status": "calibration"}, "calibration"),
    ({"animate": "false"}, "opts out"),
])
def test_no_variant_for_animated_calibration_or_opted_out(root, extra, why):
    (root / "chest.md").write_text(_base(**extra), encoding="utf-8")
    base = load_task(root / "chest.md")
    assert not has_variant(base)
    assert why in variant_unavailable_reason(base)
    with pytest.raises(ValueError, match=why):
        resolve_task(root, "chest~animate")


def test_list_tasks_variants_follow_their_base(root):
    (root / "wave.md").write_text(_base(id="wave", capture="video"), encoding="utf-8")
    assert [t.id for t in list_tasks(root)] == ["chest", "wave"]
    assert [t.id for t in list_tasks(root, include_variants=True)] == ["chest", "chest~animate", "wave"]


def test_list_tasks_skip_invalid(root):
    (root / "broken.md").write_text("no frontmatter", encoding="utf-8")
    with pytest.raises(ValueError):
        list_tasks(root)
    assert [t.id for t in list_tasks(root, skip_invalid=True)] == ["chest"]


def test_template_is_loadable_and_make_variant_matches_resolve(root):
    base = load_task(root / "chest.md")
    assert make_variant(base, load_template(root)) == resolve_task(root, "chest~animate")


def test_real_tasks_all_resolve():
    tasks = list_tasks(TASKS_ROOT, include_variants=True)
    ids = [t.id for t in tasks]
    assert len(ids) == len(set(ids))
    for task in tasks:
        assert resolve_task(TASKS_ROOT, task.id) == task
        if task.variant:
            assert task.depends_on == task.base_task and task.id == f"{task.base_task}~animate"
            assert "{" not in task.prompt  # every slot filled
    variants = [t for t in tasks if t.variant]
    assert variants
    animated = {t.id for t in tasks if not t.variant and (t.capture == "video" or t.has_animation)}
    assert not animated & {t.base_task for t in variants}


def _run_dir(tmp_path, task_id):
    run = tmp_path / "runs" / f"{task_id}__sonnet-5-raw__r1__20261130-000000"
    run.mkdir(parents=True)
    (run / "metrics.json").write_text(json.dumps({"task": task_id}), encoding="utf-8")
    return run


def test_outputs_for_run_resolves_a_variant_run_instead_of_returning_none(tmp_path):
    # None would send the run down the legacy whole-scene-GLB path (jobs.glb_skip_reason, glb_optimize).
    outputs = outputs_for_run(_run_dir(tmp_path, "stylized-chest~animate"), TASKS_ROOT)
    assert outputs is not None and outputs.video and not outputs.glb
    assert outputs.splat is False  # the backfill's "~" guard is a second line of defence, not the only one
    assert outputs_for_run(_run_dir(tmp_path, "stylized-chest~wiggle"), TASKS_ROOT) is None


def test_no_task_file_lookup_bypasses_the_resolver():
    # Every caller must resolve ids through task_variants.resolve_task, or "<task>~animate" ids 404 / hit legacy paths.
    import re
    root = Path(__file__).resolve().parents[1] / "blenderbench"
    pattern = re.compile(r"load_task\([^\n]*\.md")
    offenders = [p.name for p in root.glob("*.py")
                 if p.name not in {"task_variants.py", "tasks.py"} and pattern.search(p.read_text(encoding="utf-8"))]
    assert offenders == []


def test_robotic_arm_animate_is_archived_and_robotic_arm_has_the_general_variant():
    old = load_task(TASKS_ROOT / "robotic-arm-animate.md")
    assert old.status == "archived" and old.depends_on == "robotic-arm"  # its runs stay viewable, out of voting
    assert not has_variant(old)  # animated already: no variant of the variant
    arm = load_task(TASKS_ROOT / "robotic-arm.md")
    assert has_variant(arm) and arm.animate_hint
    variant = resolve_task(TASKS_ROOT, "robotic-arm~animate")
    assert variant.status == "active" and variant.depends_on == "robotic-arm"
    assert f"What should move: {arm.animate_hint}" in variant.prompt
    with pytest.raises(ValueError, match="already animated"):
        resolve_task(TASKS_ROOT, "robotic-arm-animate~animate")


def test_the_three_demo_tasks_compose_distinct_briefs():
    briefs = {t: resolve_task(TASKS_ROOT, f"{t}~animate").prompt
              for t in ("brig-at-sunrise", "stylized-chest", "robotic-arm")}
    assert len(set(briefs.values())) == 3
    assert all("frame 1 to frame 120 at 24 fps" in b for b in briefs.values())
    assert "Brig at sunrise" in briefs["brig-at-sunrise"] or "brig" in briefs["brig-at-sunrise"].lower()


# --- web parity ---------------------------------------------------------------------

import hashlib
import os

PARITY = TASKS_ROOT.parent / "apps" / "web" / "lib" / "__fixtures__" / "variantParity.json"


def _parity_rows() -> list[dict]:
    rows = [{
        "id": t.id, "title": t.title, "status": t.status, "base_task": t.base_task, "depends_on": t.depends_on,
        "prompt_version": t.prompt_version, "prompt_breaking": list(t.prompt_breaking or ()),
        "template_version": t.variant_template_version, "hint": t.animate_hint, "category": t.category,
        "capture": t.capture, "difficulty": t.difficulty,
        "prompt_sha256": hashlib.sha256(t.prompt.encode("utf-8")).hexdigest(),
    } for t in list_tasks(TASKS_ROOT, include_variants=True) if t.variant]
    return sorted(rows, key=lambda r: r["id"])


def test_web_parity_fixture_matches_the_real_tasks():
    """apps/web/lib/taskVariants.test.ts composes the same variants from tasks/ in TypeScript and compares them with this
    file. After a task, hint or template edit regenerate it: UPDATE_PARITY=1 uv run pytest tests/test_task_variants.py"""
    rows = _parity_rows()
    if os.environ.get("UPDATE_PARITY") == "1":
        PARITY.write_text(json.dumps(rows, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    assert json.loads(PARITY.read_text(encoding="utf-8")) == rows


# --- drift: wording edited without a new prompt version -----------------------------------------------------------

def _variant_run(runs_root, task, *, version=None, template_hash=..., prompt_hash=..., name="r1__20261130-100000", block=True):
    from blenderbench.task_variants import variant_metrics
    run = runs_root / f"{task.id}__m-raw__{name}"
    run.mkdir(parents=True)
    recorded = variant_metrics(task, type("P", (), {"upstream": {"run_id": "chest__m-raw__r1__x"}, "start_blend_sha256": "ab"})())
    if template_hash is not ...:
        recorded["template_hash"] = template_hash
    if prompt_hash is not ...:
        recorded["prompt_hash"] = prompt_hash
    metrics = {"task": task.id, "prompt_version": version or task.prompt_version}
    if block:
        metrics["variant"] = recorded
    (run / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    return run


def test_the_template_hash_follows_the_file_and_ignores_line_endings(root):
    first = load_template(root).content_hash
    assert len(first) == 16
    (root / "_variants" / "animate.md").write_text(TEMPLATE.replace("\n", "\r\n"), encoding="utf-8", newline="")
    assert load_template(root).content_hash == first
    (root / "_variants" / "animate.md").write_text(TEMPLATE.replace("Open scene", "Open the scene"), encoding="utf-8")
    assert load_template(root).content_hash != first


def test_drift_is_silent_until_a_run_records_the_hashes_then_flags_an_unversioned_edit(root, tmp_path):
    from blenderbench.task_variants import variant_drift
    runs = tmp_path / "runs"
    runs.mkdir()
    task = resolve_task(root, "chest~animate")
    assert variant_drift(task, runs) is None  # no run yet
    _variant_run(runs, task, block=False)
    assert variant_drift(task, runs) is None  # a run from before hashes were recorded: no evidence
    _variant_run(runs, task, name="r2__20261130-110000")
    assert variant_drift(task, runs) is None  # recorded and unchanged
    (root / "_variants" / "animate.md").write_text(TEMPLATE.replace("Open scene", "Open the scene"), encoding="utf-8")
    drift = variant_drift(resolve_task(root, "chest~animate"), runs)
    assert drift["changed"] == ["template_hash", "prompt_hash"] and "without a new prompt version" in drift["message"]


def test_a_hint_edit_without_a_version_is_drift_but_a_new_version_is_not(root, tmp_path):
    from blenderbench.task_variants import variant_drift
    runs = tmp_path / "runs"
    runs.mkdir()
    _variant_run(runs, resolve_task(root, "chest~animate"))
    (root / "chest.md").write_text(_base(animate_hint="the lid opens"), encoding="utf-8")
    drift = variant_drift(resolve_task(root, "chest~animate"), runs)
    assert drift["changed"] == ["prompt_hash"] and "composed brief" in drift["message"]
    # the same edit saved with a new variant version compares against runs of THAT version: none yet, so no drift
    (root / "chest.md").write_text(_base(animate_hint="the lid opens", animate_prompt_version="v2"), encoding="utf-8")
    assert variant_drift(resolve_task(root, "chest~animate"), runs) is None


def test_drift_ignores_other_tasks_other_versions_and_plain_tasks(root, tmp_path):
    from blenderbench.task_variants import variant_drift
    runs = tmp_path / "runs"
    runs.mkdir()
    task = resolve_task(root, "chest~animate")
    _variant_run(runs, task, version="v9", template_hash="deadbeef" * 2)
    assert variant_drift(task, runs) is None
    assert variant_drift(resolve_task(root, "chest"), runs) is None
    assert variant_drift(task, tmp_path / "missing") is None
