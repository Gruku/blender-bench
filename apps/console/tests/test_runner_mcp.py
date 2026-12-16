"""Exact-release health checks for the portable Blender Lab MCP runtime."""
import base64
import hashlib
import shutil
import zipfile
from pathlib import Path

from console.runner_mcp import inspect_official_mcp


ROOT = Path(__file__).resolve().parents[3]
SOURCE_VENDOR = ROOT / "harness" / "vendor" / "blender_mcp_official"


def test_official_mcp_health_rejects_mutated_runtime_and_bridge(tmp_path, monkeypatch):
    vendor = tmp_path / "harness" / "vendor" / "blender_mcp_official"
    vendor.mkdir(parents=True)
    addon_bundle = vendor / "mcp-1.0.0.zip"
    server_bundle = vendor / "blender-1.0.0.mcpb"
    shutil.copy2(SOURCE_VENDOR / addon_bundle.name, addon_bundle)
    shutil.copy2(SOURCE_VENDOR / server_bundle.name, server_bundle)

    runtime = tmp_path / ".runner" / "blender-mcp-v1.0.0"
    addon_root = runtime / "addon"
    server_root = runtime / "server"
    with zipfile.ZipFile(addon_bundle) as archive:
        archive.extractall(addon_root)
    with zipfile.ZipFile(server_bundle) as archive:
        archive.extractall(server_root)
    bootstrap = tmp_path / "harness" / "blenderbench" / "blender" / "bootstrap.py"
    bootstrap.parent.mkdir(parents=True)
    bootstrap.write_text("# official bootstrap fixture\n", encoding="utf-8")

    bridge = server_root / ".venv" / "Scripts" / "blender-mcp.exe"
    bridge.parent.mkdir(parents=True)
    bridge.write_bytes(b"official bridge fixture")
    dist_info = (
        server_root / ".venv" / "Lib" / "site-packages"
        / "blender_mcp-1.0.0.dist-info"
    )
    dist_info.mkdir(parents=True)
    metadata = dist_info / "METADATA"
    metadata.write_text(
        "Metadata-Version: 2.4\nName: blender-mcp\nVersion: 1.0.0\n",
        encoding="utf-8",
    )
    direct_url = dist_info / "direct_url.json"
    direct_url.write_text(
        '{"url": "' + server_root.resolve().as_uri() + '", "dir_info": {"editable": true}}',
        encoding="utf-8",
    )
    pth = dist_info.parent / "__editable__.blender_mcp-1.0.0.pth"
    pth.write_text(
        "import __editable___blender_mcp_1_0_0_finder; "
        "__editable___blender_mcp_1_0_0_finder.install()\n",
        encoding="utf-8",
    )
    finder = dist_info.parent / "__editable___blender_mcp_1_0_0_finder.py"
    finder.write_text(
        f"MAPPING: dict[str, str] = {{'blmcp': {str(server_root / 'blmcp')!r}}}\n"
        "def install():\n    pass\n",
        encoding="utf-8",
    )

    def record_line(relative: str, path: Path) -> str:
        digest = base64.urlsafe_b64encode(
            hashlib.sha256(path.read_bytes()).digest()
        ).decode().rstrip("=")
        return f"{relative},sha256={digest},{path.stat().st_size}"

    records = [
        record_line("../../Scripts/blender-mcp.exe", bridge),
        record_line("__editable__.blender_mcp-1.0.0.pth", pth),
        record_line("__editable___blender_mcp_1_0_0_finder.py", finder),
        record_line("blender_mcp-1.0.0.dist-info/METADATA", metadata),
        record_line("blender_mcp-1.0.0.dist-info/direct_url.json", direct_url),
        "blender_mcp-1.0.0.dist-info/RECORD,,",
    ]
    (dist_info / "RECORD").write_text("\n".join(records) + "\n", encoding="utf-8")
    monkeypatch.setenv("BENCH_MCP_ADDON_DIR", str(addon_root))
    monkeypatch.setenv("BENCH_MCP_BRIDGE_VERSION", "1.0.0")

    health = inspect_official_mcp(tmp_path, [str(bridge)])
    assert health["ready"] is True
    assert health["addon"]["verified"] is True
    assert health["bridge"]["verified"] is True
    assert health["server_bundle"]["verified"] is True

    (addon_root / "__init__.py").write_text("tampered", encoding="utf-8")
    assert inspect_official_mcp(tmp_path, [str(bridge)])["ready"] is False

    with zipfile.ZipFile(addon_bundle) as archive:
        (addon_root / "__init__.py").write_bytes(archive.read("__init__.py"))
    injected = server_root / "blmcp" / "tools" / "injected.py"
    injected.write_text("raise RuntimeError('injected')\n", encoding="utf-8")
    assert inspect_official_mcp(tmp_path, [str(bridge)])["server_bundle"]["verified"] is False
    injected.unlink()

    bridge.write_bytes(b"tampered bridge")
    assert inspect_official_mcp(tmp_path, [str(bridge)])["bridge"]["verified"] is False

    monkeypatch.delenv("BENCH_MCP_BRIDGE_VERSION")
    health = inspect_official_mcp(tmp_path, [str(bridge)])
    assert health["bridge"]["version"] is None
    assert health["ready"] is False
