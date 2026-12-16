"""Contracts for the portable runner entrypoint."""
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import zipfile
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[3]
SETUP = ROOT / "scripts" / "setup-and-start-runner.ps1"
TOOLS_SCRIPT = ROOT / "scripts" / "install-runner-tools.ps1"
# Ports something real on this PC may listen on: setup kills whatever listens on the ports it is given, so a
# test must never hand it one of these. 8765/8767 are the console defaults; 47651 is bench-runner's
# single-instance port (a run on it killed the open runner window) and 47661 the station's.
RESERVED_PORTS = {8765, 8767, 47651, 47652, 47661}


def _free_ports(count=2):
    """Distinct ports nothing listens on right now: bound to port 0 together (so the OS picks different
    ones), read back, released."""
    while True:
        socks = [socket.socket(socket.AF_INET, socket.SOCK_STREAM) for _ in range(count)]
        try:
            for s in socks:
                s.bind(("0.0.0.0", 0))
            ports = [s.getsockname()[1] for s in socks]
        finally:
            for s in socks:
                s.close()
        if not RESERVED_PORTS.intersection(ports):
            return ports


def test_setup_runs_never_get_a_port_something_real_listens_on():
    text = Path(__file__).read_text(encoding="utf-8")
    # No setup run in this file is handed a fixed port; each gets _free_ports().
    assert not re.search(r"-(Tls)?Port \d", text)
    for port in _free_ports(4):
        assert 1024 <= port <= 65535 and port not in RESERVED_PORTS


def test_runner_starts_without_prompting_for_openrouter_key():
    text = SETUP.read_text(encoding="utf-8")

    assert 'Read-Host "OpenRouter API key' not in text
    assert "OPENROUTER_API_KEY" in text
    assert "configure it from Eval Lab" in text
    assert "[string]$OpenRouterApiKey" not in text
    assert "WriteAllText($SecretPath" not in text


def test_runner_loads_anthropic_key_only_from_its_dpapi_blob():
    text = SETUP.read_text(encoding="utf-8")

    # Same contract as OpenRouter: never prompted, never a plaintext argument,
    # never written by the script; only decrypted from the web-written blob.
    assert 'Read-Host "Anthropic' not in text
    assert "[string]$AnthropicApiKey" not in text
    assert "WriteAllText($AnthropicSecretPath" not in text
    assert '"anthropic-key.dpapi"' in text
    # The panel key lands in the bench-only variable, which the harness
    # prefers, and a stray inherited ANTHROPIC_API_KEY is dropped.
    assert "$env:BLENDERBENCH_ANTHROPIC_API_KEY = $AnthropicApiKey" in text
    assert "Remove-Item Env:BLENDERBENCH_ANTHROPIC_API_KEY" in text
    assert "$env:ANTHROPIC_API_KEY =" not in text
    assert "Remove-Item Env:ANTHROPIC_API_KEY" in text
    # -ResetCredentials clears every provider blob, not just OpenRouter's.
    assert "$SecretPath, $AnthropicSecretPath, $OpenAISecretPath, $GoogleSecretPath" in text


def test_runner_loads_openai_key_only_from_its_dpapi_blob():
    text = SETUP.read_text(encoding="utf-8")

    # Same contract as the other routes: never prompted, never a plaintext
    # argument, never written by the script; only decrypted from the blob the
    # runner's /api/settings/openai endpoint wrote.
    assert 'Read-Host "OpenAI' not in text
    assert "[string]$OpenAIApiKey" not in text
    assert "WriteAllText($OpenAISecretPath" not in text
    assert '"openai-key.dpapi"' in text
    # The panel key lands in the bench-only variable, which the harness
    # prefers, and a stray inherited OPENAI_API_KEY is dropped.
    assert "$env:BLENDERBENCH_OPENAI_API_KEY = $OpenAIApiKey" in text
    assert "Remove-Item Env:BLENDERBENCH_OPENAI_API_KEY" in text
    assert "$env:OPENAI_API_KEY =" not in text
    assert "Remove-Item Env:OPENAI_API_KEY" in text


