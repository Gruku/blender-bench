"""Runtime-only compatibility hook for the verified Blender Lab MCP server.

Python imports ``sitecustomize`` during interpreter startup when this directory
is placed on PYTHONPATH by BlenderSession. The official 1.0.0 bridge remains
otherwise byte-for-byte untouched.
"""
import os

try:
    from blmcp.tools_helpers import connection

    connection._TIMEOUT = float(
        os.environ.get("BLENDERBENCH_MCP_SOCKET_TIMEOUT_S", "3600")
    )
except (ImportError, TypeError, ValueError):
    # This PYTHONPATH may be inherited by helper Python processes that do not
    # host Blender MCP. They should start normally and simply ignore the hook.
    pass
