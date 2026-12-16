# User intent: the opt-in ftgs tool is detected, given its MSVC + CUDA build environment and installed on demand from one
# place; these tests pin the detection and the error extraction that make a failed Windows gsplat build readable.
import sys

import pytest

from blenderbench import ftgs_tool, splat

WIN = sys.platform == "win32"


@pytest.fixture
def root(tmp_path, monkeypatch):
    monkeypatch.setattr(ftgs_tool, "REPO_ROOT", tmp_path)
    return tmp_path


def PREREQS_OK(root=None):
    return {"ok": True, "cuda": "c", "vcvars": "v", "missing": [], "command": "x"}


def make_install(root, **info):
    py = ftgs_tool.venv_python(root)
    py.parent.mkdir(parents=True, exist_ok=True)
    py.write_bytes(b"")
    ftgs_tool.write_marker(root, {"openftgs": "0.1.0", **info})


def test_not_installed_until_the_marker_and_the_venv_python_exist(root):
    assert ftgs_tool.installed_info(root) is None and ftgs_tool.installed_version(root) is None
    ftgs_tool.write_marker(root, {"openftgs": "0.1.0"})
    assert ftgs_tool.installed_info(root) is None  # a marker without the venv is not an install
    make_install(root, torch="2.9.0+cu128")
    assert ftgs_tool.installed_version(root) == "0.1.0"
    assert ftgs_tool.installed_info(root)["torch"] == "2.9.0+cu128"


def test_installer_script_is_found_in_a_checkout_or_a_package(root):
    assert ftgs_tool.installer_script(root) is None
    (root / "install-ftgs.ps1").write_text("x")
    assert ftgs_tool.installer_script(root) == root / "install-ftgs.ps1"
    (root / "scripts").mkdir()
    (root / "scripts" / "install-ftgs.ps1").write_text("x")
    assert ftgs_tool.installer_script(root) == root / "scripts" / "install-ftgs.ps1"


def test_find_cuda_home_takes_the_newest_12_8_plus_toolkit(tmp_path):
    exe = "nvcc.exe" if WIN else "nvcc"
    base = tmp_path / "NVIDIA GPU Computing Toolkit" / "CUDA"
    for v in ("v12.6", "v12.8", "v12.9", "v13.0", "v12.10"):
        (base / v / "bin").mkdir(parents=True)
        (base / v / "bin" / exe).write_text("x")
    (base / "v12.99" / "bin").mkdir(parents=True)  # no nvcc inside: not a toolkit
    assert ftgs_tool.find_cuda_home({"ProgramFiles": str(tmp_path)}).name == "v12.10"
    pinned = tmp_path / "elsewhere"
    (pinned / "bin").mkdir(parents=True)
    (pinned / "bin" / exe).write_text("x")
    assert ftgs_tool.find_cuda_home({"CUDA_PATH": str(pinned), "ProgramFiles": str(tmp_path)}) == pinned
    assert ftgs_tool.find_cuda_home({"ProgramFiles": str(tmp_path / "none")}) is None


def test_find_cuda_home_ignores_toolkits_older_than_12_8(tmp_path):
    exe = "nvcc.exe" if WIN else "nvcc"
    for v in ("v11.8", "v12.6", "v13.1"):
        (tmp_path / "NVIDIA GPU Computing Toolkit" / "CUDA" / v / "bin").mkdir(parents=True)
        (tmp_path / "NVIDIA GPU Computing Toolkit" / "CUDA" / v / "bin" / exe).write_text("x")
    assert ftgs_tool.find_cuda_home({"ProgramFiles": str(tmp_path)}) is None


def test_parse_env_dump():
    text = "PATH=C:\\a;C:\\b\r\nINCLUDE=C:\\inc\r\n=C:=C:\\work\r\nNOEQUALS\r\nEMPTY=\r\n"
    assert ftgs_tool.parse_env_dump(text) == {"PATH": "C:\\a;C:\\b", "INCLUDE": "C:\\inc", "EMPTY": ""}


def test_build_env_adds_compiler_cuda_and_a_short_extensions_dir(root, monkeypatch):
    monkeypatch.setattr(ftgs_tool, "EXT_DIR_MAX", 10_000)  # pytest's temp dirs are long; the relocation has its own test
    monkeypatch.setattr(ftgs_tool, "find_vcvars", lambda env=None: root / "vcvars64.bat")
    monkeypatch.setattr(ftgs_tool, "_vcvars_env", lambda bat: {"INCLUDE": "C:\\msvc\\inc", "PATH": "C:\\msvc\\bin"})
    cuda = root / "cuda"
    monkeypatch.setattr(ftgs_tool, "find_cuda_home", lambda env=None: cuda)
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-secret")
    env, notes = ftgs_tool.build_env(root)
    assert notes == [] or not WIN
    assert env["CUDA_HOME"] == str(cuda) and env["PATH"].startswith(str(cuda / "bin"))
    assert env["TORCH_EXTENSIONS_DIR"] == str(root / ".runner" / "tools" / "ftgs" / "ext")
    assert "OPENROUTER_API_KEY" not in env  # provider keys never reach a tool
    if WIN:
        assert env["INCLUDE"] == "C:\\msvc\\inc" and env["DISTUTILS_USE_SDK"] == "1"