def test_runner_uses_locked_python311_mcp_bridge():
    text = SETUP.read_text(encoding="utf-8")

    assert "sync --frozen --python 3.11 --managed-python" in text
    assert "blender-1.0.0.mcpb" in text
    assert "mcp-1.0.0.zip" in text
    assert "sync --project" in text
    assert ".venv\\Scripts\\blender-mcp.exe" in text
    assert "mcp_command" in text
    assert 'BENCH_MCP_BRIDGE_VERSION = "1.0.0"' in text
    assert "blender-mcp==1.6.4" not in text
    assert ".blender-mcp-v1.0.0.staging-$PID" in text
    assert '$serverMetadata.author.name -ne "Blender Lab"' in text


def _runner_tree(tmp_path):
    """A minimal extracted runner package around a copy of the setup script, with a fake uv
    and a stub blender.exe. Returns run_setup(**env) -> CompletedProcess."""
    shutil.copy2(SETUP, tmp_path / SETUP.name)
    shutil.copy2(TOOLS_SCRIPT, tmp_path / TOOLS_SCRIPT.name)
    (tmp_path / "apps" / "console").mkdir(parents=True)
    (tmp_path / "tasks").mkdir()
    (tmp_path / "harness" / "blenderbench" / "blender").mkdir(parents=True)
    (tmp_path / "harness" / "config.toml").write_text("blender_exe = \"\"\n")
    (tmp_path / "harness" / "blenderbench" / "blender" / "bootstrap.py").write_text("# fixture\n")
    source_vendor = ROOT / "harness" / "vendor" / "blender_mcp_official"
    vendor = tmp_path / "harness" / "vendor" / "blender_mcp_official"
    vendor.mkdir(parents=True)
    for name in ("mcp-1.0.0.zip", "blender-1.0.0.mcpb"):
        shutil.copy2(source_vendor / name, vendor / name)
    blender = tmp_path / "blender.exe"
    blender.write_bytes(b"fixture")
    fake_uv = tmp_path / "fake-uv.ps1"
    fake_uv.write_text(
        """\
$project = $null
for ($index = 0; $index -lt $args.Count; $index++) {
    if ($args[$index] -eq "--project") { $project = $args[$index + 1] }
}
if ($project) {
    if ($env:FAKE_UV_FAIL_MCP -eq "1") { exit 23 }
    $bridge = Join-Path $project ".venv\\Scripts\\blender-mcp.exe"
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $bridge) | Out-Null
    [System.IO.File]::WriteAllText($bridge, "fake official bridge")
}
exit 0
""",
        encoding="utf-8",
    )

    shell = shutil.which("pwsh.exe") or shutil.which("powershell.exe")
    assert shell is not None

    def run_setup(*extra_args, fail_mcp=False, **extra_env):
        script = str(tmp_path / SETUP.name).replace("'", "''")
        blender_arg = str(blender).replace("'", "''")
        env = os.environ.copy()
        env["BENCH_RUNNER_UV"] = str(fake_uv)
        # The stub blender.exe cannot answer --version; satisfy the 5.1 gate.
        env["BENCH_RUNNER_BLENDER_VERSION_OVERRIDE"] = "5.1.0"
        env.pop("BENCH_RUNNER_TOOL_CACHE", None)
        if fail_mcp:
            env["FAKE_UV_FAIL_MCP"] = "1"
        else:
            env.pop("FAKE_UV_FAIL_MCP", None)
        env.update(extra_env)
        # Fresh free ports for every run: setup frees its ports by killing their holders, so fixed ones
        # can hit a console, the runner window or a station that happens to listen there.
        port, tls_port = _free_ports()
        return subprocess.run(
            [shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
             f"& '{script}' -BlenderExe '{blender_arg}' -SkipFirewall -Port {port} -TlsPort {tls_port} "
             + " ".join(extra_args)],
            env=env,
            capture_output=True,
            text=True,
            check=False,
            # Each run extracts the real ~4,500-file MCP bundles into the fixture runtime (the fake uv leaves it
            # without a venv python, so every run reinstalls); on a PC busy with an eval that alone took most
            # of the old 60 s.
            timeout=180,
        )

    return run_setup


