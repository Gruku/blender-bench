# User intent: lock the skip/force/manifest behavior of the GLB optimizer so reruns stay cheap and never touch raw GLBs.
import json
from types import SimpleNamespace

from blenderbench.glb_optimize import MANIFEST_NAME, discover_runs, optimize_run


def _tool(tmp_path):
    tool = tmp_path / "tool"
    (tool / "node_modules").mkdir(parents=True)
    return tool


class FakeNode:
    def __init__(self, fail=False):
        self.calls = []
        self.fail = fail

    def __call__(self, cmd, **kw):
        out = cmd[cmd.index("--out") + 1]
        self.calls.append((cmd[cmd.index("--kind") + 1], out))
        if self.fail:
            return SimpleNamespace(returncode=1, stdout="", stderr="boom")
        with open(out, "wb") as handle:
            handle.write(b"x" * 10)
        return SimpleNamespace(returncode=0, stdout="{}", stderr="")


def _run(tmp_path, preview=True):
    run = tmp_path / "runs" / "t__m__r1__now"
    run.mkdir(parents=True)
    (run / "scene.glb").write_bytes(b"raw")
    if preview:
        (run / "scene.preview.glb").write_bytes(b"prev")
    return run


def test_writes_companions_and_manifest_without_touching_raw(tmp_path):
    run, node = _run(tmp_path), FakeNode()
    res = optimize_run(run, node_exe="node", tool_dir=_tool(tmp_path), runner=node)
    assert res.status == "optimized"
    assert [c[0] for c in node.calls] == ["web", "web", "proxy"]
    assert (run / "scene.proxy.glb").is_file() and (run / "scene.preview.web.glb").is_file()
    assert (run / "scene.glb").read_bytes() == b"raw"
    m = json.loads((run / MANIFEST_NAME).read_text())
    assert m["outputs"]["scene.proxy.glb"]["source"] == "scene.glb"  # the proxy is of the RAW export; a legacy bake only gets its web companion
    assert m["outputs"]["scene.web.glb"]["source_bytes"] == 3


def test_proxy_falls_back_to_scene_glb(tmp_path):
    run, node = _run(tmp_path, preview=False), FakeNode()
    optimize_run(run, node_exe="node", tool_dir=_tool(tmp_path), runner=node)
    m = json.loads((run / MANIFEST_NAME).read_text())
    assert m["outputs"]["scene.proxy.glb"]["source"] == "scene.glb"
    assert not (run / "scene.preview.web.glb").exists()


def test_second_run_skips_and_force_redoes(tmp_path):
    run, tool = _run(tmp_path), _tool(tmp_path)
    optimize_run(run, node_exe="node", tool_dir=tool, runner=FakeNode())
    node = FakeNode()
    assert optimize_run(run, node_exe="node", tool_dir=tool, runner=node).status == "skipped"
    assert node.calls == []
    assert optimize_run(run, force=True, node_exe="node", tool_dir=tool,
                        runner=node).status == "optimized"


def test_changed_source_or_missing_output_reoptimizes(tmp_path):
    run, tool = _run(tmp_path), _tool(tmp_path)
    optimize_run(run, node_exe="node", tool_dir=tool, runner=FakeNode())
    (run / "scene.glb").write_bytes(b"new!")
    assert optimize_run(run, node_exe="node", tool_dir=tool,
                        runner=FakeNode()).status == "optimized"
    (run / "scene.proxy.glb").unlink()
    assert optimize_run(run, node_exe="node", tool_dir=tool,
                        runner=FakeNode()).status == "optimized"


def test_failure_records_error_note_not_a_valid_manifest(tmp_path):
    run = _run(tmp_path)
    res = optimize_run(run, node_exe="node", tool_dir=_tool(tmp_path),
                       runner=FakeNode(fail=True))
    assert res.status == "failed" and "boom" in res.error
    assert json.loads((run / MANIFEST_NAME).read_text())["outputs"] == {}


