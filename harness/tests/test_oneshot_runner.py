import json
from types import SimpleNamespace

import pytest

from blenderbench.artifacts import TranscriptWriter
from blenderbench.providers.base import ModelTurn
from blenderbench.providers.fake import FakeProvider
from blenderbench.runners.oneshot import (
    OneshotRunner, apply_compat_rewrites, extract_last_code_block,
    SYSTEM_PROMPT)


def test_extract_python_fence():
    text = "here\n```python\nimport bpy\nx=1\n```\ndone"
    assert extract_last_code_block(text) == "import bpy\nx=1"


def test_extract_py_fence():
    assert extract_last_code_block("```py\nimport bpy\n```") == "import bpy"


def test_extract_bare_fence():
    assert extract_last_code_block("```\nimport bpy\n```") == "import bpy"


def test_extract_last_block_wins():
    text = "```python\nsketch=1\n```\nthen\n```python\nfinal=2\n```"
    assert extract_last_code_block(text) == "final=2"


def test_extract_no_block_returns_none():
    assert extract_last_code_block("no code here at all") is None


def test_extract_none_text_returns_none():
    assert extract_last_code_block(None) is None


def test_extract_ignores_non_python_fence():
    assert extract_last_code_block("```json\n{}\n```") is None


def test_extract_json_then_python_fence():
    text = "```json\n{}\n```\n```python\nfinal=1\n```"
    assert extract_last_code_block(text) == "final=1"


def test_extract_prose_json_then_python_fence():
    text = ('Here is my plan:\n```json\n{"plan":1}\n```\n'
            'Now the code:\n```python\nimport bpy\n```')
    assert extract_last_code_block(text) == "import bpy"


async def test_generate_extracts_script_and_metrics(tmp_path):
    turn = ModelTurn(text="```python\nimport bpy\n```",
                     tool_calls=[], tokens_in=10, tokens_out=20, cost_usd=0.5)
    runner = OneshotRunner(FakeProvider([turn]))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    gen = await runner.generate("make a cube", transcript)
    transcript.close()
    assert gen.script == "import bpy"
    assert gen.tokens_in == 10
    assert gen.tokens_out == 20
    assert gen.cost_usd == 0.5
    assert gen.errors == []
    body = (tmp_path / "t.jsonl").read_text(encoding="utf-8")
    assert "make a cube" in body
    events = [json.loads(line) for line in body.splitlines()]
    system_event = next(event for event in events
                        if event["type"] == "system_prompt")
    assert system_event["text"] == SYSTEM_PROMPT
    call = next(event for event in events if event["type"] == "llm_call")
    assert call["request"]["messages"] == [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": "make a cube"},
    ]
    assert call["request"]["tools"] == []
    assert call["response"]["text"] == "```python\nimport bpy\n```"


def test_system_prompt_discloses_final_capture_contract():
    lowered = SYSTEM_PROMPT.lower()
    assert "cycles" in lowered
    assert "1536x1536" in lowered
    assert "gpu" in lowered
    assert "cpu fallback" in lowered
    assert "glb" not in lowered


async def test_generate_no_block_reports_error(tmp_path):
    turn = ModelTurn(text="I refuse", tool_calls=[], tokens_in=1, tokens_out=1)
    runner = OneshotRunner(FakeProvider([turn]))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    gen = await runner.generate("make a cube", transcript)
    transcript.close()
    assert gen.script is None
    assert gen.errors and "code block" in gen.errors[0]


async def test_generate_truncated_completion_reports_length_not_missing_block(tmp_path):
    # The model hit max_tokens mid-script, so the closing fence never arrived —
    # the honest diagnosis is truncation, not "no code block".
    turn = ModelTurn(text="```python\nimport bpy\n# script cut off before the",
                     tool_calls=[], finish_reason="length")
    runner = OneshotRunner(FakeProvider([turn]))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    gen = await runner.generate("make a cube", transcript)
    transcript.close()
    assert gen.script is None
    assert gen.errors
    assert "truncated at max tokens" in gen.errors[0]
    assert "finish_reason=length" in gen.errors[0]


