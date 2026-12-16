# User intent: a runner package must never ship a splat-spike script without the sibling modules it imports
# (2026-12-01: anchor_views.py was missing, so every views step that touched anchors or the ring died on the runner).
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPIKE = ROOT / "tools" / "splat-spike"


def _shipped() -> set[str]:
    data = json.loads((ROOT / "scripts" / "runner-package-paths.json").read_text(encoding="utf-8"))
    return set(re.findall(r"tools/splat-spike/[\w.\-]+", json.dumps(data)))


def test_shipped_spike_scripts_ship_their_sibling_imports():
    shipped = _shipped()
    siblings = {p.stem for p in SPIKE.glob("*.py")}
    missing = []
    for rel in sorted(shipped):
        if not rel.endswith(".py"):
            continue
        src = (ROOT / rel).read_text(encoding="utf-8")
        for mod in re.findall(r"^\s*(?:import|from)\s+(\w+)", src, flags=re.M):
            if mod in siblings and f"tools/splat-spike/{mod}.py" not in shipped:
                missing.append(f"{mod}.py (imported by {rel})")
    assert not missing, f"add to runner-package-paths.json and build-runner-archive.ps1: {sorted(set(missing))}"


def test_spike_files_named_by_runner_code_are_shipped():
    shipped = _shipped()
    missing = []
    for base in (ROOT / "harness" / "blenderbench", ROOT / "apps" / "console" / "console"):
        for py in base.rglob("*.py"):
            for name in re.findall(r'SPIKE_DIR\s*/\s*"([\w.\-]+)"', py.read_text(encoding="utf-8")):
                if f"tools/splat-spike/{name}" not in shipped:
                    missing.append(f"{name} (named in {py.relative_to(ROOT)})")
    assert not missing, f"add to runner-package-paths.json and build-runner-archive.ps1: {sorted(set(missing))}"
