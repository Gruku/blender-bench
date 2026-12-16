# User intent: no test may spawn the real node GLB optimizer (pipeline tests get a no-op stand-in) or
# probe real runners for their hostnames (the publish gate's redaction would otherwise reach the network).
from types import SimpleNamespace

import pytest


@pytest.fixture(autouse=True)
def _no_real_glb_optimizer(monkeypatch):
    import blenderbench.protocol as protocol

    monkeypatch.setattr(
        protocol, "optimize_run_safe",
        lambda run, **kw: SimpleNamespace(status="skipped", outputs={}, error=None))


@pytest.fixture(autouse=True)
def _no_runner_probes(monkeypatch, tmp_path):
    monkeypatch.setenv("BLENDERBENCH_REDACT_PROBE", "0")
    monkeypatch.setenv("BLENDERBENCH_REDACT_HOSTS_FILE", str(tmp_path / "redact-hosts.json"))
