"""User intent: the runner-side splat sync filter agrees with the web contract and the publish allowlist."""
from pathlib import Path

from blenderbench.splat_contract import PUBLISH_PATHS, SYNC_PATHS, is_syncable

ALLOWLIST = Path(__file__).resolve().parents[2] / "deploy" / "splat-publish-allowlist.txt"


def test_allowlist_file_matches_the_publish_paths():
    entries = [ln.strip() for ln in ALLOWLIST.read_text().splitlines() if ln.strip() and not ln.strip().startswith("#")]
    assert sorted(entries) == sorted(PUBLISH_PATHS)
    assert set(SYNC_PATHS) - set(PUBLISH_PATHS) == {"train.json"}


def test_syncable_admits_the_contract_and_never_model_ply_or_datasets():
    for rel in ("splat/lod/lod-meta.json", "splat/lod/0_0/meta.json", "splat/lod/0_0/means_l.webp",
                "splat/views.json", "splat/status.json", "splat/train.json", "splat/sky_equirect.png",
                "metrics.json", "renders/hero.png", "scene.glb"):
        assert is_syncable(rel), rel
    for rel in ("splat/model.ply", "splat/model.sog", "splat/dataset/images/view_0000.png",
                "splat/dataset/sparse/0/points3D.txt", "splat/lod/stray.ply", "splat/lod/../model.ply",
                "splat/lod/a/b/c.json", "splat/", "splat"):
        assert not is_syncable(rel), rel
    assert is_syncable("splatter/model.ply")
