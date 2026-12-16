"""Real Blender Lab MCP connectivity smoke; opens GUI and spends no API tokens."""
import os
from pathlib import Path

import pytest

from blenderbench.blender.launcher import BlenderInstance
from blenderbench.config import load_config
from blenderbench.mcp_client import BlenderSession


pytestmark = pytest.mark.skipif(
    os.environ.get("BLENDERBENCH_IT") != "1",
    reason="integration test: set BLENDERBENCH_IT=1 (opens real Blender GUI)",
)
CONFIG = Path(__file__).resolve().parents[1] / "config.toml"


async def test_official_mcp_execute_and_screenshot():
    config = load_config(CONFIG)
    blender = BlenderInstance(config.blender_exe, port=9876)
    try:
        blender.launch()
        assert blender.wait_ready(config.launch_timeout_s)
        async with BlenderSession(config.mcp_command) as mcp:
            names = {
                tool["function"]["name"]
                for tool in await mcp.list_tools_openai()
            }
            assert "execute_blender_code" in names
            assert "get_screenshot_of_window_as_image" in names

            executed = await mcp.call_tool(
                "execute_blender_code",
                {
                    "code": (
                        "import bpy\n"
                        "bpy.ops.mesh.primitive_cube_add()\n"
                        "result = {'active': bpy.context.active_object.name}\n"
                    )
                },
            )
            assert executed.is_error is False
            assert "Cube" in executed.text

            screenshot = await mcp.call_tool(
                "get_screenshot_of_window_as_image", {}
            )
            assert screenshot.is_error is False
            assert screenshot.image_b64
    finally:
        assert blender.kill()