def test_build_env_names_what_is_missing(root, monkeypatch):
    monkeypatch.setattr(ftgs_tool, "find_vcvars", lambda env=None: None)
    monkeypatch.setattr(ftgs_tool, "find_cuda_home", lambda env=None: None)
    env, notes = ftgs_tool.build_env(root)
    assert any("CUDA toolkit 12.8+" in n for n in notes)
    assert (any("MSVC" in n for n in notes)) == WIN
    assert "CUDA_HOME" not in env or not env["CUDA_HOME"].startswith(str(root))


LOG = """
[1/3] c++ -c ext.cpp
FAILED: ext.o
cl.exe /c ext.cpp
C:\\x\\gsplat\\csrc\\ext.cpp(12): fatal error C1083: Cannot open include file: 'cuda_runtime.h': No such file or directory
ninja: build stopped: subcommand failed.
RuntimeError: Error building extension 'gsplat_cuda'
"""

GLM_WARN = ("C:\\venv\\gsplat\\glm\\type_vec1.hpp(95): warning #20012-D: __device__ annotation is ignored on a function(\"vec\")\n"
            "  \t\t__declspec(__device__) __declspec(__host__)  vec() = default;\n  \t\t           ^\n")
# The real Renderbox failure (2026-12-01, torch 2.11 + CUDA 12.8 + MSVC 14.38): one real error buried in glm warnings.
NVCC_LOG = (GLM_WARN * 40
            + "C:/venv/torch/include\\c10/cuda/CUDACachingAllocator.h(105): error: invalid combination of type specifiers\n"
            + "    StreamSegmentSize(cudaStream_t s, bool char, size_t sz)\n" + "                                           ^\n"
            + GLM_WARN * 40
            + "2 errors detected in the compilation of \"IntersectTile.cu\".\nninja: build stopped: subcommand failed.\n")


def test_extract_build_error_keeps_a_short_log_whole():
    out = ftgs_tool.extract_build_error(LOG)
    assert "C1083" in out and "ninja: build stopped" in out and "Error building extension" in out
    assert ftgs_tool.extract_build_error("one\ntwo\nthree") == "one\ntwo\nthree"


def test_extract_build_error_leads_with_the_first_real_error_not_the_warnings():
    out = ftgs_tool.extract_build_error(NVCC_LOG, limit=60)
    lines = out.splitlines()
    assert lines[0].startswith("first error (log line 121 of ")
    assert "CUDACachingAllocator.h(105): error: invalid combination" in lines[1]
    assert "bool char" in lines[2]  # nvcc's source line comes with it
    assert "--- last 60 lines ---" in lines
    assert lines[-1] == "ninja: build stopped: subcommand failed."
    assert len(lines) == 4 + 1 + 60


def test_extract_build_error_prefers_a_compiler_error_over_ninja_lines_and_caps_the_size():
    log = "\n".join([f"[{i}/29] nvcc -c x{i}.cu" for i in range(80)]
                     + ["FAILED: [code=2] Adam.o", "cl : Command line error D8021 : invalid numeric argument '/Wno-attributes'"]
                     + ["x" * 1000] * 80)
    out = ftgs_tool.extract_build_error(log)
    assert "Command line error D8021" in out.splitlines()[1]
    assert len(out) <= 12000 and all(len(ln) <= 300 for ln in out.splitlines())


def test_extract_build_error_without_an_error_line_is_the_tail():
    log = "\n".join(f"line {i}" for i in range(200))
    out = ftgs_tool.extract_build_error(log, limit=10)
    assert out.splitlines() == [f"line {i}" for i in range(190, 200)]


def test_env_check_summarize_log_cli(tmp_path):
    import subprocess
    log = tmp_path / "gsplat-build.log"
    log.write_text(NVCC_LOG, encoding="utf-8")
    out = subprocess.run([sys.executable, "-I", str(splat.SPIKE_DIR / "ftgs_env_check.py"), "--summarize-log", str(log)],
                         capture_output=True, text=True, timeout=60)
    assert out.returncode == 0 and "error: invalid combination of type specifiers" in out.stdout.splitlines()[1]
    log.write_bytes(NVCC_LOG.encode("utf-16"))  # PowerShell's ">" writes UTF-16 with a BOM
    out = subprocess.run([sys.executable, "-I", str(splat.SPIKE_DIR / "ftgs_env_check.py"), "--summarize-log", str(log)],
                         capture_output=True, text=True, timeout=60)
    assert out.returncode == 0 and "error: invalid combination of type specifiers" in out.stdout.splitlines()[1]