@pytest.mark.skipif(os.name != "nt", reason="Windows runner script")
def test_runner_repairs_partial_official_mcp_extraction_before_machine_setup(tmp_path):
    """A rerun repairs source, and sync failure restores the working runtime."""
    run_setup = _runner_tree(tmp_path)
    vendor = tmp_path / "harness" / "vendor" / "blender_mcp_official"

    first = run_setup()
    assert first.returncode == 0, first.stderr
    runtime = tmp_path / ".runner" / "blender-mcp-v1.0.0"
    addon_init = runtime / "addon" / "__init__.py"
    server_manifest = runtime / "server" / "manifest.json"
    assert addon_init.is_file()
    assert server_manifest.is_file()

    addon_init.write_text("tampered", encoding="utf-8")
    server_manifest.unlink()
    second = run_setup()
    assert second.returncode == 0, second.stderr
    with zipfile.ZipFile(vendor / "mcp-1.0.0.zip") as archive:
        assert addon_init.read_bytes() == archive.read("__init__.py")
    assert server_manifest.is_file()

    bridge = runtime / "server" / ".venv" / "Scripts" / "blender-mcp.exe"
    bridge.write_bytes(b"previous working bridge")
    marker = runtime / "previous-runtime.marker"
    marker.write_text("keep", encoding="utf-8")
    failed = run_setup(fail_mcp=True)
    assert failed.returncode != 0
    assert "previous working runtime was restored" in (failed.stdout + failed.stderr)
    assert marker.read_text(encoding="utf-8") == "keep"
    assert bridge.read_bytes() == b"previous working bridge"


