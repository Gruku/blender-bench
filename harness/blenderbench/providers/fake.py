from .base import ModelTurn


class FakeProvider:
    def __init__(self, script: list[ModelTurn]):
        self._script = list(script)
        self._i = 0

    async def chat(self, messages: list[dict], tools: list[dict]) -> ModelTurn:
        assert self._i < len(self._script), "FakeProvider script exhausted"
        turn = self._script[self._i]
        self._i += 1
        return turn