@pytest.mark.skipif(not WIN, reason="the installer is Windows-only")
def test_ensure_installed_runs_the_installer_once_and_checks_its_marker(root):
    log = root / "install.log"
    said = []
    (root / "scripts").mkdir()
    (root / "scripts" / "install-ftgs.ps1").write_text("x")
    ran = []

    def fake_run(stage, argv, log_path, timeout):
        ran.append(argv)
        make_install(root, torch="2.9.0")

    info = ftgs_tool.ensure_installed(said.append, log, root, run=fake_run, prereq=PREREQS_OK)
    assert info["torch"] == "2.9.0" and said and "a few GB" in said[0]
    assert ran[0][ran[0].index("-File") + 1].endswith("install-ftgs.ps1") and ran[0][ran[0].index("-Root") + 1] == str(root)
    assert ftgs_tool.ensure_installed(said.append, log, root, run=fake_run, prereq=PREREQS_OK) == info and len(ran) == 1  # installed: nothing runs


@pytest.mark.skipif(not WIN, reason="the installer is Windows-only")
def test_ensure_installed_refuses_clearly(root):
    with pytest.raises(splat.StageError, match="not in this runner package"):
        ftgs_tool.ensure_installed(lambda m: None, root / "l.log", root, run=lambda *a: None, prereq=PREREQS_OK)
    (root / "install-ftgs.ps1").write_text("x")
    with pytest.raises(splat.StageError, match="wrote no .bench-ftgs.json"):
        ftgs_tool.ensure_installed(lambda m: None, root / "l.log", root, run=lambda *a: None, prereq=PREREQS_OK)


# --- the administrator-only prerequisites, repair and the toolchain checks ----------------------------------------------

def test_a_marker_that_says_the_compile_failed_is_not_an_install(root):
    make_install(root)
    assert ftgs_tool.installed_info(root) is not None
    ftgs_tool.write_marker(root, {"openftgs": "0.1.0", "compile_ok": False})
    assert ftgs_tool.installed_info(root) is None


def test_nvcc_version_is_read_from_nvcc_itself(tmp_path, monkeypatch):
    import subprocess
    out = {"text": "nvcc: NVIDIA (R) Cuda compiler driver\nCuda compilation tools, release 12.8, V12.8.61\n"}
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, out["text"], ""))
    assert ftgs_tool.nvcc_version(tmp_path) == (12, 8)
    assert ftgs_tool.cuda_toolkit_ok(tmp_path)
    out["text"] = "Cuda compilation tools, release 12.6, V12.6.20"
    assert not ftgs_tool.cuda_toolkit_ok(tmp_path)
    out["text"] = "Cuda compilation tools, release 13.0, V13.0.1"
    assert not ftgs_tool.cuda_toolkit_ok(tmp_path)  # torch refuses a different CUDA major
    out["text"] = ""
    assert ftgs_tool.nvcc_version(tmp_path) is None and not ftgs_tool.cuda_toolkit_ok(tmp_path)

    def gone(*a, **k):
        raise FileNotFoundError("nvcc")
    monkeypatch.setattr(subprocess, "run", gone)
    assert ftgs_tool.nvcc_version(tmp_path) is None


def test_an_interrupted_toolkit_install_does_not_count_as_installed(tmp_path):
    exe = "nvcc.exe" if WIN else "nvcc"
    base = tmp_path / "NVIDIA GPU Computing Toolkit" / "CUDA"
    for v in ("v12.8", "v12.9"):
        (base / v / "bin").mkdir(parents=True)
        (base / v / "bin" / exe).write_text("x")  # the folder and nvcc.exe are there
    env = {"ProgramFiles": str(tmp_path)}
    assert ftgs_tool.find_cuda_home(env).name == "v12.9"  # without a version check, as before
    assert ftgs_tool.find_cuda_home(env, verify=lambda p: p.name == "v12.8").name == "v12.8"
    assert ftgs_tool.find_cuda_home(env, verify=lambda p: False) is None