def test_discover_includes_archive_and_skips_glbless(tmp_path):
    run = _run(tmp_path)
    arch = run.parent / "_archive" / "a__m__r1__x"
    arch.mkdir(parents=True)
    (arch / "scene.glb").write_bytes(b"r")
    (run.parent / "empty").mkdir()
    assert {p.name for p in discover_runs(run.parent)} == {run.name, arch.name}


def test_failure_is_recorded_in_manifest_and_retried(tmp_path):
    run = _run(tmp_path)
    tool = _tool(tmp_path)
    res = optimize_run(run, node_exe="node", tool_dir=tool, runner=FakeNode(fail=True))
    assert res.status == "failed"
    note = json.loads((run / MANIFEST_NAME).read_text())
    assert "boom" in note["error"]
    assert optimize_run(run, node_exe="node", tool_dir=tool,
                        runner=FakeNode()).status == "optimized"


def test_safe_wrapper_never_raises(tmp_path):
    from blenderbench.glb_optimize import optimize_run_safe

    def explode(*a, **k):
        raise OSError("disk gone")

    res = optimize_run_safe(_run(tmp_path), node_exe="node", tool_dir=_tool(tmp_path),
                            runner=explode)
    assert res.status == "failed" and "disk gone" in res.error


def test_pipeline_metrics_never_raise(tmp_path):
    from blenderbench.protocol import _glb_optimize_metrics

    def boom(_run):
        raise RuntimeError("nope")

    assert _glb_optimize_metrics(tmp_path, boom) == {
        "status": "failed", "error": "RuntimeError: nope"}
    ok = SimpleNamespace(status="optimized", outputs={"scene.proxy.glb": 5}, error=None)
    assert _glb_optimize_metrics(tmp_path, lambda _r: ok) == {
        "status": "optimized", "outputs": {"scene.proxy.glb": 5}}


def _done(tmp_path):
    run, tool = _run(tmp_path), _tool(tmp_path)
    optimize_run(run, node_exe="node", tool_dir=tool, runner=FakeNode())
    return run, tool


def test_invalidate_removes_companions_and_manifest(tmp_path):
    from blenderbench.glb_optimize import invalidate_companions

    run, _ = _done(tmp_path)
    invalidate_companions(run)
    assert not [p.name for p in run.iterdir() if "web" in p.name or "proxy" in p.name
                or p.name == MANIFEST_NAME]
    assert (run / "scene.glb").read_bytes() == b"raw"


def test_rerender_install_invalidates_companions(tmp_path):
    from blenderbench.rerender import _install_capture

    run, _ = _done(tmp_path)
    stage = tmp_path / "stage"
    stage.mkdir()
    (stage / "scene.glb").write_bytes(b"fresh")
    _install_capture(run, stage, None, {}, None)
    assert (run / "scene.glb").read_bytes() == b"fresh"
    assert not (run / "scene.web.glb").exists() and not (run / MANIFEST_NAME).exists()


def test_rebuild_clears_orphans_and_failure_leaves_nothing(tmp_path):
    run, tool = _done(tmp_path)
    (run / "scene.preview.glb").unlink()  # preview gone: its web companion is an orphan
    (run / "scene.glb").write_bytes(b"changed!")
    res = optimize_run(run, node_exe="node", tool_dir=tool, runner=FakeNode(fail=True))
    assert res.status == "failed"
    assert not (run / "scene.preview.web.glb").exists()
    assert not (run / "scene.web.glb").exists() and not (run / "scene.proxy.glb").exists()


def test_budget_exhausted_fails_without_running_node(tmp_path):
    run, node = _run(tmp_path), FakeNode()
    res = optimize_run(run, node_exe="node", tool_dir=_tool(tmp_path), runner=node,
                       budget_s=0)
    assert res.status == "failed" and "budget" in res.error and node.calls == []


def test_each_job_timeout_is_capped_by_remaining_budget(tmp_path):
    seen = []

    def runner(cmd, **kw):
        seen.append(kw["timeout"])
        return FakeNode()(cmd, **kw)

    optimize_run(_run(tmp_path), node_exe="node", tool_dir=_tool(tmp_path), runner=runner,
                 budget_s=50, timeout_s=1800)
    assert seen and all(t <= 50 for t in seen)


