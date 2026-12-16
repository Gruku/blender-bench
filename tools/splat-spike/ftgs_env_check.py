# User intent: before a probe (or any later 4D job) spends hours rendering, find out in a minute whether the ftgs venv
# can really train: CUDA is visible and gsplat's CUDA code compiles on this PC (first use builds it with nvcc + MSVC),
# and say clearly why when it cannot, so the job's result names the compiler error instead of a bare exit code.
"""python ftgs_env_check.py --out env.json   (run in the ftgs venv, with the MSVC + CUDA build environment set)
   python ftgs_env_check.py --summarize-log build.log [--tail 60]   (print the part of a long build log that explains it)

Writes env.json: {"ok": true, torch, cuda, gpu, vram_total_mb, capability, gsplat, gsplat_backend, openftgs, compile_s}
or {"ok": false, "kind": "import" | "no-cuda" | "gsplat-build", "error": "..."} and exits 1. gsplat_backend is
"prebuilt" (the extension install-ftgs.ps1 compiled into the venv) or "jit" (compiled on first use into
TORCH_EXTENSIONS_DIR). A compile failure prints the whole compiler output to stderr, so the job log carries it; the
"error" field is its summary (summarize_build_log). Stdlib only: the harness and the installer reuse the summary.
"""
import argparse
import json
import re
import sys
import time
import traceback
from importlib import metadata


# A line that is a real compiler/linker/build error. nvcc and cl print hundreds of warnings whose text can contain the
# word "error" (glm's #20012-D, "invalid numeric argument" is an error though), so warning lines never count.
_STRONG_ERROR = re.compile(
    r"(: error\b|\berror [A-Z]{1,3}\d{3,5}\b|\berror:|fatal error|Command line error|nvcc fatal|\bLNK\d{4}\b|"
    r"unsupported Microsoft Visual Studio|No CUDA (?:toolkit|runtime))", re.I)
_WEAK_ERROR = re.compile(
    r"(FAILED:|errors? detected|Error building extension|ninja: build stopped|Traceback \(most recent|"
    r"\w+Error:|exit code: [1-9]|error: )", re.I)
_WARNING = re.compile(r"\bwarning\b", re.I)


def first_error(lines):
    """Index of the line that best explains a failed build: the first real compiler/linker error, else the first
    build-failure line (FAILED:, a Python exception); None when the log has neither."""
    for pattern in (_STRONG_ERROR, _WEAK_ERROR):
        for i, line in enumerate(lines):
            if pattern.search(line) and not _WARNING.search(line):
                return i
    return None


def summarize_build_log(text, tail=60, width=300, max_chars=12000):
    """What a person needs from a long nvcc/cl/ninja/uv build log: the first real error with the two lines after it
    (nvcc's source line and caret), then the log's last `tail` lines. Lines are cut to `width`; when the result
    would pass `max_chars`, the tail loses its oldest lines first. A short log comes back whole."""
    lines = [ln.rstrip() for ln in text.splitlines() if ln.strip()]
    if len(lines) <= tail:
        return "\n".join(ln[:width] for ln in lines)
    head = []
    i = first_error(lines)
    if i is not None and i < len(lines) - tail:
        head = ["first error (log line %d of %d):" % (i + 1, len(lines))] + [ln[:width] for ln in lines[i:i + 3]]
    rest = [ln[:width] for ln in lines[-tail:]]
    marker = ["--- last %d lines ---" % tail] if head else []
    while rest and len("\n".join(head + marker + rest)) > max_chars:
        rest.pop(0)
    return "\n".join(head + marker + rest)


def decode_log(data):
    """A log file's text: cmd redirects write UTF-8/ANSI, PowerShell's ">" writes UTF-16 with a BOM."""
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return data.decode("utf-16", errors="replace")
    return data.decode("utf-8-sig", errors="replace")


def gsplat_backend():
    """"prebuilt" when gsplat runs the extension built into the venv, "jit" when it compiled one on first use."""
    if "gsplat.csrc" in sys.modules:
        return "prebuilt"
    if "gsplat_cuda" in sys.modules:
        return "jit"
    return None


def version_of(name):
    try:
        return metadata.version(name)
    except metadata.PackageNotFoundError:
        return None


def check():
    info = {"ok": False}
    try:
        import torch
    except Exception as exc:  # noqa: BLE001
        return {**info, "kind": "import", "error": "cannot import torch: %s" % exc}
    info["torch"] = torch.__version__
    info["cuda"] = torch.version.cuda
    if not torch.cuda.is_available():
        return {**info, "kind": "no-cuda", "error": "torch %s sees no CUDA device (a CPU-only torch build, or no NVIDIA driver)" % torch.__version__}
    props = torch.cuda.get_device_properties(0)
    info.update(gpu=props.name, vram_total_mb=int(props.total_memory // (1024 * 1024)),
                capability="%d.%d" % (props.major, props.minor))
    try:
        import gsplat
    except Exception as exc:  # noqa: BLE001
        return {**info, "kind": "import", "error": "cannot import gsplat: %s" % exc}
    info["gsplat"] = getattr(gsplat, "__version__", None) or version_of("gsplat")
    info["openftgs"] = version_of("openftgs")
    t0 = time.time()
    try:
        n = 64
        means = torch.rand(n, 3, device="cuda") * 0.5
        means.requires_grad_(True)
        quats = torch.nn.functional.normalize(torch.randn(n, 4, device="cuda"), dim=-1)
        scales = torch.full((n, 3), 0.05, device="cuda")
        opac = torch.full((n,), 0.5, device="cuda")
        colors = torch.rand(n, 3, device="cuda")
        view = torch.eye(4, device="cuda")[None]
        view[0, 2, 3] = 3.0
        K = torch.tensor([[[100.0, 0, 32], [0, 100.0, 32], [0, 0, 1]]], device="cuda")
        out, _alpha, _meta = gsplat.rasterization(means, quats, scales, opac, colors, view, K, 64, 64)
        out.sum().backward()
        torch.cuda.synchronize()
    except Exception as exc:  # noqa: BLE001
        full = "%s: %s" % (type(exc).__name__, exc)
        print(full, file=sys.stderr)  # the whole compiler output, for the log; the JSON gets its summary
        return {**info, "kind": "gsplat-build", "gsplat_backend": gsplat_backend(),
                "error": "gsplat failed to build or run its CUDA code:\n" + summarize_build_log(full),
                "compile_s": round(time.time() - t0, 1)}
    info.update(ok=True, gsplat_backend=gsplat_backend(), compile_s=round(time.time() - t0, 1))
    return info


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--out")
    ap.add_argument("--summarize-log", help="print the summary of this build log and exit")
    ap.add_argument("--tail", type=int, default=60)
    a = ap.parse_args(argv)
    if a.summarize_log:
        with open(a.summarize_log, "rb") as fh:
            print(summarize_build_log(decode_log(fh.read()), tail=a.tail))
        return
    if not a.out:
        ap.error("--out is required")
    try:
        info = check()
    except Exception:  # noqa: BLE001
        info = {"ok": False, "kind": "import", "error": traceback.format_exc()[-6000:]}
    with open(a.out, "w") as fh:
        json.dump(info, fh)
    print(json.dumps({k: v for k, v in info.items() if k != "error"}))
    if not info["ok"]:
        print(info.get("error", ""), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
