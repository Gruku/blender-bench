import pytest
from blenderbench.providers.base import ModelTurn, ToolCall
from blenderbench.providers.fake import FakeProvider


async def test_fake_provider_plays_script():
    script = [
        ModelTurn(text=None, tool_calls=[ToolCall("1", "t", {})],
                  tokens_in=10, tokens_out=5, cost_usd=0.001),
        ModelTurn(text="DONE", tool_calls=[], tokens_in=8, tokens_out=2, cost_usd=0.001),
    ]
    p = FakeProvider(script)
    t1 = await p.chat([], [])
    assert t1.tool_calls[0].name == "t"
    t2 = await p.chat([], [])
    assert t2.text == "DONE"
    with pytest.raises(AssertionError):
        await p.chat([], [])
