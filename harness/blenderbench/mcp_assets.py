"""Fetch Blender Lab MCP locally. No archives are needed in source distributions."""
import hashlib
import os
import subprocess
import zipfile
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1] / "vendor" / "blender_mcp_official"
BASE = "https://projects.blender.org/lab/blender_mcp/releases/download/v1.0.0/"
HASHES = {
    "mcp-1.0.0.zip": "838c3449f01015c861290658ae67f122f0846f7882f60a5dfda0ef7e6a9b8403",
    "blender-1.0.0.mcpb": "93b070b1df82f57b1e7678b88b6bae28d06f105cd23ff6a4e0cc5f538bee2450",
}


def verify_assets(*, fetch=False):
    for name, digest in HASHES.items():
        path = ROOT / name
        if path.exists() and hashlib.sha256(path.read_bytes()).hexdigest() == digest:
            continue
        if not fetch:
            raise ValueError(f"{name} missing or corrupt")
        with urlopen(BASE + name, timeout=60) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"SHA-256 mismatch for {name}")
        ROOT.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=ROOT, delete=False) as tmp:
            tmp.write(data)
        Path(tmp.name).replace(path)


SERVER = ROOT.parent / "server"
BRIDGE = SERVER / ".venv" / ("Scripts/blender-mcp.exe" if os.name == "nt" else "bin/blender-mcp")


async def probe(command):
    from .mcp_client import BlenderSession
    async with BlenderSession(command) as session:
        return session.server_version


if __name__ == "__main__":
    import asyncio

    verify_assets(fetch=True)
    with zipfile.ZipFile(ROOT / "blender-1.0.0.mcpb") as bundle:
        bundle.extractall(SERVER)
    subprocess.run(
        ["uv", "sync", "--project", str(SERVER), "--frozen", "--python", "3.11"],
        check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    print("MCP handshake succeeded:", asyncio.run(probe([str(BRIDGE)])))