async def test_generate_passes_no_tools(tmp_path):
    captured = {}

    class SpyProvider:
        async def chat(self, messages, tools):
            captured["tools"] = tools
            return ModelTurn(text="```python\npass\n```", tool_calls=[])

    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    await OneshotRunner(SpyProvider()).generate("p", transcript)
    transcript.close()
    assert captured["tools"] == []


def test_compat_rewrites_legacy_eevee_next_enum():
    script = "scene.render.engine='BLENDER_EEVEE_NEXT'\nx = 1"
    rewritten, applied = apply_compat_rewrites(script)
    assert rewritten == "scene.render.engine='BLENDER_EEVEE'\nx = 1"
    assert applied == ["BLENDER_EEVEE_NEXT -> BLENDER_EEVEE"]


def test_compat_rewrites_clean_script_untouched():
    script = "scene.render.engine = 'CYCLES'"
    rewritten, applied = apply_compat_rewrites(script)
    assert rewritten == script
    assert applied == []


@pytest.mark.parametrize('look', ['Punchy', 'High Contrast', 'Medium High Contrast'])
@pytest.mark.parametrize('transform', ['AgX', 'Filmic'])
def test_compat_look_respects_active_transform(look, transform):
    scene = SimpleNamespace(view_settings=SimpleNamespace(view_transform=transform))
    script = f"scene.view_settings.look = {look!r}\nfinished = True"
    rewritten, applied = apply_compat_rewrites(script)
    scope = {'scene': scene}
    exec(rewritten, scope)
    assert scene.view_settings.look == ('AgX - ' + look if transform == 'AgX' else look)
    assert scope['finished'] is True
    assert len(applied) == 1


def test_compat_preserves_unrelated_strings_comments_and_unicode():
    script = ('title = "café BLENDER_EEVEE_NEXT Punchy"\n'
              '# BLENDER_EEVEE_NEXT\n'
              'scene.view_settings.look = "Punchy"\n')
    rewritten, _ = apply_compat_rewrites(script)
    assert rewritten.splitlines()[:2] == script.splitlines()[:2]
    assert len(rewritten.splitlines()) == len(script.splitlines())


@pytest.mark.parametrize('path', ['/tmp/scene.blend', '/mnt/data/output.blend'])
def test_compat_defers_foreign_save_and_continues(path):
    script = f"bpy.ops.wm.save_as_mainfile(filepath={path!r})\nfinished = True"
    rewritten, applied = apply_compat_rewrites(script)
    scope = {}
    exec(rewritten, scope)  # No bpy required: the standalone save is deferred.
    assert scope['finished'] is True
    assert len(applied) == 1


@pytest.mark.parametrize('script', [
    'bpy.ops.wm.save_as_mainfile(filepath="C:/work/scene.blend")',
    'result = bpy.ops.wm.save_as_mainfile(filepath="/tmp/scene.blend")',
    'bpy.ops.wm.save_as_mainfile(filepath=destination)',
    'scene.view_settings.look = "AgX - Punchy"',
    'scene.view_settings.look = "Unknown Look"',
    'title = "BLENDER_EEVEE_NEXT"',
    'scene.view_settings.look = "Punchy"\nthis is invalid python!',
])
def test_compat_leaves_unsupported_cases_untouched(script):
    assert apply_compat_rewrites(script) == (script, [])


def test_compat_multiline_save_preserves_traceback_lines():
    script = 'if True:\n    bpy.ops.wm.save_as_mainfile(\n        filepath="/tmp/scene.blend"\n    )\nfinished = True\n'
    rewritten, _ = apply_compat_rewrites(script)
    scope = {}
    exec(rewritten, scope)
    assert scope['finished'] is True
    assert rewritten.splitlines().index('finished = True') == 4


