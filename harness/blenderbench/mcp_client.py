import asyncio
import os
import tempfile
import tomllib
import zipfile
from contextlib import AsyncExitStack
from dataclasses import dataclass
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

# Exact Blender Lab extension release bootstrapped into every agentic run.
_VENDOR_ADDON = (
    Path(__file__).resolve().parents[1]
    / "vendor" / "blender_mcp_official" / "mcp-1.0.0.zip"
)
_MCP_RUNTIME_HOOK = Path(__file__).resolve().parent / "_mcp_runtime"
MCP_SOCKET_TIMEOUT_S = 3600
# The handshake with a healthy server takes well under a second; a server that
# never answers (stuck importing, wrong binary) must not hold a run forever.
MCP_INIT_TIMEOUT_S = 60.0
STDERR_TAIL_CHARS = 2000


class McpStartupError(Exception):
    """The MCP server process failed to start or to complete its handshake.

    This is an environment fault of the machine running the benchmark, not a
    Blender or model failure: no model call has been made when it is raised.
    `stderr_tail` is the end of what the server wrote to stderr.
    """

    def __init__(self, headline: str, stderr_tail: str = ""):
        self.headline = headline
        self.stderr_tail = stderr_tail
        super().__init__(f"Blender MCP server failed to start on this runner: {headline}")


def _startup_headline(stderr_tail: str, exc: BaseException) -> str:
    """One line a person can act on. A Python traceback's first line is just
    "Traceback", so its last line (the exception) is used instead."""
    lines = [ln.strip() for ln in stderr_tail.splitlines() if ln.strip()]
    if lines:
        line = lines[-1] if lines[0].startswith("Traceback") else lines[0]
        return line[:300]
    detail = str(exc) or type(exc).__name__
    return f"{type(exc).__name__}: {detail} (the server wrote nothing to stderr)"[:300]


def _mcp_server_env(port: int | None = None) -> dict[str, str]:
    """Inject a startup hook into the official server process.

    Blender Lab 1.0.0 hard-codes a five-minute addon socket timeout. Captures
    legitimately run longer, so the hook adjusts that runtime constant without
    modifying or replacing the verified official distribution.
    """
    env = os.environ.copy()
    existing = env.get("PYTHONPATH")
    env["PYTHONPATH"] = os.pathsep.join(
        [str(_MCP_RUNTIME_HOOK), *([existing] if existing else [])]
    )
    env.setdefault("BLENDERBENCH_MCP_SOCKET_TIMEOUT_S", str(MCP_SOCKET_TIMEOUT_S))
    if port is not None:
        # The official server reads its addon port from BLENDER_MCP_PORT.
        env["BLENDER_MCP_PORT"] = str(port)
    return env


def vendored_addon_version() -> str | None:
    """Version of the exact vendored Blender Lab extension archive."""
    try:
        with zipfile.ZipFile(_VENDOR_ADDON) as archive:
            manifest = tomllib.loads(
                archive.read("blender_manifest.toml").decode("utf-8")
            )
        version = manifest.get("version")
    except Exception:
        return None
    return version if isinstance(version, str) and version else None


@dataclass
class ToolResult:
    text: str
    image_b64: str | None
    is_error: bool


class BlenderSession:
    """MCP stdio client to Blender Lab MCP, bridged to the addon's localhost port
    (`port`, or the server's own default of 9876 when None)."""

    def __init__(self, command: list[str], port: int | None = None):
        self._command = command
        self._port = port
        self._stack = AsyncExitStack()
        self._session: ClientSession | None = None
        self._server_version: str | None = None
        self._errlog = None

    @property
    def server_version(self) -> str | None:
        """Version the `blender-mcp` MCP server self-reports in its initialize
        handshake (serverInfo.version), or None if it declares none. This is the
        running server process, distinct from the in-Blender addon version."""
        return self._server_version

    async def __aenter__(self) -> "BlenderSession":
        params = StdioServerParameters(command=self._command[0],
                                       args=self._command[1:],
                                       env=_mcp_server_env(self._port))
        self._errlog = tempfile.TemporaryFile(
            "w+", encoding="utf-8", errors="replace")
        try:
            read, write = await self._stack.enter_async_context(
                stdio_client(params, errlog=self._errlog))
            self._session = await self._stack.enter_async_context(
                ClientSession(read, write))
            async with asyncio.timeout(MCP_INIT_TIMEOUT_S):
                init = await self._session.initialize()
        except Exception as exc:
            # Close the stack here, in the task that opened it. Left open, the
            # orphaned stdio_client is torn down from another task and its
            # cancel scope cancels the run task's later awaits.
            await self._close_stack()
            tail = self._stderr_tail()
            self._close_errlog()
            raise McpStartupError(_startup_headline(tail, exc), tail) from exc
        except BaseException:
            await self._close_stack()
            self._close_errlog()
            raise
        try:
            version = init.serverInfo.version
            self._server_version = version or None
        except AttributeError:
            self._server_version = None
        return self

    async def __aexit__(self, *exc) -> None:
        try:
            await self._stack.aclose()
        finally:
            self._close_errlog()

    async def _close_stack(self) -> None:
        try:
            await self._stack.aclose()
        except Exception:
            pass  # the startup failure is the error worth reporting

    def _stderr_tail(self) -> str:
        if self._errlog is None:
            return ""
        try:
            self._errlog.flush()
            self._errlog.seek(0)
            return self._errlog.read()[-STDERR_TAIL_CHARS:].strip()
        except (OSError, ValueError):
            return ""

    def _close_errlog(self) -> None:
        if self._errlog is not None:
            try:
                self._errlog.close()
            except OSError:
                pass
            self._errlog = None

    async def list_tools_openai(self) -> list[dict]:
        result = await self._session.list_tools()
        return [
            {
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description or "",
                    "parameters": tool.inputSchema or {"type": "object"},
                },
            }
            for tool in result.tools
        ]

    async def call_tool(self, name: str, arguments: dict) -> ToolResult:
        result = await self._session.call_tool(name, arguments)
        texts, image = [], None
        for block in result.content:
            if block.type == "text":
                texts.append(block.text)
            elif block.type == "image":
                image = block.data  # already base64
        return ToolResult(text="\n".join(texts),
                          image_b64=image,
                          is_error=bool(result.isError))