@pytest.mark.skipif(os.name != "nt", reason="Windows runner script")
def test_mcp_runtime_is_never_left_half_moved(tmp_path):
    """The setup script's runtime swap against temp folders, under Windows PowerShell 5.1 (what runners run):
    no reinstall while in use, a locked file leaves the old runtime whole, a split is merged back."""
    shell = shutil.which("powershell.exe")
    assert shell is not None
    env = os.environ.copy()
    # A pwsh parent's module path hides 5.1's own modules (Get-FileHash).
    env["PSModulePath"] = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "system32", "WindowsPowerShell", "v1.0", "Modules")
    result = subprocess.run(
        [shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
         str(ROOT / "scripts" / "tests" / "test-mcp-runtime-install.ps1"), "-WorkDir", str(tmp_path)],
        env=env, capture_output=True, text=True, check=False, timeout=300,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "all MCP runtime install tests passed" in result.stdout


@pytest.mark.skipif(os.name != "nt", reason="Windows station script")
def test_station_config_script_fills_only_the_splat_work_dir_gap():
    shell = shutil.which("powershell.exe")
    assert shell is not None
    env = os.environ.copy()
    env.pop("PSMODULEPATH", None)  # os.environ upper-cases keys on Windows; a pwsh parent's path hides 5.1's modules
    result = subprocess.run(
        [shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
         str(ROOT / "scripts" / "tests" / "test-ensure-station-config.ps1")],
        env=env, capture_output=True, text=True, check=False, timeout=120,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "all station config tests passed" in result.stdout


def test_setup_script_is_ascii_for_windows_powershell():
    # Windows PowerShell 5.1 reads a BOM-less script as the ANSI code page.
    for path in (SETUP, TOOLS_SCRIPT, ROOT / "scripts" / "ensure-station-config.ps1", ROOT / "scripts" / "install-station.ps1",
                 ROOT / "scripts" / "tests" / "test-ensure-station-config.ps1",
                 ROOT / "scripts" / "tests" / "test-mcp-runtime-install.ps1"):
        assert path.read_bytes().isascii(), path


# --- Remote control plane (Scheduled-Task-as-SSH-bridge) contracts ----------

ENTRY = ROOT / "scripts" / "runner-task-entry.ps1"
REGISTER = ROOT / "scripts" / "register-runner-task.ps1"
CTL = ROOT / "scripts" / "runner-ctl.ps1"
REMOTE = ROOT / "scripts" / "runner-remote.ps1"
ARCHIVE = ROOT / "scripts" / "build-runner-archive.ps1"


def test_task_entry_records_pid_and_logs_then_runs_setup():
    text = ENTRY.read_text(encoding="utf-8")

    assert "runner.pid" in text
    assert "$PID" in text
    assert "setup-and-start-runner.ps1" in text
    assert "logs" in text
    assert "finally" in text  # pidfile is removed even when the runner dies


def test_register_creates_interactive_manual_only_task():
    text = REGISTER.read_text(encoding="utf-8")

    assert "BlenderBench-Runner" in text
    assert "-LogonType Interactive" in text
    assert "-RunLevel Highest" in text
    assert "MultipleInstances IgnoreNew" in text
    assert "[TimeSpan]::Zero" in text  # no execution time limit
    assert "runner-task-entry.ps1" in text
    assert "Register-ScheduledTask" in text
    # Manual start only: schtasks /run is the ONLY way the task starts.
    assert "-Trigger" not in text


def test_ctl_covers_lifecycle_and_kills_the_whole_tree():
    text = CTL.read_text(encoding="utf-8")

    for command in ("start", "stop", "restart", "status", "logs"):
        assert f'"{command}"' in text
    assert "schtasks /run /tn" in text
    assert "schtasks /end /tn" in text
    assert "taskkill /PID" in text and "/T /F" in text
    # A runner started manually (pre-control-plane) has no pidfile; stop must
    # also find it by its listening port.
    assert "Get-NetTCPConnection" in text
    # ...but never tree-kill a process that isn't recognizably a runner root
    # (stale pidfile + PID reuse, or an unrelated listener on the port).
    assert "Refusing to kill" in text
    assert "settings.json" in text
    assert "runner.pid" in text
    assert "-Tail $Tail" in text


def test_remote_drives_ctl_over_ssh_and_maps_deploy_paths():
    text = REMOTE.read_text(encoding="utf-8")

    assert "-EncodedCommand" in text
    assert "id_ed25519_runner" in text
    assert "192.168.50.20" in text
    assert "runner-ctl.ps1" in text
    assert "register-runner-task.ps1" in text
    for command in ("start", "stop", "restart", "status", "logs", "register", "deploy"):
        assert f'"{command}"' in text
    assert "scp" in text
    # The archive flattens scripts/ to the package root; deploy must mirror it.
    assert '"scripts/*"' in text
    assert "docs/runner/README.md" in text


def test_archive_ships_on_runner_control_plane_but_not_dev_side():
    text = ARCHIVE.read_text(encoding="utf-8")

    for shipped in ("runner-task-entry.ps1", "register-runner-task.ps1",
                    "runner-ctl.ps1", "runner-lan-enable.ps1"):
        assert f"scripts/{shipped}" in text
        # Flattened to the package root next to start-runner.cmd.
        assert f'"{shipped}"' in text
    assert "runner-remote.ps1" not in text


def test_runner_readme_documents_remote_control():
    text = (ROOT / "docs" / "runner" / "README.md").read_text(encoding="utf-8")

    assert "register-runner-task.ps1" in text
    assert "runner-remote.ps1" in text
    assert "logged on" in text


def test_runner_loads_google_key_only_from_its_dpapi_blob():
    text = SETUP.read_text(encoding="utf-8")

    # Same contract as the other routes; both general Gemini key variables
    # the harness falls back to are dropped so only the panel key is used.
    assert 'Read-Host "Google' not in text
    assert "[string]$GoogleApiKey" not in text
    assert "WriteAllText($GoogleSecretPath" not in text
    assert '"google-key.dpapi"' in text
    assert "$env:BLENDERBENCH_GOOGLE_API_KEY = $GoogleApiKey" in text
    assert "Remove-Item Env:BLENDERBENCH_GOOGLE_API_KEY" in text
    assert "$env:GEMINI_API_KEY =" not in text
    assert "$env:GOOGLE_API_KEY =" not in text
    assert "Remove-Item Env:GEMINI_API_KEY" in text
    assert "Remove-Item Env:GOOGLE_API_KEY" in text


LAN_ENABLE = ROOT / "scripts" / "runner-lan-enable.ps1"


def test_setup_firewall_rule_covers_console_and_lan_tls_ports():
    text = SETUP.read_text(encoding="utf-8")

    assert "[int]$TlsPort = 0" in text
    assert "foreach ($rulePort in @($Port, $TlsPort))" in text
    assert '"Blender-Bench Runner TCP $rulePort"' in text
    assert "-LocalPort $rulePort -Profile Private" in text
    assert "$env:BENCH_LAN_TLS_PORT = [string]$TlsPort" in text
    assert "tls_port = $TlsPort" in text


def test_lan_enable_adds_both_rules_and_never_flips_the_profile():
    text = LAN_ENABLE.read_text(encoding="utf-8")

    assert "User intent:" in text.splitlines()[0]
    assert "WindowsBuiltInRole]::Administrator" in text
    assert "foreach ($rulePort in @($Port, $TlsPort))" in text
    assert '"Blender-Bench Runner TCP $rulePort"' in text
    assert "-Profile Private" in text
    assert "Get-NetConnectionProfile" in text
    assert "Public" in text
    # It reports a Public profile but never changes it itself.
    for line in text.splitlines():
        if "Set-NetConnectionProfile" in line:
            assert "Write-Warning" in line


def test_setup_script_parses_and_reads_the_tool_manifest():
    import json, shutil, subprocess
    root = Path(__file__).resolve().parents[3]
    script = root / "scripts" / "setup-and-start-runner.ps1"
    raw = script.read_bytes()
    assert raw.isascii()
    assert b"\r" not in raw.replace(b"\r\n", b""), "bare CR in setup script (a lost backslash escape?)"
    manifest = json.loads((root / "scripts" / "runner-tools.json").read_text(encoding="utf-8"))["tools"]
    assert {"blender", "node", "glb-optimize", "brush", "splat-transform"} <= set(manifest)
    assert manifest["node"]["sha256"] and manifest["brush"]["optional"] and manifest["splat-transform"]["optional"]
    assert "runner-tools.json" in TOOLS_SCRIPT.read_text(encoding="utf-8")
    assert "install-runner-tools.ps1" in script.read_text(encoding="utf-8")
    raw_tools = TOOLS_SCRIPT.read_bytes()
    assert b"\r" not in raw_tools.replace(b"\r\n", b"")
    ps = shutil.which("powershell") or shutil.which("pwsh")
    if ps:
        for parsed in (script, TOOLS_SCRIPT):
            cmd = ("$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile("
                   f"'{parsed}',[ref]$null,[ref]$e);exit $e.Count")
            assert subprocess.run([ps, "-NoProfile", "-Command", cmd]).returncode == 0


def _tools_fixture(tmp_path):
    """Offline tool installs under tmp_path: a Brush zip in a tool cache (sha256 written into a copy of the
    manifest), the committed splat-transform lock, and a fake portable Node whose npm.cmd records its calls.
    Returns (cache, brush_sha, manifest)."""
    cache = tmp_path / "cache"
    cache.mkdir()
    zip_path = cache / "brush-app-x86_64-pc-windows-msvc.zip"  # the release asset name in the manifest URL
    with zipfile.ZipFile(zip_path, "w") as archive:
        archive.writestr("brush_app.exe", b"fake brush")
        archive.writestr("README.md", "fake")
    sha = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    manifest = json.loads((ROOT / "scripts" / "runner-tools.json").read_text(encoding="utf-8"))
    assert manifest["tools"]["brush"]["source"].endswith("/" + zip_path.name)
    manifest["tools"]["brush"]["sha256"] = sha
    (tmp_path / "runner-tools.json").write_text(json.dumps(manifest), encoding="utf-8")
    shutil.copytree(ROOT / "tools" / "splat-transform", tmp_path / "tools" / "splat-transform")
    node_dir = tmp_path / ".runner" / "tools" / "node"
    node_dir.mkdir(parents=True)
    (node_dir / "node.exe").write_bytes(b"fake node")
    (node_dir / "npm.cmd").write_text(
        "@echo off\r\n"
        "mkdir node_modules\\@playcanvas\\splat-transform 2>nul\r\n"
        'echo {"version":"3.12.0"}> node_modules\\@playcanvas\\splat-transform\\package.json\r\n'
        "echo ci>> ..\\npm-calls.txt\r\n"
        "exit /b 0\r\n", encoding="ascii")
    return cache, sha, manifest


@pytest.mark.skipif(os.name != "nt", reason="Windows runner script")
def test_standalone_tools_script_installs_idempotently_and_never_fails_on_a_tool(tmp_path):
    """The dev-PC station runs install-runner-tools.ps1 on its own: same installs as the setup script,
    idempotent, exit 0 even when a tool's download is bad, exit 2 only on a usage error."""
    shutil.copy2(TOOLS_SCRIPT, tmp_path / TOOLS_SCRIPT.name)
    cache, sha, manifest = _tools_fixture(tmp_path)
    shell = shutil.which("powershell.exe") or shutil.which("pwsh.exe")
    assert shell is not None
    script = str(tmp_path / TOOLS_SCRIPT.name)

    def run(*args, **env_extra):
        env = os.environ.copy()
        env.pop("BENCH_RUNNER_TOOL_CACHE", None)
        # Windows PowerShell 5.1 (what the station launches) breaks on a PowerShell 7 parent's PSModulePath.
        env.pop("PSMODULEPATH", None)  # os.environ upper-cases keys on Windows
        env.update(env_extra)
        return subprocess.run([shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, *args],
                              env=env, capture_output=True, text=True, check=False, timeout=120)

    first = run("-Root", str(tmp_path), BENCH_RUNNER_TOOL_CACHE=str(cache))
    out = first.stdout + first.stderr
    assert first.returncode == 0, out
    brush = tmp_path / ".runner" / "tools" / "brush"
    assert (brush / "brush_app.exe").exists(), out
    assert (brush / "brush_app.exe").read_bytes() == b"fake brush"
    st = tmp_path / ".runner" / "tools" / "splat-transform"
    assert (st / "node_modules" / "@playcanvas" / "splat-transform" / "package.json").exists()
    assert "tool brush: pinned 0.3, installed 0.3 (sha256 ok)" in out
    assert "tool splat-transform: pinned 3.12.0, installed 3.12.0" in out

    (brush / "sentinel").write_text("keep")
    second = run("-Root", str(tmp_path), BENCH_RUNNER_TOOL_CACHE=str(cache))
    assert second.returncode == 0, second.stdout + second.stderr
    assert (brush / "sentinel").exists()
    assert (tmp_path / ".runner" / "tools" / "npm-calls.txt").read_text().split() == ["ci"]

    manifest["tools"]["brush"]["sha256"] = "0" * 64
    (tmp_path / "runner-tools.json").write_text(json.dumps(manifest), encoding="utf-8")
    third = run("-Root", str(tmp_path), BENCH_RUNNER_TOOL_CACHE=str(cache))
    assert third.returncode == 0, third.stdout + third.stderr
    assert "SHA-256 mismatch" in third.stdout + third.stderr
    assert (brush / "sentinel").exists()

    assert run("-Bogus").returncode == 2
    assert run("-Root", str(tmp_path / "missing")).returncode == 2


@pytest.mark.skipif(os.name != "nt", reason="Windows runner script")
def test_setup_installs_pinned_splat_tools_once_and_keeps_a_working_install(tmp_path):
    """Brush (sha256-pinned zip, from a tool cache so no network) and splat-transform (npm ci of the
    committed lock) land in .runner/tools; a rerun reinstalls nothing; a bad download never
    replaces a working install or stops the runner; -SplatWorkDir is saved."""
    run_setup = _runner_tree(tmp_path)
    cache, sha, manifest = _tools_fixture(tmp_path)
    work = tmp_path / "splat-work"

    first = run_setup("-SplatWorkDir", f"'{work}'", BENCH_RUNNER_TOOL_CACHE=str(cache))
    out = first.stdout + first.stderr
    assert first.returncode == 0, out
    brush = tmp_path / ".runner" / "tools" / "brush"
    assert (brush / "brush_app.exe").read_bytes() == b"fake brush"
    assert (brush / ".bench-sha256").read_text().strip() == sha
    st = tmp_path / ".runner" / "tools" / "splat-transform"
    pkg = st / "node_modules" / "@playcanvas" / "splat-transform" / "package.json"
    assert json.loads(pkg.read_text())["version"] == "3.12.0"
    assert (st / "package-lock.json").read_bytes() == (
        ROOT / "tools" / "splat-transform" / "package-lock.json").read_bytes()
    assert "tool brush: pinned 0.3, installed 0.3 (sha256 ok)" in out
    assert "tool splat-transform: pinned 3.12.0, installed 3.12.0" in out
    settings_path = tmp_path / ".runner" / "settings.json"
    assert json.loads(settings_path.read_text(encoding="utf-8-sig"))["splat_work_dir"] == str(work)
    assert work.is_dir()

    (brush / "sentinel").write_text("keep")
    second = run_setup(BENCH_RUNNER_TOOL_CACHE=str(cache))
    assert second.returncode == 0, second.stdout + second.stderr
    assert (brush / "sentinel").exists()  # not reinstalled
    assert (tmp_path / ".runner" / "tools" / "npm-calls.txt").read_text().split() == ["ci"]  # npm ci ran once
    assert json.loads(settings_path.read_text(encoding="utf-8-sig"))["splat_work_dir"] == str(work)

    manifest["tools"]["brush"]["sha256"] = "0" * 64  # a new pin whose download does not match
    (tmp_path / "runner-tools.json").write_text(json.dumps(manifest), encoding="utf-8")
    third = run_setup(BENCH_RUNNER_TOOL_CACHE=str(cache))
    assert third.returncode == 0, third.stdout + third.stderr  # advisory: the runner still starts
    assert "SHA-256 mismatch" in third.stdout + third.stderr
    assert (brush / "brush_app.exe").read_bytes() == b"fake brush" and (brush / "sentinel").exists()
    assert not [p for p in (tmp_path / ".runner" / "tools").iterdir() if p.name.startswith(".staging-")]

    # a saved work dir that is unusable right now (data disk not mounted) stays saved, never ""
    free_letter = next(d for d in "QRSTUVWXYZ" if not os.path.exists(f"{d}:\\"))
    gone = f"{free_letter}:\\bench-splat"
    settings = json.loads(settings_path.read_text(encoding="utf-8-sig"))
    settings["splat_work_dir"] = gone
    settings_path.write_text(json.dumps(settings), encoding="utf-8")
    fourth = run_setup()
    assert fourth.returncode == 0, fourth.stdout + fourth.stderr
    assert "stays saved" in fourth.stdout + fourth.stderr
    assert json.loads(settings_path.read_text(encoding="utf-8-sig"))["splat_work_dir"] == gone


def test_setup_script_installs_the_splat_tools_from_the_manifest():
    text = SETUP.read_text(encoding="utf-8") + TOOLS_SCRIPT.read_text(encoding="utf-8")
    manifest = json.loads((ROOT / "scripts" / "runner-tools.json").read_text(encoding="utf-8"))["tools"]
    assert manifest["brush"]["sha256"] and manifest["brush"]["source"].startswith(
        "https://github.com/ArthurBrussee/brush/releases/download/v0.3.0/")
    assert manifest["brush"]["install_path"] == ".runner/tools/brush"
    assert manifest["splat-transform"]["install_path"] == ".runner/tools/splat-transform"
    lock = json.loads((ROOT / manifest["splat-transform"]["lock_dir"] / "package-lock.json").read_text())
    assert lock["packages"]["node_modules/@playcanvas/splat-transform"]["version"] == "3.12.0"
    for needle in ("function Install-PinnedZip", "function Install-BrushTool", "function Install-SplatTransformTool",
                   "BENCH_SPLAT_WORK_DIR", "splat_work_dir = $SplatWorkDir"):
        assert needle in text
    archive = ARCHIVE.read_text(encoding="utf-8")
    assert "tools/splat-transform/package-lock.json" in archive and "score_heldout.py" in archive
