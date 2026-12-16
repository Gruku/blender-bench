import json

from blenderbench.migrate_modes import migrate_run_metrics, migrate_runs


def test_raw_run_maps_to_full():
    metrics = {"slug": "sonnet-5", "harness": "raw", "status": "ok"}
    out, changed = migrate_run_metrics(
        metrics, "red-ball__sonnet-5__r1__20260713-101010")
    assert changed is True
    assert out["mode"] == "full"
    assert out["slug"] == "sonnet-5"
    assert out["rep"] == 1
    assert out["harness"] == "raw"
    assert "mode" not in metrics


def test_oneshot_run_maps_to_oneshot_and_strips_slug():
    metrics = {"slug": "sonnet-5/oneshot", "harness": "oneshot"}
    out, changed = migrate_run_metrics(
        metrics, "red-ball__sonnet-5-oneshot__r2__20260713-101010")
    assert changed is True
    assert out["mode"] == "oneshot"
    assert out["slug"] == "sonnet-5"
    assert out["rep"] == 2


def test_already_migrated_is_noop():
    metrics = {"slug": "sonnet-5", "harness": "raw", "mode": "3d", "rep": 5}
    out, changed = migrate_run_metrics(
        metrics, "x__sonnet-5__r5__20260713-101010")
    assert changed is False
    assert out == metrics


def test_migrate_runs_rewrites_files_and_leaves_dir_names(tmp_path):
    root = tmp_path / "runs"
    run_id = "red-ball__sonnet-5-oneshot__r1__20260713-101010"
    run_dir = root / run_id
    run_dir.mkdir(parents=True)
    metrics_path = run_dir / "metrics.json"
    metrics_path.write_text(
        json.dumps({"slug": "sonnet-5/oneshot", "harness": "oneshot"}),
        encoding="utf-8")

    assert migrate_runs(root) == (1, 1)
    assert (root / run_id).is_dir()
    out = json.loads(metrics_path.read_text(encoding="utf-8"))
    assert out["mode"] == "oneshot"
    assert out["slug"] == "sonnet-5"
    assert migrate_runs(root) == (1, 0)


def test_migrate_runs_dry_run_writes_nothing(tmp_path):
    root = tmp_path / "runs"
    run_dir = root / "red-ball__sonnet-5__r1__20260713-101010"
    run_dir.mkdir(parents=True)
    metrics_path = run_dir / "metrics.json"
    metrics_path.write_text(
        json.dumps({"slug": "sonnet-5", "harness": "raw"}),
        encoding="utf-8")

    assert migrate_runs(root, dry_run=True) == (1, 1)
    assert "mode" not in json.loads(metrics_path.read_text(encoding="utf-8"))


def test_migrate_runs_skips_malformed_metrics(tmp_path):
    root = tmp_path / "runs"
    run_dir = root / "broken"
    run_dir.mkdir(parents=True)
    (run_dir / "metrics.json").write_text("not json", encoding="utf-8")

    assert migrate_runs(root) == (0, 0)
