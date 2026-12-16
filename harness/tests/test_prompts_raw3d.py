from blenderbench.runners.raw3d import HARNESS_PROMPT_VERSION, SYSTEM_PROMPT


def test_version_constant():
    assert HARNESS_PROMPT_VERSION == "raw-3d-v2"


def test_prompt_states_sequential_tool_contract():
    assert "Tool calls execute one" in SYSTEM_PROMPT
    assert "against a single live Blender" in SYSTEM_PROMPT
    assert "gains no parallelism" in SYSTEM_PROMPT


def test_prompt_is_3d_only_no_presentation():
    assert "judged purely as three-dimensional work" in SYSTEM_PROMPT
    assert "There is no presentation render to" in SYSTEM_PROMPT
    assert "its own neutral" in SYSTEM_PROMPT
    assert "do not spend effort on cameras or presentation" in SYSTEM_PROMPT
    assert "GLB" not in SYSTEM_PROMPT


def test_prompt_ends_with_done_signoff():
    assert SYSTEM_PROMPT.rstrip().endswith(
        "reply with the single word DONE and no tool calls."
    )