def test_valid_companions_rejects_stale_or_errored(tmp_path):
    from blenderbench.glb_optimize import valid_companions

    run, _ = _done(tmp_path)
    assert set(valid_companions(run)) == {"scene.web.glb", "scene.preview.web.glb",
                                          "scene.proxy.glb"}
    (run / "scene.glb").write_bytes(b"different size")
    assert "scene.web.glb" not in valid_companions(run)
    (run / MANIFEST_NAME).write_text(json.dumps({"tool": "glb-optimize/1", "error": "x",
                                                  "outputs": {}}))
    assert valid_companions(run) == []


def test_metrics_written_before_optimizer_and_patched_after(tmp_path):
    import asyncio

    from blenderbench.protocol import _optimize_after_metrics

    run = _run(tmp_path)
    (run / "metrics.json").write_text(json.dumps({"status": "ok", "capture": {}}))
    seen = {}

    def optimizer(path):
        seen["metrics_on_disk"] = json.loads((path / "metrics.json").read_text())
        return SimpleNamespace(status="optimized", outputs={"scene.proxy.glb": 5}, error=None)

    asyncio.run(_optimize_after_metrics(run, "ok", optimizer))
    assert "glb_optimize" not in seen["metrics_on_disk"]["capture"]
    final = json.loads((run / "metrics.json").read_text())
    assert final["status"] == "ok"
    assert final["capture"]["glb_optimize"]["status"] == "optimized"
    assert not (run / "metrics.json.glb-tmp").exists()


def test_optimizer_skipped_for_non_salvageable_status(tmp_path):
    import asyncio

    from blenderbench.protocol import _optimize_after_metrics

    run = _run(tmp_path)
    (run / "metrics.json").write_text(json.dumps({"status": "crash"}))
    calls = []
    asyncio.run(_optimize_after_metrics(run, "crash", lambda p: calls.append(p)))
    assert calls == []


def test_error_summary_skips_node_banner():
    from blenderbench.glb_optimize import _error_summary

    text = chr(10).join(["file.js:5", "  throw x;", "  ^", "Error: Assertion failed",
                      "    at assert (x.js:1)", "", "Node.js v22.14.0"])
    assert _error_summary(text) == "Error: Assertion failed"
    assert _error_summary("Node.js v22.14.0") == "node failed with no output"


def test_timeout_path_records_failure_and_clears(tmp_path):
    import subprocess

    def runner(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, kw["timeout"])

    run = _run(tmp_path)
    res = optimize_run(run, node_exe="node", tool_dir=_tool(tmp_path), runner=runner)
    assert res.status == "failed" and "timed out" in res.error
    assert not (run / "scene.web.glb").exists()


def test_missing_node_fails_cleanly(tmp_path, monkeypatch):
    import blenderbench.glb_optimize as mod

    monkeypatch.setattr(mod, "find_node", lambda: None)
    run = _run(tmp_path)
    res = optimize_run(run, tool_dir=_tool(tmp_path), runner=FakeNode())
    assert res.status == "failed" and "node not found" in res.error
    assert json.loads((run / MANIFEST_NAME).read_text())["outputs"] == {}


def test_stale_tmp_outputs_are_deleted_and_over_budget_recorded(tmp_path):
    run = _run(tmp_path)
    (run / "scene.web.glb.tmp").write_bytes(b"half")

    def runner(cmd, **kw):
        res = FakeNode()(cmd, **kw)
        if "proxy" in cmd:
            res.stdout = json.dumps({"overBudget": True})
        return res

    optimize_run(run, node_exe="node", tool_dir=_tool(tmp_path), runner=runner)
    assert not (run / "scene.web.glb.tmp").exists()
    m = json.loads((run / MANIFEST_NAME).read_text())
    assert m["outputs"]["scene.proxy.glb"]["over_budget"] is True
    assert "over_budget" not in m["outputs"]["scene.web.glb"]