def test_prereq_status_names_what_an_administrator_must_install(root, monkeypatch):
    monkeypatch.setattr(ftgs_tool, "find_cuda_home", lambda env=None, verify=None: None)
    monkeypatch.setattr(ftgs_tool, "find_vcvars", lambda env=None: None)
    status = ftgs_tool.prereq_status(root)
    assert not status["ok"] and len(status["missing"]) == 2
    assert status["command"].endswith('"install-ftgs-prereqs.ps1"')
    (root / "scripts").mkdir()
    (root / "scripts" / "install-ftgs-prereqs.ps1").write_text("x")
    assert ftgs_tool.prereq_status(root)["command"].endswith('install-ftgs-prereqs.ps1"') and str(root) in ftgs_tool.prereq_status(root)["command"]
    msg = ftgs_tool.prereq_message(status)
    assert "Run as administrator" in msg and "install-ftgs-prereqs.ps1" in msg and "CUDA toolkit 12.8" in msg and "MSVC" in msg
    monkeypatch.setattr(ftgs_tool, "find_cuda_home", lambda env=None, verify=None: root / "cuda")
    only = ftgs_tool.prereq_status(root)
    assert only["missing"] == ["MSVC C++ build tools (Visual Studio Build Tools, VCTools workload)"]


@pytest.mark.skipif(not WIN, reason="the installer is Windows-only")
def test_ensure_installed_stops_at_once_when_the_prerequisites_are_missing(root):
    (root / "install-ftgs.ps1").write_text("x")
    ran = []
    missing = {"ok": False, "cuda": None, "vcvars": None, "missing": ["CUDA toolkit 12.8 or newer (nvcc)"], "command": "powershell -File p.ps1"}
    with pytest.raises(ftgs_tool.PrereqsMissing, match="Run as administrator") as exc:
        ftgs_tool.ensure_installed(lambda m: None, root / "l.log", root, run=lambda *a: ran.append(a), prereq=lambda r: missing)
    assert exc.value.status["missing"] and ran == []  # never started anything, so nothing can wait on a prompt


@pytest.mark.skipif(not WIN, reason="the installer is Windows-only")
def test_a_gsplat_compile_failure_is_reported_as_the_probes_answer_and_a_repair_reruns_the_install(root):
    (root / "install-ftgs.ps1").write_text("x")
    argvs = []

    def failing(stage, argv, log, timeout):
        argvs.append(argv)
        ftgs_tool.failure_path(root).parent.mkdir(parents=True, exist_ok=True)
        ftgs_tool.failure_path(root).write_text('{"kind": "gsplat-build", "error": "cl.exe fatal error C1083"}')
        raise splat.StageError("install", "install: exit 3")

    with pytest.raises(ftgs_tool.BuildFailed, match="C1083"):
        ftgs_tool.ensure_installed(lambda m: None, root / "l.log", root, run=failing, prereq=PREREQS_OK)
    assert ftgs_tool.installed_info(root) is None  # no marker: the next job runs the installer again
    # a later install failure of another kind stays a plain stage error
    def other(stage, argv, log, timeout):
        ftgs_tool.failure_path(root).write_text('{"kind": "install", "error": "uv failed"}')
        raise splat.StageError("install", "install: exit 1")
    with pytest.raises(splat.StageError):
        ftgs_tool.ensure_installed(lambda m: None, root / "l.log", root, run=other, prereq=PREREQS_OK)
    # reinstall: an installed tool is rebuilt from scratch, the old marker goes first
    make_install(root, torch="old")

    def good(stage, argv, log, timeout):
        argvs.append(argv)
        assert ftgs_tool.installed_info(root) is None  # the old marker was removed before the rebuild
        make_install(root, torch="new")
    info = ftgs_tool.ensure_installed(lambda m: None, root / "l.log", root, run=good, prereq=PREREQS_OK, reinstall=True)
    assert info["torch"] == "new" and "-Reinstall" in argvs[-1] and "-Reinstall" not in argvs[0]


def test_the_extensions_dir_leaves_a_path_with_a_space_or_a_long_one(tmp_path, monkeypatch):
    monkeypatch.setattr(ftgs_tool, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(ftgs_tool, "EXT_DIR_MAX", 10_000)
    assert ftgs_tool.ext_dir() == tmp_path / ".runner" / "tools" / "ftgs" / "ext"
    spaced = tmp_path / "Telegram Desktop" / "runner"
    monkeypatch.setattr(sys, "platform", "win32")
    got = ftgs_tool.ext_dir(spaced)
    if WIN:
        assert got.name == "bench-ftgs-ext" and " " not in str(got)
    ftgs_tool.write_marker(spaced, {"openftgs": "0.1.0", "ext_dir": "D:\\short\\ext"})
    py = ftgs_tool.venv_python(spaced)
    py.parent.mkdir(parents=True, exist_ok=True)
    py.write_bytes(b"")
    assert "short" in str(ftgs_tool.ext_dir(spaced))  # the installer's recorded choice wins