async def test_generate_applies_compat_rewrites_and_records_event(tmp_path):
    text = "```python\nbpy.context.scene.render.engine = 'BLENDER_EEVEE_NEXT'\n```"
    turn = ModelTurn(text=text, tool_calls=[])
    runner = OneshotRunner(FakeProvider([turn]))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    gen = await runner.generate("make a cube", transcript)
    transcript.close()
    assert gen.script == "bpy.context.scene.render.engine = 'BLENDER_EEVEE'"
    assert gen.compat_rewrites == ["BLENDER_EEVEE_NEXT -> BLENDER_EEVEE"]
    assert gen.errors == []
    events = [json.loads(line)
              for line in (tmp_path / "t.jsonl").read_text("utf-8").splitlines()]
    rewrite = next(e for e in events if e["type"] == "compat_rewrite")
    assert rewrite["rewrites"] == ["BLENDER_EEVEE_NEXT -> BLENDER_EEVEE"]


async def test_generate_clean_script_emits_no_rewrite_event(tmp_path):
    turn = ModelTurn(text="```python\nimport bpy\n```", tool_calls=[])
    runner = OneshotRunner(FakeProvider([turn]))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    gen = await runner.generate("make a cube", transcript)
    transcript.close()
    assert gen.script == "import bpy"
    assert gen.compat_rewrites == []
    body = (tmp_path / "t.jsonl").read_text("utf-8")
    assert "compat_rewrite" not in body


def test_oneshot_harness_prompt_version_is_v4():
    from blenderbench.runners.oneshot import HARNESS_PROMPT_VERSION

    assert HARNESS_PROMPT_VERSION == "oneshot-v5"


def test_oneshot_system_prompt_v4_is_3d_first_and_feature_neutral():
    lowered = SYSTEM_PROMPT.lower()
    assert "three-dimensional scene" in lowered
    assert "side by side" in lowered
    assert "360° camera orbit" in SYSTEM_PROMPT
    assert "glb" not in lowered
    assert "gltf" not in lowered
    assert "particles" not in lowered
    assert "hair" not in lowered
    assert "done" not in lowered
    assert "tool" not in lowered
    assert "you get one attempt" in lowered
    assert SYSTEM_PROMPT.rstrip().endswith(
        "fenced Python code block containing the complete script and nothing else.")
    assert "1536x1536" in lowered
    assert "cpu fallback" in lowered


def test_oneshot_system_prompt_v4_matches_canonical_text():
    expected = (
        "You are writing a single Python script for Blender 5.1 using the bpy API. "
        "The scene starts empty. Your script must build everything the user's "
        "prompt asks for.\n\n"
        "You are building a real three-dimensional scene, and evaluators judge the "
        "whole scene and your final render side by side — a benchmark-generated "
        "360° camera orbit rendered in Cycles from your saved scene appears next "
        "to your presentation render, so forms that only "
        "read correctly from one angle will show. Build genuine 3D first, then "
        "present it well: before you finish, set up a camera and lighting to frame "
        "a single, well-composed presentation image of your result — a good scene "
        "that happens to have a well-placed camera and lights. The final benchmark "
        "capture overrides the scene render settings and renders in Cycles at "
        "1536x1536, 64 samples, with denoising and GPU acceleration (CPU fallback). "
        "Preview and validate materials, lighting, color management, and "
        "composition in Cycles; do not rely on EEVEE-only effects. Use whatever "
        "Blender features best serve the result."
        "\n\n"
        "The harness saves scene.blend and renders after your script returns; do "
        "not call save_as_mainfile or render yourself, and do not assume /tmp or "
        "/mnt/data exists. With the AgX view transform use exact look names such "
        "as 'AgX - Punchy' or 'AgX - Medium High Contrast'. Check that optional "
        "properties and node inputs exist before assigning them; an unsupported "
        "presentation setting must not prevent the scene from being built.\n\n"
        "You get one attempt: the script runs once, headless, with no feedback and "
        "no chance to iterate, so write robust code. Reply with exactly one fenced "
        "Python code block containing the complete script and nothing else."
    )
    assert SYSTEM_PROMPT == expected
