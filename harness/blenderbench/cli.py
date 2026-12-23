import argparse
import asyncio
import json
import os
import re
import shutil
import socket
import subprocess
import time
import sys
from pathlib import Path

from dataclasses import replace as dataclass_replace

from .archive import ARCHIVE_DIRNAME, ArchiveError, archive_run, list_archived
from .config import load_config
from .contestants import load_contestants, resolve_contestant
from .modes import validate_mode
from .task_inputs import run_refusal
from .protocol import ResumeAttemptFailed, ResumeNotStarted, resume_run, run_once, run_once_oneshot
from .resume import ResumeError, resume_refusal
from .providers.routing import (
    GOOGLE_BACKEND_VERTEX,
    ROUTE_GOOGLE,
    ROUTE_OPENROUTER,
    MissingApiKeyError,
    build_provider,
    direct_list_price,
    is_direct_route,
    missing_credential_envs,
    provider_route,
    resolve_google_credentials,
    route_credential_source,
)
from .publish_delta import partition, read_remote_manifests, write_manifests
from .render_safety import strip_png_metadata
from .render_safety import UNREADABLE_PATTERN as UNREADABLE_RENDER_PATTERN
from .task_variants import resolve_task
from .transcript_safety import (
    KNOWN_VALUE_PATTERN,
    UNREADABLE_PATTERN,
    Finding,
    host_field_values,
    host_terms,
    known_secret_values,
    privacy_findings,
    redact_text_counted,
    strip_encrypted_blobs,
    path_patterns,
    redact_excerpt,
    scan_text,
)

DEFAULT_CONFIG = Path(__file__).resolve().parents[1] / "config.toml"
REPO_ROOT = Path(__file__).resolve().parents[2]

TRANSCRIPT_NAME = "transcript.jsonl"
WITHHELD_NAME = "transcript.withheld"
RENDERS_DIR = "renders"
SCREENSHOTS_DIR = "screenshots"
# Published splat artifacts (sky_equirect.png is a Blender render, views.json embeds the .blend path): same gate.
SPLAT_DIR = "splat"

# Cap per-file output: one bad env value can match every line of a 480KB
# transcript, and a 5000-line report helps nobody.
_MAX_REPORTED = 20


def _google_backends_both_configured() -> str | None:
    """A warning when a Gemini API key and a Vertex AI project are both set
    and BLENDERBENCH_GOOGLE_BACKEND does not pick one, else None."""
    import os

    from .providers.routing import (
        GOOGLE_BACKEND_ENV, GOOGLE_PROJECT_ENV, ROUTE_GOOGLE as _G,
        google_backend_choice, resolve_route_key)
    _key, source = resolve_route_key(_G)
    if (source and (os.environ.get(GOOGLE_PROJECT_ENV) or "").strip()
            and google_backend_choice() is None):
        return (f"both {source} and {GOOGLE_PROJECT_ENV} are set: google/* runs use "
                f"the Gemini API (the key wins); set {GOOGLE_BACKEND_ENV}=vertex to "
                "use Vertex AI, or =gemini-api to silence this")
    return None


def _vertex_adc_problem() -> str | None:
    """Why Application Default Credentials can't be loaded, else None.
    Local check only (env var, gcloud file); it spends nothing."""
    try:
        import google.auth
        import google.auth.exceptions
        google.auth.default(
            scopes=["https://www.googleapis.com/auth/cloud-platform"])
    except Exception as exc:  # DefaultCredentialsError, bad key file, ...
        return (f"{type(exc).__name__}: {exc} -- run `gcloud auth "
                "application-default login` or set GOOGLE_APPLICATION_CREDENTIALS")
    return None


def _cmd_doctor(args) -> int:
    ok = True

    def check(label: str, passed: bool, hint: str = "") -> None:
        nonlocal ok
        ok = ok and passed
        mark = "PASS" if passed else "FAIL"
        print(f"[{mark}] {label}" + (f" — {hint}" if hint and not passed else ""))

    try:
        config = load_config(Path(args.config))
        check("config loads", True)
    except Exception as exc:
        check("config loads", False, str(exc))
        return 1
    check("blender_exe exists", config.blender_exe.exists(),
          f"not found: {config.blender_exe}")
    from .mcp_assets import verify_assets, probe, BRIDGE
    try:
        verify_assets()
        check("Blender MCP release hashes", True)
    except (OSError, ValueError) as exc:
        check("Blender MCP release hashes", False, f"{exc}. Run uv run python -m blenderbench.mcp_assets")
    if config.mcp_command == [str(BRIDGE)]:
        import asyncio
        try:
            asyncio.run(probe(config.mcp_command))
            check("Blender MCP handshake", True)
        except Exception as exc:
            check("Blender MCP handshake", False, str(exc))
    check("uvx on PATH", shutil.which("uvx") is not None, "install uv")
    try:
        registry = load_contestants(Path(args.config).parent / "contestants.yaml")
    except Exception as exc:
        check("contestants load", False, str(exc))
        registry = {}
    # Each route needs its own key; there is no cross-route fallback. With no
    # contestants registered, OpenRouter is still the default expectation.
    models = [c.model for c in registry.values()]
    routes = {provider_route(m) for m in models} or {ROUTE_OPENROUTER}
    for route in sorted(routes):
        # Name the variable the key actually came from; never print its value.
        source = route_credential_source(route)
        users = sum(1 for m in models if provider_route(m) == route)
        check(f"{source or ' or '.join(missing_credential_envs(route))} set "
              f"({users} {route} contestant(s))",
              source is not None, "set the env var")
        if route == ROUTE_GOOGLE:
            both = _google_backends_both_configured()
            if both:
                print(f"[WARN] {both}")
            creds = resolve_google_credentials()
            if creds is not None and creds.backend == GOOGLE_BACKEND_VERTEX:
                problem = _vertex_adc_problem()
                check("Vertex AI Application Default Credentials found",
                      problem is None, problem or "")
    # A direct-route model without a price entry would record cost_usd=null
    # (OpenRouter bills its own calls, so only direct routes are checked).
    for route in sorted(r for r in routes if is_direct_route(r)):
        unpriced = sorted({m for m in models if provider_route(m) == route
                           and direct_list_price(m) is None})
        check(f"{route} contestants priced", not unpriced,
              "no price entry (cost_usd will be null) for: " + ", ".join(unpriced)
              + " — add them to providers/pricing.py")
    tasks = list(config.tasks_root.glob("*.md"))
    check("tasks present", len(tasks) > 0, f"no *.md in {config.tasks_root}")
    return 0 if ok else 1


def _print_run_plan(task, contestant, mode: str, config, source_run: str | None) -> None:
    """What `bench run` would do, without starting Blender or calling a model (--dry-run)."""
    from .outputs import outputs_for
    from .task_chain import find_upstream_run
    from .task_inputs import PreparedInputs
    outputs = outputs_for(task)
    print(f"task:        {task.id}  ({task.title})")
    if task.variant:
        print(f"variant:     {task.variant} of '{task.base_task}'  template {task.variant_template_version}  "
              f"prompt {task.prompt_version}  hint: {task.animate_hint or '(none)'}")
    print(f"contestant:  {contestant.slug}   mode: {mode}")
    note = ""
    if task.depends_on:
        up = find_upstream_run(config.runs_root, task.depends_on, contestant.slug, source_run)
        if up is None:
            print(f"source run:  none: no status-ok '{task.depends_on}' run of {contestant.slug} yet")
        else:
            print(f"source run:  {up.run_id}  ({'pinned' if source_run else 'newest finished'}; "
                  f"finished {up.finished_at or '?'}, mode {up.mode}, prompt {up.prompt_version})")
            print(f"start scene: runs/{up.run_id}/scene.blend -> <run>/start/{task.depends_on}.blend")
            note = PreparedInputs(start_blend=f"runs/{up.run_id}/scene.blend",
                                  upstream={"task": up.task}, variant=task.variant).prompt_note()
    print(f"outputs:     video={outputs.video} glb={outputs.glb} splat={outputs.splat} splat4d={outputs.splat4d}")
    print(f"capture:     {task.capture}" + (f", frames 1-{task.anim_frames} at {task.anim_fps} fps"
                                           if task.has_animation else ""))
    print(f"budget:      {task.budget_tool_calls} tool calls, {task.budget_wall_clock_min} min working time")
    print("--- prompt (task text the model receives) ---")
    print(task.prompt_for_mode(mode))
    if note:
        print("--- appended to the first message ---")
        print(note)


def _cmd_run(args) -> int:
    try:
        config = load_config(Path(args.config))
        registry = load_contestants(Path(args.config).parent / "contestants.yaml")
        contestant = resolve_contestant(registry, args.contestant)
        if contestant is None:
            print(f"unknown contestant: {args.contestant} "
                  f"(known: {', '.join(registry)})", file=sys.stderr)
            return 2
        task = resolve_task(config.tasks_root, args.task)
        mode = validate_mode(args.mode)
        if mode not in task.modes:
            print(f"task '{task.id}' does not support mode '{mode}' "
                  f"(supported: {', '.join(task.modes)})", file=sys.stderr)
            return 2
        if args.source_run and not task.depends_on:
            print(f"refused: --source-run needs a chained task or an animate variant; "
                  f"'{task.id}' starts from nothing", file=sys.stderr)
            return 2
        refusal = run_refusal(task, contestant, mode, config.tasks_root,
                              config.runs_root, source_run_id=args.source_run)
        if refusal:
            print(f"refused: {refusal}", file=sys.stderr)
            return 2
        if args.dry_run:
            _print_run_plan(task, contestant, mode, config, args.source_run)
            return 0
        try:
            provider = build_provider(contestant)
        except MissingApiKeyError as exc:
            print(str(exc), file=sys.stderr)
            return 2

        if mode == "oneshot":
            run_dir = asyncio.run(run_once_oneshot(task, contestant, config,
                                                   provider, rep=args.rep))
        else:
            run_dir = asyncio.run(run_once(task, contestant, config, provider,
                                           rep=args.rep, mode=mode,
                                           **({"upstream_run_id": args.source_run}
                                              if args.source_run else {})))
        metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
        print(f"run dir: {run_dir}")
        print(f"status: {metrics['status']}  done: {metrics['done_declared']}  "
              f"tool_calls: {metrics['tool_calls']}  cost: {metrics['cost_usd']}")
        return 0 if metrics["status"] == "ok" else 2
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


def _cmd_resume(args) -> int:
    """Continue a run that stopped at its working-time or tool-call budget (status
    budget_exhausted in its transcript) on what remains of the task's budget."""
    try:
        config = load_config(Path(args.config))
        run_path = config.runs_root / args.run_id
        if not (run_path / "metrics.json").is_file():
            print(f"unknown run: {args.run_id}", file=sys.stderr)
            return 2
        metrics = json.loads((run_path / "metrics.json").read_text(encoding="utf-8"))
        task = resolve_task(config.tasks_root, str(metrics["task"]))
        registry = load_contestants(Path(args.config).parent / "contestants.yaml")
        contestant = resolve_contestant(registry, str(metrics.get("slug") or ""))
        if contestant is None:
            print(f"the run's contestant {metrics.get('slug')!r} is not in the registry", file=sys.stderr)
            return 2
        reason, _metrics, remaining = resume_refusal(run_path, task)
        if reason:
            print(f"refused: {reason}", file=sys.stderr)
            return 2
        print(f"{run_path.name}: {remaining.wall_clock_s / 60:.0f} min and "
              f"{remaining.tool_calls} tool calls remain")
        if args.dry_run:
            return 0
        try:
            provider = build_provider(contestant)
        except MissingApiKeyError as exc:
            print(str(exc), file=sys.stderr)
            return 2
        asyncio.run(resume_run(run_path, task, contestant, config, provider))
        metrics = json.loads((run_path / "metrics.json").read_text(encoding="utf-8"))
        print(f"status: {metrics['status']}  done: {metrics['done_declared']}  "
              f"tool_calls: {metrics['tool_calls']}  cost: {metrics['cost_usd']}")
        return 0 if metrics["status"] == "ok" else 2
    except (ResumeError, ResumeNotStarted, ResumeAttemptFailed) as exc:
        print(f"refused: {exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


def _transcripts(root: Path) -> list[Path]:
    """Every `<dir>/*/transcript.jsonl`. A run without one is simply absent."""
    return sorted(root.glob(f"*/{TRANSCRIPT_NAME}"))


# Text artifacts that ship besides transcripts (metrics.json, renders/
# capture_result.json, lighting/camera/glb_optimize json, splat views/status/
# lod-meta). Matched by suffix so whatever text ships next is covered too.
_TEXT_SUFFIXES = frozenset({
    ".json", ".jsonl", ".txt", ".md", ".log", ".csv", ".html", ".htm", ".xml",
    ".yaml", ".yml", ".toml", ".ini", ".cfg", ".py", ".gltf", ".mtl", ".svg",
})
REDACT_TERMS_ENV = "BLENDERBENCH_REDACT_TERMS"
_REDACT_TERMS_FILE = Path.home() / ".blender-bench" / "redact-terms.txt"


def _artifact_text_files(root: Path) -> list[Path]:
    """Every text file under <dir>/*/ at any depth except transcripts (their
    own gate withholds rather than rewrites credentials)."""
    return sorted(p for p in root.glob("*/**/*")
                  if p.is_file() and p.suffix.lower() in _TEXT_SUFFIXES
                  and p.name != TRANSCRIPT_NAME)


HUB_URL_ENV = "BLENDERBENCH_HUB_URL"
_DEFAULT_HUB_URL = "https://runner.example.invalid/hub"
REDACT_PROBE_ENV = "BLENDERBENCH_REDACT_PROBE"
REDACT_HOSTS_ENV = "BLENDERBENCH_REDACT_HOSTS_FILE"
_PROBE_TTL_S = 3600


def _runner_endpoints() -> tuple[list[str], list[tuple[str, str]]]:
    """Runner ids/names and LAN hostnames this PC knows about (the Eval Lab
    runner registry and the hub's runner table), plus (url, token) for each
    runner's health probe. Tokens are only ever sent as the runner header,
    never returned in a term, printed or logged."""
    from urllib.parse import urlparse
    names: list[str] = []
    endpoints: list[tuple[str, str]] = []
    reg = Path(os.environ.get("BENCH_RUNNER_CONFIG_FILE")
               or REPO_ROOT / "data" / "runner-connection.json")
    try:
        data = json.loads(reg.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    if isinstance(data, dict):
        names.append(str(data.get("active_id") or ""))
        for runner in data.get("runners") or []:
            if not isinstance(runner, dict):
                continue
            names += [str(runner.get("id") or ""), str(runner.get("name") or "")]
            url = str(runner.get("url") or "")
            host = urlparse(url).hostname or ""
            # Dotless LAN names only: a public domain is the site itself.
            if host and "." not in host:
                names.append(host)
            if url.startswith(("http://", "https://")):
                endpoints.append((url.rstrip("/"), str(runner.get("token") or "")))
    hub = Path.home() / ".blender-bench" / "hub.toml"
    try:
        import tomllib
        conf = tomllib.loads(hub.read_text(encoding="utf-8"))
        table = conf.get("runners")
        if isinstance(table, dict):
            names += list(table)
            base = os.environ.get(HUB_URL_ENV, _DEFAULT_HUB_URL).rstrip("/")
            token = str(conf.get("operator_token") or "")
            endpoints += [(f"{base}/r/{rid}", token) for rid in table]
    except (OSError, ValueError):
        pass
    return names, endpoints


def _hosts_file() -> Path:
    return Path(os.environ.get(REDACT_HOSTS_ENV)
                or Path.home() / ".blender-bench" / "redact-hosts.json")


def _health_hostnames(endpoints: list[tuple[str, str]]) -> list[str]:
    """Machine names the runners report in /api/health 'hostname', learned
    into ~/.blender-bench/redact-hosts.json so a runner that is offline today
    is still known. Probed at most hourly (the gate runs several commands);
    BLENDERBENCH_REDACT_PROBE=0 uses only what was learned before."""
    path = _hosts_file()
    try:
        known = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(known, dict):
            known = {}
    except (OSError, ValueError):
        known = {}
    hosts = dict(known.get("hosts") or {})
    fresh = time.time() - float(known.get("probed_at") or 0) < _PROBE_TTL_S
    if endpoints and not fresh and os.environ.get(REDACT_PROBE_ENV, "1") != "0":
        import urllib.request
        from concurrent.futures import ThreadPoolExecutor

        def probe(endpoint: tuple[str, str]) -> tuple[str, str]:
            url, token = endpoint
            request = urllib.request.Request(url + "/api/health")
            if token:
                request.add_header("X-Blender-Bench-Token", token)
            try:
                with urllib.request.urlopen(request, timeout=4) as response:
                    body = json.loads(response.read(65536).decode("utf-8"))
                return url, str(body.get("hostname") or "") if isinstance(body, dict) else ""
            except Exception:
                return url, ""
        with ThreadPoolExecutor(max_workers=8) as pool:
            for url, name in pool.map(probe, endpoints):
                if name:
                    hosts[url] = name
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps({"probed_at": time.time(), "hosts": hosts},
                                       indent=1), encoding="utf-8")
        except OSError:
            pass
    return [str(v) for v in hosts.values()]


def _registry_terms() -> list[str]:
    """Runner names, LAN hostnames and the hostnames runners report."""
    names, endpoints = _runner_endpoints()
    return names + _health_hostnames(endpoints)


def _identity_terms(root: Path | None = None) -> list[str]:
    """Machine and runner names to redact as whole words: this PC's hostname,
    the runner registry and hub (ids, and the hostname each runner reports in
    /api/health, remembered in ~/.blender-bench/redact-hosts.json),
    BLENDERBENCH_REDACT_TERMS (comma or space separated),
    ~/.blender-bench/redact-terms.txt (one per line), and every host field in
    the staged metrics.json files. A runner whose health endpoint has never
    answered from this PC must be named in BLENDERBENCH_REDACT_TERMS."""
    values = [socket.gethostname(), os.environ.get("COMPUTERNAME", ""),
              *re.split(r"[,\s]+", os.environ.get(REDACT_TERMS_ENV, "")),
              *_registry_terms()]
    try:
        values += [line.split("#", 1)[0].strip() for line in
                   _REDACT_TERMS_FILE.read_text(encoding="utf-8").splitlines()]
    except OSError:
        pass
    if root is not None:
        for metrics in root.glob("**/metrics.json"):
            try:
                values += host_field_values(metrics.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError):
                pass
    return host_terms(values)


def _print_counts(label: str, totals: dict[str, int]) -> None:
    if totals:
        parts = ", ".join(f"{k}={v}" for k, v in sorted(totals.items()))
        print(f"{label} replacements: {parts}")


def _cmd_sanitize_transcripts(args) -> int:
    """Redact personal data (paths of any user, runner/repo roots, private
    IPs, emails, hostnames) and strip encrypted reasoning in staged
    transcripts, in place. Idempotent. --dry-run reports without writing."""
    root = Path(args.dir)
    if not root.is_dir():
        print(f"error: not a directory: {root}", file=sys.stderr)
        return 2
    repo_root = str(Path(args.repo_root).resolve())
    home = str(Path(args.home).resolve())
    terms = _identity_terms(root)
    dry = getattr(args, "dry_run", False)

    changed = 0
    skipped = 0
    totals: dict[str, int] = {}
    for path in _transcripts(root):
        tmp = path.with_suffix(".jsonl.tmp")
        dirty = False
        try:
            # Stream: transcripts start at ~480KB and grow with image payloads.
            with path.open("r", encoding="utf-8", newline="") as src, \
                    tmp.open("w", encoding="utf-8", newline="") as dst:
                for line in src:
                    redacted, counts = redact_text_counted(
                        line, terms=terms, repo_root=repo_root, home=home)
                    for kind, n in counts.items():
                        totals[kind] = totals.get(kind, 0) + n
                    clean = strip_encrypted_blobs(redacted)
                    dirty = dirty or clean != line
                    dst.write(clean)
        except (OSError, UnicodeDecodeError) as exc:
            tmp.unlink(missing_ok=True)
            # Not fatal here: the auditor fails closed on this same file.
            print(f"skip (unreadable, will be quarantined by audit): "
                  f"{path.parent.name} — {type(exc).__name__}", file=sys.stderr)
            skipped += 1
            continue
        if dirty and not dry:
            os.replace(tmp, path)
            changed += 1
            print(f"sanitized: {path.parent.name}")
        else:
            tmp.unlink(missing_ok=True)
            if dirty:
                changed += 1
                print(f"would sanitize: {path.parent.name}")
    _print_counts("sanitize-transcripts", totals)
    print(f"sanitize-transcripts: {changed} {'would change' if dry else 'changed'}, "
          f"{skipped} unreadable, {len(_transcripts(root))} scanned, "
          f"{len(terms)} identity term(s)")
    return 0


def _audit_file(path: Path, known: list[str],
                terms: list[str] | None = None) -> list[Finding]:
    """Findings for one transcript (credentials, then personal data left after
    sanitizing). Fails closed: unreadable == a finding."""
    findings: list[Finding] = []
    try:
        with path.open("r", encoding="utf-8", newline="") as fh:
            for lineno, line in enumerate(fh, start=1):
                for finding in [*scan_text(line, known),
                                *privacy_findings(line, terms or [])]:
                    findings.append(dataclass_replace(finding, line=lineno))
    except (OSError, UnicodeDecodeError) as exc:
        # A transcript we cannot read is a transcript we cannot vouch for.
        # Never echo the exception's payload — it may quote file content.
        return [Finding(0, UNREADABLE_PATTERN,
                        f"unreadable ({type(exc).__name__})")]
    return findings


def _cmd_audit_transcripts(args) -> int:
    """Scan the exact bytes that will ship. Read-only unless --quarantine."""
    root = Path(args.dir)
    if not root.is_dir():
        print(f"error: not a directory: {root}", file=sys.stderr)
        return 2
    known = known_secret_values(os.environ)
    terms = _identity_terms(root)

    flagged = 0
    scanned = 0
    for path in _transcripts(root):
        scanned += 1
        findings = _audit_file(path, known, terms)
        if not findings:
            continue
        flagged += 1
        run = path.parent.name
        print(f"FINDING {run}: {len(findings)} match(es)")
        for finding in findings[:_MAX_REPORTED]:
            print(f"  line {finding.line}: {finding.pattern} — "
                  f"{finding.excerpt}")
        if len(findings) > _MAX_REPORTED:
            print(f"  ... and {len(findings) - _MAX_REPORTED} more")

        if args.quarantine:
            marker = path.parent / WITHHELD_NAME
            try:
                path.unlink()
                marker.write_text(
                    json.dumps(findings[0].as_marker(), ensure_ascii=False),
                    encoding="utf-8")
            except OSError as exc:
                # Could not withhold it — refuse to green-light the deploy.
                print(f"error: failed to quarantine {run}: "
                      f"{type(exc).__name__}", file=sys.stderr)
                return 1
            print(f"  quarantined: removed {TRANSCRIPT_NAME}, "
                  f"wrote {WITHHELD_NAME}")

    if args.quarantine:
        print(f"audit-transcripts: {scanned} scanned, {flagged} quarantined")
        return 0
    print(f"audit-transcripts: {scanned} scanned, {flagged} with findings")
    return 1 if flagged else 0


_GLB_JSON = 0x4E4F534A


def _glb_json(path: Path) -> tuple[str, int] | None:
    """The JSON chunk of a glTF binary (names, extras, image uris: the text a
    GLB can leak) and its byte length; None when 'path' is not a readable GLB
    v2. Reads only the header and that chunk, never the mesh payload."""
    import struct
    try:
        with path.open("rb") as fh:
            head = fh.read(20)
            if len(head) < 20:
                return None
            magic, version, _total, size, kind = struct.unpack("<4sIIII", head)
            if magic != b"glTF" or version != 2 or kind != _GLB_JSON:
                return None
            data = fh.read(size)
        if len(data) != size:
            return None
        return data.decode("utf-8"), size
    except (OSError, UnicodeDecodeError):
        return None


def _rewrite_glb_json(path: Path, old_size: int, text: str) -> None:
    """Replace the JSON chunk (space-padded to 4 bytes, as the spec asks),
    keeping the binary chunk byte for byte; atomic via tmp + rename."""
    import struct
    data = text.encode("utf-8")
    data += b" " * (-len(data) % 4)
    with path.open("rb") as fh:
        fh.seek(20 + old_size)
        rest = fh.read()
    total = 12 + 8 + len(data) + len(rest)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(struct.pack("<4sII", b"glTF", 2, total)
                    + struct.pack("<II", len(data), _GLB_JSON) + data + rest)
    os.replace(tmp, path)


def _staged_glbs(root: Path) -> list[Path]:
    return sorted(p for p in root.glob("*/**/*.glb") if p.is_file())


def _cmd_sanitize_artifacts(args) -> int:
    """Redact personal data and credential shapes in every staged text
    artifact that is not a transcript (metrics.json, capture_result.json,
    splat views/status, ...), in place. A JSON file that parsed before must
    still parse after, or the command fails. --dry-run reports only."""
    root = Path(args.dir)
    if not root.is_dir():
        print(f"error: not a directory: {root}", file=sys.stderr)
        return 2
    repo_root = str(Path(args.repo_root).resolve())
    home = str(Path(args.home).resolve())
    terms = _identity_terms(root)
    known = known_secret_values(os.environ)
    dry = getattr(args, "dry_run", False)
    files = _artifact_text_files(root)
    changed = skipped = broken = 0
    totals: dict[str, int] = {}
    for path in files:
        rel = path.relative_to(root).as_posix()
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            # Not fatal here: audit-artifacts fails closed on this same file.
            print(f"skip (unreadable, will be caught by audit): {rel} — "
                  f"{type(exc).__name__}", file=sys.stderr)
            skipped += 1
            continue
        clean, counts = redact_text_counted(
            text, terms=terms, repo_root=repo_root, home=home,
            secrets=True, known=known)
        if clean == text:
            continue
        for kind, n in counts.items():
            totals[kind] = totals.get(kind, 0) + n
        if path.suffix.lower() == ".json":
            try:
                json.loads(text)
                parsed_before = True
            except ValueError:
                parsed_before = False
            if parsed_before:
                try:
                    json.loads(clean)
                except ValueError:
                    print(f"error: redaction broke JSON in {rel}", file=sys.stderr)
                    broken += 1
                    continue
        changed += 1
        if dry:
            print(f"would sanitize: {rel}")
            continue
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(clean, encoding="utf-8", newline="")
        os.replace(tmp, path)
        print(f"sanitized: {rel}")
    # GLB JSON chunks (node/material/image names, extras, uris): same rules,
    # rewritten in place when that stays valid JSON; anything else is left for
    # audit-artifacts, which fails closed on it.
    glbs = _staged_glbs(root)
    for path in glbs:
        rel = path.relative_to(root).as_posix()
        chunk = _glb_json(path)
        if chunk is None:
            continue
        text, size = chunk
        clean, counts = redact_text_counted(
            text, terms=terms, repo_root=repo_root, home=home,
            secrets=True, known=known)
        if clean == text:
            continue
        try:
            json.loads(clean)
        except ValueError:
            print(f"error: redaction broke the JSON chunk of {rel}", file=sys.stderr)
            broken += 1
            continue
        for kind, n in counts.items():
            totals[kind] = totals.get(kind, 0) + n
        changed += 1
        if dry:
            print(f"would sanitize: {rel}")
            continue
        _rewrite_glb_json(path, size, clean)
        print(f"sanitized: {rel}")
    _print_counts("sanitize-artifacts", totals)
    print(f"sanitize-artifacts: {changed} {'would change' if dry else 'changed'}, "
          f"{skipped} unreadable, {len(files)} text + {len(glbs)} GLB scanned")
    return 1 if broken else 0


def _cmd_audit_artifacts(args) -> int:
    """Scan every staged non-transcript text artifact for personal data and
    credentials. READ-ONLY and fatal on any finding: metrics and capture files
    cannot be withheld (the site needs them), and a leftover after
    sanitize-artifacts means the sanitizer is broken."""
    root = Path(args.dir)
    if not root.is_dir():
        print(f"error: not a directory: {root}", file=sys.stderr)
        return 2
    terms = _identity_terms(root)
    known = known_secret_values(os.environ)
    flagged = 0
    files = _artifact_text_files(root)
    for path in files:
        rel = path.relative_to(root).as_posix()
        try:
            text = path.read_text(encoding="utf-8")
            findings = [*scan_text(text, known), *privacy_findings(text, terms)]
        except (OSError, UnicodeDecodeError) as exc:
            findings = [Finding(0, UNREADABLE_PATTERN,
                                f"unreadable ({type(exc).__name__})")]
        if not findings:
            continue
        flagged += 1
        print(f"FINDING {rel}: {len(findings)} match(es)")
        for finding in findings[:_MAX_REPORTED]:
            print(f"  line {finding.line}: {finding.pattern} — {finding.excerpt}")
        if len(findings) > _MAX_REPORTED:
            print(f"  ... and {len(findings) - _MAX_REPORTED} more")
    glbs = _staged_glbs(root)
    for path in glbs:
        rel = path.relative_to(root).as_posix()
        chunk = _glb_json(path)
        if chunk is None:
            # A GLB we cannot read is a GLB we cannot vouch for.
            findings = [Finding(0, UNREADABLE_PATTERN, "unreadable GLB JSON chunk")]
        else:
            findings = [*scan_text(chunk[0], known), *privacy_findings(chunk[0], terms)]
        if not findings:
            continue
        flagged += 1
        print(f"FINDING {rel}: {len(findings)} match(es)")
        for finding in findings[:_MAX_REPORTED]:
            print(f"  {finding.pattern} — {finding.excerpt}")
    print(f"audit-artifacts: {len(files)} text + {len(glbs)} GLB scanned, "
          f"{flagged} with findings")
    return 1 if flagged else 0


def _render_pngs(root: Path) -> list[Path]:
    """Every published PNG: `<dir>/*/renders/**/*.png` and the content-addressed
    `<dir>/*/screenshots/*.png` sidecars. Recursive under renders/: frames nest.

    Screenshots are Blender window grabs whose titlebar can carry the .blend
    path, so they get the same metadata strip as any other shipped PNG."""
    return sorted([*root.glob(f"*/{RENDERS_DIR}/**/*.png"),
                   *root.glob(f"*/{SCREENSHOTS_DIR}/**/*.png"),
                   *root.glob(f"*/{SPLAT_DIR}/**/*.png")])


def _render_files(root: Path) -> list[Path]:
    """EVERY file under `<dir>/*/renders/` or `<dir>/*/screenshots/`, whatever
    its extension.

    Deliberately not filtered to *.png. The auditor's job is to prove absence
    across the whole channel, not to check the file types we remembered to
    think about — .webm, capture_result.json and whatever ships next are all
    bytes on a public URL. Screenshots are in scope for the same reason.
    """
    # Both channels recursive: the publish copy is `cp -r`, so the scan depth
    # must match or a nested file would ship unsanitized and unaudited.
    return sorted(
        p for pattern in (f"*/{RENDERS_DIR}/**/*", f"*/{SCREENSHOTS_DIR}/**/*", f"*/{SPLAT_DIR}/**/*")
        for p in root.glob(pattern) if p.is_file())


def _sanitize_splat_views(root: Path) -> int:
    """Drop the runner's `scene` (.blend path, embeds the model slug) from every staged
    `<run>/splat/views.json`. Returns how many files changed. A views.json that does not
    parse is left alone: the auditor scans it and fails closed if it carries a path."""
    changed = 0
    for path in sorted(root.glob(f"*/{SPLAT_DIR}/views.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and "scene" in data:
            del data["scene"]
            tmp = path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(data, indent=1), encoding="utf-8")
            os.replace(tmp, path)
            changed += 1
    return changed


def _cmd_sanitize_renders(args) -> int:
    """Strip PNG metadata chunks from staged renders (and splat PNGs), in place; drop the
    .blend path from staged splat/views.json. Idempotent."""
    root = Path(args.dir)
    if not root.is_dir():
        print(f"error: not a directory: {root}", file=sys.stderr)
        return 2

    changed = 0
    skipped = 0
    pngs = _render_pngs(root)
    for path in pngs:
        try:
            data = path.read_bytes()
            clean = strip_png_metadata(data)
            if clean != data:
                # Write via tmp + replace: a crash mid-write must not leave a
                # truncated PNG on the stage.
                tmp = path.with_suffix(".png.tmp")
                tmp.write_bytes(clean)
                os.replace(tmp, path)
                changed += 1
        except OSError as exc:
            # Not fatal here: the auditor scans this same file and fails closed.
            print(f"skip (unreadable, will be caught by audit): "
                  f"{path.parent.name}/{path.name} — {type(exc).__name__}",
                  file=sys.stderr)
            skipped += 1
    changed += _sanitize_splat_views(root)
    print(f"sanitize-renders: {changed} changed, {skipped} unreadable, "
          f"{len(pngs)} scanned")
    return 0


def _audit_render_file(path: Path, known: list[str],
                       paths: list[tuple[str, re.Pattern[str]]],
                       terms: list[str] | None = None) -> list[Finding]:
    """Findings for one render file. Fails closed: unreadable == a finding."""
    try:
        data = path.read_bytes()
    except OSError as exc:
        # Never echo the exception's payload — it may quote file content.
        return [Finding(0, UNREADABLE_RENDER_PATTERN,
                        f"unreadable ({type(exc).__name__})")]

    # latin-1 maps every byte 0x00-0xFF to exactly one char and never raises,
    # so this is a lossless view of the RAW BYTES as text — not a decode that
    # could skip what it fails to parse. Paths and keys are ASCII, so they
    # survive it whether they were written latin-1 (tEXt), UTF-8 (iTXt), or
    # sitting in the middle of a deflate stream.
    text = data.decode("latin-1")

    findings: list[Finding] = []
    for value in known:
        offset = text.find(value)
        if offset >= 0:
            findings.append(Finding(0, KNOWN_VALUE_PATTERN,
                                    f"{redact_excerpt(value)} @ byte {offset}"))
            break
    for name, regex in paths:
        match = regex.search(text)
        if match:
            findings.append(
                Finding(0, name, f"{redact_excerpt(match.group(0))} "
                                 f"@ byte {match.start()}"))
    # Any user's paths, private IPs and hostnames, not just this PC's.
    findings += privacy_findings(text, terms or [], binary=True)
    return findings


def _cmd_audit_renders(args) -> int:
    """Scan the exact bytes that will ship. READ-ONLY, and always fatal.

    No --quarantine counterpart, by design: see render_safety's module docstring.
    A render cannot be withheld (the site needs it), and a path that survived the
    stripper means the stripper is broken — so we abort the publish instead of
    shipping around it.
    """
    root = Path(args.dir)
    if not root.is_dir():
        print(f"error: not a directory: {root}", file=sys.stderr)
        return 2
    known = known_secret_values(os.environ)
    paths = path_patterns(str(Path(args.repo_root).resolve()),
                          str(Path(args.home).resolve()))
    terms = _identity_terms(root)

    flagged = 0
    scanned = 0
    for path in _render_files(root):
        scanned += 1
        findings = _audit_render_file(path, known, paths, terms)
        if not findings:
            continue
        flagged += 1
        print(f"FINDING {path.parent.name}/{path.name}: "
              f"{len(findings)} match(es)")
        for finding in findings[:_MAX_REPORTED]:
            print(f"  {finding.pattern} — {finding.excerpt}")
        if len(findings) > _MAX_REPORTED:
            print(f"  ... and {len(findings) - _MAX_REPORTED} more")

    print(f"audit-renders: {scanned} scanned, {flagged} with findings")
    return 1 if flagged else 0


def _rerender_targets(config, run_id: str | None,
                      task_id: str | None) -> list[Path]:
    if run_id:
        candidate = (config.runs_root / run_id).resolve()
        if candidate.parent != config.runs_root.resolve():
            raise ValueError("run must be a run id, not a path")
        return [candidate]
    targets = []
    for path in sorted(config.runs_root.iterdir()):
        metrics_path = path / "metrics.json"
        if not path.is_dir() or not metrics_path.is_file():
            continue
        try:
            metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if metrics.get("task") == task_id:
            targets.append(path)
    return targets


def _cmd_reprice(args) -> int:
    from .reprice import reprice_run

    try:
        config = load_config(Path(args.config))
    except Exception as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2
    root = Path(config.runs_root)
    paths = [root / args.run] if args.run else sorted(
        p.parent for p in root.glob("*/metrics.json"))
    priced = 0
    for path in paths:
        if not (path / "metrics.json").is_file():
            print("error: %s has no metrics.json" % path.name, file=sys.stderr)
            return 2
        metrics = json.loads((path / "metrics.json").read_text(encoding="utf-8"))
        if metrics.get("cost_usd") is not None or not (metrics.get("tokens_in") or 0):
            continue  # priced already, or never billed
        result = reprice_run(path, write=not args.dry_run)
        if result.cost_usd is None:
            print("unpriced: %s (%s)" % (result.run_id, result.note))
        else:
            priced += 1
            print("%s %s: $%.4f over %d calls" % (
                "would price" if args.dry_run else "priced", result.run_id,
                result.cost_usd, result.calls))
    print("%d run(s) %s" % (priced, "priceable" if args.dry_run else "repriced"))
    return 0


def _cmd_rerender(args) -> int:
    try:
        config = load_config(Path(args.config))
        targets = _rerender_targets(config, args.run, args.task)
    except Exception as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2
    if not targets:
        print("no matching saved runs", file=sys.stderr)
        return 2

    for path in targets:
        if not (path / "scene.blend").is_file():
            print("skip: %s (scene.blend missing)" % path.name)
        else:
            print(("would rerender: " if args.dry_run else "rerendering: ")
                  + path.name)
    if args.dry_run:
        return 0

    from . import jobs

    failed = 0
    for path in targets:
        if not (path / "scene.blend").is_file():
            failed += 1
            continue
        try:
            result = jobs.run_job("rerender", path, {"timeout": args.timeout},
                                config_path=args.config)
        except Exception as exc:
            failed += 1
            print("FAILED %s: %s" % (path.name, exc), file=sys.stderr)
            continue
        print("rerendered: %s" % result["run_id"])
        # rerender replaces renders/ wholesale and drops the orbit key from
        # metrics, so any existing orbit.webm is gone — never left stale.
        if result["orbit_dropped"]:
            print("  note: orbit video dropped by rerender; regenerate with:"
                  " bench orbit-video --run %s" % result["run_id"])
    print("rerender: %s succeeded, %s failed" %
          (len(targets) - failed, failed))
    return 1 if failed else 0


def _cmd_fetch_assets(args) -> int:
    from .task_assets import (FetchError, all_manifests, fetch_assets,
                              load_manifest, manifest_for)

    try:
        config = load_config(Path(args.config))
        if args.task:
            path = manifest_for(args.task, config.tasks_root)
            if path is None:
                raise ValueError(
                    f"no {args.task}/fetch.yaml under {config.tasks_root / '_assets'}")
            paths = [path]
        else:
            paths = all_manifests(config.tasks_root)
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    if not paths:
        print("fetch-assets: nothing to fetch")
        return 0
    failed = 0
    for path in paths:
        try:
            manifest = load_manifest(path)
            status = fetch_assets(manifest, config.blender_exe, force=args.force)
        except (FetchError, ValueError, OSError, subprocess.SubprocessError) as exc:
            print(f"FAILED {path.parent.name}: {exc}", file=sys.stderr)
            failed += 1
            continue
        print(f"{manifest.id}: {status} ({manifest.fetched_dir})")
    return 1 if failed else 0


def _cmd_migrate_modes(args) -> int:
    from .migrate_modes import migrate_runs

    try:
        config = load_config(Path(args.config))
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    scanned, changed = migrate_runs(config.runs_root, dry_run=args.dry_run)
    verb = "would update" if args.dry_run else "updated"
    print(f"migrate-modes: {scanned} scanned, {verb} {changed}")
    return 0


def _cmd_camera_sidecar(args) -> int:
    from concurrent.futures import ThreadPoolExecutor

    from . import jobs
    config = load_config(Path(args.config))
    root = config.runs_root
    paths = ([root / args.run] if args.run else sorted(
        p for p in root.iterdir() if p.is_dir() and not p.name.startswith(("_", "."))))

    def one(path):
        try:
            r = jobs.run_job("camera-sidecar", path, {"force": args.force},
                              config_path=args.config)
            return path.name, r["status"], r["source"], r["detail"]
        except Exception as exc:
            return path.name, "failed", None, str(exc)

    with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        results = list(pool.map(one, paths))
    counts = {}
    for rid, status, source, detail in results:
        if status != "skipped":
            print("%s %s [%s] %s" % (status, rid, source, detail or ""))
        key = status if status != "written" else "written:" + str(source)
        counts[key] = counts.get(key, 0) + 1
    print("camera-sidecar: %s" % counts)
    return 1 if any(r[1] == "failed" for r in results) else 0


def splat_share_default_mb() -> float:
    from .splat_share import DEFAULT_MAX_MB
    return DEFAULT_MAX_MB


def _cmd_splat(args) -> int:
    """One run through the splat job, in this process (no queue, no preemption): for debugging a
    runner by hand. Batches go through the runner queue (POST /api/jobs type splat)."""
    from . import jobs
    config = load_config(Path(args.config))
    params = {"steps": args.steps, "views": args.views, "resolution": args.resolution,
              "hero_budget": args.hero_budget, "force": args.force, "planner": args.planner}
    try:
        result = jobs.run_job("splat", config.runs_root / args.run, params,
                              progress=lambda m: print(m, flush=True), config_path=args.config)
    except Exception as exc:
        print(f"splat failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=1, default=str))
    return 0


def _cmd_splat_4d(args) -> int:
    """One run's full 4D splat (runs/<id>/splat4d/) in this process, or queued on a console with --console-url;
    --budget only prints the GPU-hour estimate of the chosen settings."""
    from . import jobs
    params = {"frames": args.frames, "cams": args.cams, "heldout": args.heldout, "res": args.res, "samples": args.samples,
              "per_frame": args.per_frame, "iterations": args.iterations, "n_max": args.n_max,
              "max_train_hours": args.max_train_hours, "checkpoint_every": args.checkpoint_every,
              "background": False if args.no_background else None, "bg_views": args.bg_views, "bg_steps": args.bg_steps,
              "keep_work": True if args.keep_work else None, "force": True if args.force else None,
              "cpu": True if args.cpu else None}
    params = {k: v for k, v in params.items() if v is not None}
    if args.budget:
        from .splat4d import Splat4dParams, default_budget
        print(json.dumps(default_budget(Splat4dParams.from_params(params), args.budget_frames), indent=1))
        return 0
    if args.console_url:
        from .splat_suite import TOKEN_ENV, _post_json  # the suite's queueing path (token header, HTTP errors)
        body = {"type": "splat-4d", "subject": {"runs": [args.run_id]}, "params": params}
        try:
            reply = _post_json(args.console_url.rstrip("/") + "/api/jobs", body, os.environ.get(TOKEN_ENV))
        except Exception as exc:  # noqa: BLE001
            print(f"splat-4d: queueing failed: {exc}", file=sys.stderr)
            return 1
        print(json.dumps(reply, indent=1))
        return 0
    config = load_config(Path(args.config))
    try:
        result = jobs.run_job("splat-4d", config.runs_root / args.run_id, params,
                              progress=lambda m: print(m, flush=True), config_path=args.config)
    except Exception as exc:
        print(f"splat-4d failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=1, default=str))
    return 0 if result.get("verdict") in ("done", "no-motion", None) else 1


def _cmd_splat_upgrade(args) -> int:
    """One run's in-place splat upgrade (more views, continued training), in this process; queue it on a runner
    with POST /api/jobs type splat-upgrade (or --console-url here)."""
    from . import jobs
    params = {"views": args.views, "steps": args.steps, "resolution": args.resolution, "samples": args.samples,
              "growth_steps": args.growth_steps, "error_frac": args.error_frac, "error_probes": args.error_probes,
              "error_probe_minutes": args.error_probe_minutes, "force": args.force}
    if args.marked:  # the views marked weak in the viewer (runs/<id>/splat/anchors.json), planned around
        if len(args.run) != 1:
            print("splat-upgrade: --marked takes exactly one --run (each run has its own marked views)", file=sys.stderr)
            return 2
        from . import splat_anchors
        params["anchors"] = [{k: v for k, v in a.items() if k != "created_at"}
                             for a in splat_anchors.active(splat_anchors.load(load_config(Path(args.config)).runs_root / args.run[0]))] or None
    if args.plan:
        from .splat_upgrade import plan_upgrade
        config = load_config(Path(args.config))
        for run in args.run:
            print(json.dumps(plan_upgrade(config.runs_root / run, params, config), indent=1, default=str))
        return 0
    if args.console_url:
        from .splat_suite import TOKEN_ENV, _post_json  # the suite's queueing path (token header, HTTP errors)
        body = {"type": "splat-upgrade", "subject": {"runs": args.run},
                "params": {k: v for k, v in params.items() if v is not None}}
        try:
            reply = _post_json(args.console_url.rstrip("/") + "/api/jobs", body, os.environ.get(TOKEN_ENV))
        except Exception as exc:  # noqa: BLE001
            print(f"splat-upgrade: queueing failed: {exc}", file=sys.stderr)
            return 1
        print(json.dumps(reply, indent=1))
        return 0
    if len(args.run) != 1:
        print("splat-upgrade: one --run at a time in this process (use --console-url to queue several)",
              file=sys.stderr)
        return 2
    config = load_config(Path(args.config))
    try:
        result = jobs.run_job("splat-upgrade", config.runs_root / args.run[0], params,
                              progress=lambda m: print(m, flush=True), config_path=args.config)
    except Exception as exc:
        print(f"splat-upgrade failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=1, default=str))
    return 0


_SPLAT_KNOB_FLAGS = ("samples", "denoise", "hires_frac", "hires_res", "volumes", "lpips_weight", "max_splats",
                     "growth_grad_threshold", "growth_select_fraction", "growth_stop_iter", "refine_every", "w_hero_nb", "w_idle",
                     "hero_cap", "prune", "prune_min_opacity")


def _cmd_splat_share(args) -> int:
    """Pack finished splats into single shareable HTML files (CPU only: conversion, no training)."""
    from . import splat_share
    config = load_config(Path(args.config))
    runs_root = Path(args.runs_dir or os.environ.get("BENCH_RUNS_DIR") or config.runs_root)
    ids = list(args.run)
    if args.task:
        ids += sorted(p.name for p in runs_root.glob(f"{args.task}__*") if p.is_dir() and p.name not in ids)
    if not ids:
        print("splat-share: give run ids or --task", file=sys.stderr)
        return 2
    out_dir = Path(args.out) if args.out else runs_root / "_share"
    made, failed = [], 0
    for rid in ids:
        run = runs_root / rid
        why = splat_share.finished_splat(run) if run.is_dir() else "no such run"
        if why and args.task and rid not in args.run:
            print(f"skip {rid}: {why}")
            continue
        try:
            res = splat_share.share_run(run, out_dir, config, max_mb=args.max_mb, level=args.level,
                                        sh_bands=args.sh, animate=args.animate, sky=not args.no_sky,
                                        progress=lambda m: print(m, flush=True))
        except splat_share.ShareError as exc:
            print(f"splat-share failed: {exc}", file=sys.stderr)
            failed += 1
            continue
        made.append(res)
        print(f"wrote {res.path} ({res.bytes / 1e6:.1f} MB, level {res.level}, {res.splats:,} splats, "
              f"sky {'yes' if res.sky else 'no'})")
    print(f"{len(made)} file(s) in {out_dir}")
    return 1 if failed or not made else 0


def _cmd_splat_bench_suite(args) -> int:
    """Queue the benchmark runs x variants on the runner (POST /api/jobs) and/or write the aggregate report."""
    from . import splat_suite as ss
    config = load_config(Path(args.config))
    runs = [r for r in args.runs.split(",") if r] if args.runs else ss.SUITES.get(args.suite)
    if not runs:
        print(f"unknown suite {args.suite!r} (known: {', '.join(ss.SUITES)}; or pass --runs)", file=sys.stderr)
        return 2
    if args.list:
        print(json.dumps({"suites": ss.SUITES, "variants": ss.VARIANTS}, indent=1))
        return 0
    names = [v for v in (args.variants or "").split(",") if v]
    if not names:
        print("--variants a,b,... is required (see --list)", file=sys.stderr)
        return 2
    overrides = {}
    for kv in args.param or []:
        k, _, v = kv.partition("=")
        overrides[k] = json.loads(v) if v and v[0] in "0123456789-tfn[{\"" else v
    try:
        variants = ss.resolve_variants(names, overrides)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    code = 0
    if not args.report_only:
        requests = ss.job_requests(runs, variants)
        if args.dry_run:
            print(json.dumps(requests, indent=1))
        else:
            results = ss.queue_jobs(requests, args.console_url)
            failed = [r for r in results if not r["ok"]]
            print(f"queued {len(results) - len(failed)} of {len(results)} splat-bench jobs on {args.console_url}")
            for r in failed:
                print(f"  refused {r['job']}: {r['error']}", file=sys.stderr)
            code = 1 if failed else 0
    if args.report or args.report_only:
        report = ss.aggregate(config.runs_root, runs, names, suite=args.suite, baseline=args.baseline)
        out = ss.write_report(report, Path(args.out) if args.out else ss.report_path(config.runs_root, args.suite))
        done = {v: f"{d['runs_done']}/{d['runs_total']}" for v, d in report["variants"].items()}
        print(f"report {out}: runs done per variant {done}")
    return code


def _cmd_splat_bench(args) -> int:
    """One run x one planner variant through the splat-bench job, in this process (no queue, no preemption);
    the Renderbox batch goes through the runner queue (POST /api/jobs type splat-bench)."""
    from . import jobs
    config = load_config(Path(args.config))
    params = {"variant": args.variant, "planner": args.planner, "planner_opts": args.planner_opts,
              "views": args.views, "steps": args.steps, "resolution": args.resolution, "probes": args.probes,
              "probe_res": args.probe_res, "probe_samples": args.probe_samples, "probe_seed": args.probe_seed,
              "force": args.force}
    for name in _SPLAT_KNOB_FLAGS:
        value = getattr(args, name)
        if value is not None:
            params[name] = value
    try:
        result = jobs.run_job("splat-bench", config.runs_root / args.run, params,
                              progress=lambda m: print(m, flush=True), config_path=args.config)
    except Exception as exc:
        print(f"splat-bench failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=1, default=str))
    return 0


def _cmd_optimize_glb(args) -> int:
    from . import jobs
    from .glb_optimize import discover_runs

    try:
        config = load_config(Path(args.config))
    except Exception as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2
    root = Path(args.runs_root).resolve() if args.runs_root else config.runs_root.resolve()
    if args.run:
        if Path(args.run).name != args.run:
            print("error: run must be a run id, not a path", file=sys.stderr)
            return 2
        run = root / args.run
        if not run.is_dir():
            run = root / "_archive" / args.run
        if not run.is_dir():
            print("error: run not found: %s" % args.run, file=sys.stderr)
            return 2
        runs = [run]
    else:
        runs = discover_runs(root)
    counts = {"optimized": 0, "skipped": 0, "no-glb": 0, "failed": 0}
    for run in runs:
        try:
            result = jobs.run_job("optimize-glb", run, {"force": args.force},
                                config_path=args.config)
        except RuntimeError as exc:
            counts["failed"] += 1
            print("FAILED %s: %s" % (run.name, exc), file=sys.stderr)
            continue
        counts[result["status"]] += 1
        if result["status"] == "optimized":
            print("optimized %s: %s" % (run.name, ", ".join(
                "%s %.1f MB" % (k, v / 1e6) for k, v in result.get("outputs", {}).items())))
    print("optimize-glb: %(optimized)d optimized, %(skipped)d up to date, "
          "%(no-glb)d without GLBs, %(failed)d failed" % counts)
    return 1 if counts["failed"] else 0


def _cmd_material_preview(args) -> int:
    try:
        config = load_config(Path(args.config))
        root = config.runs_root.resolve()
        run_path = (root / args.run).resolve()
        if Path(args.run).name != args.run or run_path.parent != root:
            raise ValueError("run id must name one direct child of runs_root")
        if not run_path.is_dir():
            raise ValueError(f"run not found: {args.run}")
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    from . import jobs

    print(f"baking material preview: {args.run}")
    try:
        result = jobs.run_job("material-preview", run_path,
                              {"resolution": args.resolution, "timeout": args.timeout}, config_path=args.config)
    except Exception as exc:
        print(f"FAILED {args.run}: {exc}", file=sys.stderr)
        return 1
    if result["status"] == "skipped":
        print(f"preview: skipped ({result['reason']})")
        return 0
    if result["status"] == "not_needed":
        print("preview: not needed (materials are already glTF-compatible)")
    else:
        print(f"preview: {result['output']}")
    print(f"report: {result['report']}")
    return 0


def _cmd_orbit_video(args) -> int:
    try:
        config = load_config(Path(args.config))
        root = config.runs_root.resolve()
        run_path = (root / args.run).resolve()
        if Path(args.run).name != args.run or run_path.parent != root:
            raise ValueError("run id must name one direct child of runs_root")
        if not run_path.is_dir():
            raise ValueError(f"run not found: {args.run}")
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    from . import jobs

    params = {"frames": args.frames, "fps": args.fps, "resolution": args.resolution,
              "samples": args.samples, "margin": args.margin, "timeout": args.timeout,
              "neutral_lighting": args.neutral_lighting}
    print(f"rendering orbit video: {args.run}")
    try:
        result = jobs.run_job(
            "orbit-video", run_path, params, config_path=args.config,
            # the task-resolution warning must precede the (long) render, as before
            progress=lambda m: print(m, file=sys.stderr) if m.startswith("warning:") else None)
    except Exception as exc:
        print(f"FAILED {args.run}: {exc}", file=sys.stderr)
        return 1
    if result["status"] == "disabled":
        print("orbit: disabled in [capture] config (orbit_enabled = false)")
        return 0
    if result["status"] == "not_needed":
        print("orbit: not needed (no renderable geometry)")
    else:
        print(f"orbit: {result['video']} ({result['frames']} frames, "
              f"camera={result['camera']})")
    print(f"report: {result['report']}")
    return 0


def _cmd_prune_frames(args) -> int:
    """Delete per-frame PNG dirs whose verified webm exists (see prune_frames)."""
    from .prune_frames import prune_frames

    root = Path(args.runs_dir).resolve()
    if not root.is_dir():
        print("error: not a directory: %s" % root, file=sys.stderr)
        return 2
    report = prune_frames(root, dry_run=args.dry_run,
                          include_archive=args.include_archive)
    verb = "would remove" if args.dry_run else "removed"
    for e in report.entries:
        print("%s %s  %.2f MB" % (
            verb, e.path.relative_to(root).as_posix(), e.bytes / 1e6))
    for path, reason in report.skipped:
        print("kept %s (%s)" % (path, reason))
    print("prune-frames: %s %d dir(s), %.2f GB%s" % (
        verb, len(report.entries), report.total_bytes / 1e9,
        " [dry run]" if args.dry_run else ""))
    return 0


def _cmd_video_mp4(args) -> int:
    """Make the .mp4 twin of every animation/orbit .webm that lacks a current one (see video_mp4)."""
    from .video_mp4 import backfill_mp4

    if not args.run and not args.all:
        print("video-mp4: give run ids or --all", file=sys.stderr)
        return 2
    config = load_config(Path(args.config))
    root = Path(args.runs_dir or os.environ.get("BENCH_RUNS_DIR") or config.runs_root).resolve()
    if not root.is_dir():
        print("error: not a directory: %s" % root, file=sys.stderr)
        return 2
    report = backfill_mp4(root, None if args.all else list(args.run), dry_run=args.dry_run,
                          include_archive=args.include_archive, force=args.force,
                          force_synced=args.force_synced)
    verb = "would make" if args.dry_run else "made"
    for rid, runner in report.skipped_synced:
        print("skipped %s: owned by runner %s, run the backfill there (sync then pulls the MP4s)" % (
            rid, runner or "?"))
    for rid, why in report.problems:
        print("%s: %s" % (rid, why), file=sys.stderr)
    if args.force_synced and not args.dry_run and report.made:
        print("warning: --force-synced wrote into runs pulled from a runner; their next sync may report a conflict",
              file=sys.stderr)
    for rel in report.made:
        print("%s %s" % (verb, rel))
    for rel, why in report.failed:
        print("FAILED %s: %s" % (rel, why), file=sys.stderr)
    print("video-mp4: %s %d, up to date %d, failed %d (%d run(s) looked at, %d without a webm)%s" % (
        verb, len(report.made), len(report.up_to_date), len(report.failed),
        report.runs, report.runs_without_video, " [dry run]" if args.dry_run else ""))
    return 1 if report.failed or report.problems else 0


def _cmd_archive(args) -> int:
    """Retire a superseded-prompt run off the leaderboard, or list the archive."""
    try:
        config = load_config(Path(args.config))
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    if args.list:
        archived = list_archived(config.runs_root)
        if not archived:
            print("no archived runs")
            return 0
        for run in archived:
            print(f"{run.run_id}  {run.archived_at or '?'}  "
                  f"{run.reason or '(no reason recorded)'}")
        print(f"archive: {len(archived)} run(s)")
        return 0

    if not args.run or not args.reason:
        print("error: <run-id> and --reason are required (or pass --list)",
              file=sys.stderr)
        return 2
    try:
        result = archive_run(config.runs_root, args.run, args.reason)
    except ArchiveError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    print(f"archived: {result.run_id} -> {ARCHIVE_DIRNAME}/{result.run_id}")
    print(f"reason: {result.reason}")
    print(f"at: {result.archived_at}")
    return 0


def _strip_targets(target: Path) -> list[Path]:
    """Run dirs to strip: ``target`` itself if it holds a transcript, else every
    direct child that does. A runs root and a single run dir both just work."""
    if (target / TRANSCRIPT_NAME).is_file():
        return [target]
    return sorted(p.parent for p in _transcripts(target))


def _cmd_strip_transcript(args) -> int:
    """Rewrite existing transcripts to pull inline images into sidecars."""
    from . import jobs

    target = Path(args.target)
    if not target.is_dir():
        print(f"error: not a directory: {target}", file=sys.stderr)
        return 2
    targets = _strip_targets(target)
    if not targets:
        print(f"no {TRANSCRIPT_NAME} found under {target}", file=sys.stderr)
        return 2

    def _mb(n: int) -> str:
        return f"{n / 1_000_000:.1f} MB"

    failed = 0
    total_before = 0
    total_after = 0
    for run_dir in targets:
        try:
            res = jobs.run_job("strip-transcript", run_dir)
            before, after = res["bytes_before"], res["bytes_after"]
        except RuntimeError as exc:
            failed += 1
            print(f"FAILED {run_dir.name}: {exc}",
                  file=sys.stderr)
            continue
        total_before += before
        total_after += after
        print(f"stripped {run_dir.name}: {_mb(before)} -> {_mb(after)}")
    print(f"strip-transcript: {len(targets) - failed} stripped, {failed} failed, "
          f"{_mb(total_before)} -> {_mb(total_after)} total")
    return 1 if failed else 0


def _cmd_publish_manifest(args) -> int:
    """Write a per-run size manifest into every staged run, in place."""
    manifests = write_manifests(Path(args.stage))
    print(f"manifests: {len(manifests)}")
    return 0


def _cmd_publish_delta(args) -> int:
    """Print the upload/prune delta between a stage and the remote as JSON.

    stdout carries only the JSON payload on success — a shell script parses
    it — so all diagnostics go to stderr.
    """
    local = write_manifests(Path(args.stage))
    remote = read_remote_manifests(Path(args.remote).read_text(encoding="utf-8"))
    try:
        upload, prune = partition(local, remote)
    except ValueError as exc:
        print(f"publish-delta: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({"upload": upload, "prune": prune}))
    return 0


def _cmd_scan_public(args) -> int:
    from .public_scan import ALLOW_FILE, Allowances, PublicScanner, load_markers, local_credentials

    repo = Path(args.repo).resolve()
    allow_file = repo / ALLOW_FILE
    allowed = Allowances.parse(allow_file.read_text(encoding="utf-8")) if allow_file.is_file() else Allowances()
    credentials, markers = local_credentials(), load_markers()
    if args.require_markers and not markers:
        print("scan-public: no private markers file found, so names, PC paths and addresses cannot be checked")
        return 2
    scanner = PublicScanner(credentials, markers, allowed)
    try:
        if not args.files_only:
            scanner.scan_history(repo, args.rev)
        for name in args.file:
            scanner.scan_bytes(Path(name).read_bytes(), Path(name).name)
    except (OSError, RuntimeError) as exc:
        print(f"scan-public: could not finish: {exc}")
        return 2
    report = scanner.report
    for finding in sorted(report.findings):
        blob = f" (blob {finding.blob})" if finding.blob else ""
        print(f"FOUND {finding.pattern}: {finding.where}:{finding.line}{blob}")
    for name in sorted(report.not_inspected):
        print(f"NOT INSPECTED (compressed): {name}")
    print(f"scan-public: {report.checked} items checked against key shapes, {len(credentials)} local credentials "
          f"and {len(markers)} private markers; {len(report.findings)} problem(s)")
    return 1 if report.findings else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="bench")
    sub = parser.add_subparsers(dest="command", required=True)

    p_run = sub.add_parser("run", help="run one task with one contestant")
    p_run.add_argument("--task", required=True)
    p_run.add_argument("--contestant", required=True)
    p_run.add_argument("--rep", type=int, default=1)
    p_run.add_argument("--mode", default="full",
                       choices=["full", "oneshot", "3d"],
                       help="run mode (default: full)")
    p_run.add_argument("--source-run", default=None,
                       help="chained task or animate variant (<task>~animate): the run to start from "
                            "(default: the contestant's newest finished run of the base task)")
    p_run.add_argument("--dry-run", action="store_true",
                       help="check the launch is allowed and print the plan and prompt; start nothing, call no model")
    p_run.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_run.set_defaults(func=_cmd_run)

    p_res = sub.add_parser(
        "resume",
        help="continue a budget_exhausted run on its remaining budget (same conversation, same scene)")
    p_res.add_argument("run_id", help="run id under runs_root")
    p_res.add_argument("--dry-run", action="store_true",
                       help="only check the run is resumable and print what remains")
    p_res.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_res.set_defaults(func=_cmd_resume)

    p_doc = sub.add_parser("doctor", help="check environment readiness")
    p_doc.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_doc.set_defaults(func=_cmd_doctor)

    p_san = sub.add_parser(
        "sanitize-transcripts",
        help="normalize local paths in staged transcripts, in place")
    p_san.add_argument("dir")
    p_san.add_argument("--repo-root", default=str(REPO_ROOT))
    p_san.add_argument("--home", default=str(Path.home()))
    p_san.add_argument("--dry-run", action="store_true",
                       help="report what would change, write nothing")
    p_san.set_defaults(func=_cmd_sanitize_transcripts)

    p_sana = sub.add_parser(
        "sanitize-artifacts",
        help="redact personal data and credentials in staged non-transcript "
             "text files (metrics.json, capture/splat json), in place")
    p_sana.add_argument("dir")
    p_sana.add_argument("--repo-root", default=str(REPO_ROOT))
    p_sana.add_argument("--home", default=str(Path.home()))
    p_sana.add_argument("--dry-run", action="store_true",
                        help="report what would change, write nothing")
    p_sana.set_defaults(func=_cmd_sanitize_artifacts)

    p_auda = sub.add_parser(
        "audit-artifacts",
        help="scan staged non-transcript text files for personal data and "
             "secrets (read-only; exit 1 on find — never quarantines)")
    p_auda.add_argument("dir")
    p_auda.set_defaults(func=_cmd_audit_artifacts)

    p_aud = sub.add_parser(
        "audit-transcripts",
        help="scan staged transcripts for secrets (read-only; exit 1 on find)")
    p_aud.add_argument("dir")
    p_aud.add_argument(
        "--quarantine", action="store_true",
        help="withhold offending transcripts and exit 0 so the deploy proceeds")
    p_aud.set_defaults(func=_cmd_audit_transcripts)

    p_sanr = sub.add_parser(
        "sanitize-renders",
        help="strip metadata chunks from staged PNG renders, in place")
    p_sanr.add_argument("dir")
    p_sanr.set_defaults(func=_cmd_sanitize_renders)

    p_audr = sub.add_parser(
        "audit-renders",
        help="scan staged renders for local paths and secrets "
             "(read-only; exit 1 on find — renders never quarantine)")
    p_audr.add_argument("dir")
    p_audr.add_argument("--repo-root", default=str(REPO_ROOT))
    p_audr.add_argument("--home", default=str(Path.home()))
    p_audr.set_defaults(func=_cmd_audit_renders)

    p_rr = sub.add_parser(
        "rerender", help="re-capture saved scene.blend files without model calls")
    rr_group = p_rr.add_mutually_exclusive_group(required=True)
    rr_group.add_argument("--run", help="one run id under runs_root")
    rr_group.add_argument("--task", help="every saved run for this task id")
    p_rr.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_rr.add_argument("--timeout", type=float, default=3600,
                      help="per-scene Blender timeout in seconds")
    p_rr.add_argument("--dry-run", action="store_true",
                      help="list matching scenes without rendering")
    p_rr.set_defaults(func=_cmd_rerender)

    p_rp = sub.add_parser(
        "reprice",
        help="fill in cost_usd for unpriced runs from transcript usage "
             "(anthropic/openai routes)")
    p_rp.add_argument("--run", help="one run id under runs_root (default: every run)")
    p_rp.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_rp.add_argument("--dry-run", action="store_true",
                      help="print what would be priced without writing metrics")
    p_rp.set_defaults(func=_cmd_reprice)

    p_cs = sub.add_parser(
        "camera-sidecar",
        help="backfill renders/camera.json (exact hero camera) for saved runs")
    p_cs.add_argument("--run", help="one run id under runs_root (default: every run)")
    p_cs.add_argument("--force", action="store_true",
                      help="rewrite camera.json even where it exists")
    p_cs.add_argument("--jobs", type=int, default=2, help="parallel headless Blenders")
    p_cs.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_cs.set_defaults(func=_cmd_camera_sidecar)

    p_sp = sub.add_parser(
        "splat", help="build runs/<id>/splat/ (views, sky, Brush model, SOG LOD) for one run")
    p_sp.add_argument("--run", required=True, help="run id under runs_root")
    # Unset = the default in config.toml [splat].
    p_sp.add_argument("--steps", type=int, default=None)
    p_sp.add_argument("--views", type=int, default=None, help="training views (held-out QA views come on top)")
    p_sp.add_argument("--resolution", type=int, default=None)
    p_sp.add_argument("--hero-budget", type=float, default=None)
    p_sp.add_argument("--force", action="store_true", help="redo every stage")
    p_sp.add_argument("--planner", choices=("coverage", "importance"), default=None,
                      help="camera planner (coverage = today's pipeline)")
    p_sp.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_sp.set_defaults(func=_cmd_splat)

    p_su2 = sub.add_parser(
        "splat-upgrade", help="increase a finished splat's fidelity in place: add views (only the new ones render), "
                              "continue training from its model, optionally raise resolution / samples; defaults: "
                              "config.toml [splat] upgrade_views / upgrade_steps")
    p_su2.add_argument("--run", required=True, action="append", help="run id under runs_root (repeat with --console-url)")
    p_su2.add_argument("--views", type=int, default=None, help="training views after the upgrade (held-out come on top)")
    p_su2.add_argument("--steps", type=int, default=None, help="total training steps after the upgrade")
    p_su2.add_argument("--resolution", type=int, default=None,
                       help="training resolution (default: the finished splat's); raising it re-renders every view")
    p_su2.add_argument("--samples", type=int, default=None,
                       help="Cycles samples (default: the finished splat's); raising it re-renders every view")
    p_su2.add_argument("--plan", action="store_true",
                       help="only print what the upgrade would do and cost (views to render, minutes, disk)")
    p_su2.add_argument("--growth-steps", type=int, default=None,
                       help="steps after the finished model's last step during which splats may grow again")
    p_su2.add_argument("--error-frac", type=float, default=None,
                       help="share of the added views picked where the finished splat is weakest (0 = coverage only)")
    p_su2.add_argument("--error-probes", type=int, default=None,
                       help="most candidate views probed in Cycles for the error share (0 = cheap CPU score only)")
    p_su2.add_argument("--error-probe-minutes", type=float, default=None, help="wall-clock budget for those probes")
    p_su2.add_argument("--marked", action="store_true",
                       help="plan extra cameras around the views marked weak in the viewer (the run's saved anchors)")
    p_su2.add_argument("--force", action="store_true", help="redo every staged stage of the upgrade")
    p_su2.add_argument("--console-url", default=None,
                       help="queue on this run console (e.g. a runner via the hub) instead of running here; "
                            "token from the same env var as splat-bench-suite")
    p_su2.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_su2.set_defaults(func=_cmd_splat_upgrade)

    p_s4 = sub.add_parser(
        "splat-4d", help="4D splat of a moving run (needs the runner's ftgs tool and a GPU): multi-view video of the "
                         "movers, openftgs training, held-out PSNR per frame + side-by-side MP4s, SOG v3 web export and "
                         "a static background splat into runs/<id>/splat4d/")
    p_s4.add_argument("run_id", help="run id under runs_root")
    p_s4.add_argument("--frames", default=None, help="A-B[:step] or mid:N (default: the scene's whole range)")
    p_s4.add_argument("--cams", type=int, default=None, help="training cameras per frame (default 32)")
    p_s4.add_argument("--heldout", type=int, default=None, help="random held-out cameras per frame (default 2)")
    p_s4.add_argument("--res", type=int, default=None, help="render / training resolution, px (default 1024)")
    p_s4.add_argument("--samples", type=int, default=None, help="Cycles samples (default 32)")
    p_s4.add_argument("--per-frame", type=int, default=None, help="initial points per frame (default 3000)")
    p_s4.add_argument("--iterations", type=int, default=None, help="training iterations (default 25000)")
    p_s4.add_argument("--n-max", type=int, default=None, help="most Gaussians (default 600000)")
    p_s4.add_argument("--max-train-hours", type=float, default=None,
                      help="wall-clock cap on training across attempts; the last checkpoint is used (default 2.5)")
    p_s4.add_argument("--checkpoint-every", type=int, default=None, help="iterations between checkpoints (default 1000)")
    p_s4.add_argument("--no-background", action="store_true", help="skip the static background splat (E2)")
    p_s4.add_argument("--bg-views", type=int, default=None, help="background splat views (default: config [splat])")
    p_s4.add_argument("--bg-steps", type=int, default=None, help="background splat steps (default: config [splat])")
    p_s4.add_argument("--keep-work", action="store_true", help="keep the renders and checkpoints after a finished job")
    p_s4.add_argument("--cpu", action="store_true", help="render on the CPU (pipeline checks)")
    p_s4.add_argument("--force", action="store_true", help="redo every stage")
    p_s4.add_argument("--budget", action="store_true", help="only print the GPU-hour estimate of these settings")
    p_s4.add_argument("--budget-frames", type=int, default=72, help="frame count for --budget (default 72)")
    p_s4.add_argument("--console-url", default=None,
                      help="queue on this run console (e.g. a runner via the hub) instead of running here; "
                           "token from the same env var as splat-bench-suite")
    p_s4.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_s4.set_defaults(func=_cmd_splat_4d)

    p_sb = sub.add_parser(
        "splat-bench", help="benchmark one splat camera planner on V-drawn probe views (runs/<id>/splat_bench/<variant>/)")
    p_sb.add_argument("--run", required=True, help="run id under runs_root")
    p_sb.add_argument("--variant", required=True, help="name of this variant, [a-z0-9-]+ (e.g. baseline)")
    p_sb.add_argument("--planner", choices=("coverage", "importance"), default="coverage")
    p_sb.add_argument("--planner-opts", default="", help="k=v,... appended to the planner spec (e.g. context=0)")
    p_sb.add_argument("--views", type=int, default=200, help="training views")
    p_sb.add_argument("--steps", type=int, default=15000)
    p_sb.add_argument("--resolution", type=int, default=1024)
    p_sb.add_argument("--probes", type=int, default=50, help="probe views (must fit Brush's eval split with --views)")
    p_sb.add_argument("--probe-res", type=int, default=512)
    p_sb.add_argument("--probe-samples", type=int, default=32)
    p_sb.add_argument("--probe-seed", type=int, default=4242)
    p_sb.add_argument("--force", action="store_true", help="redo every stage")
    p_sb.add_argument("--config", default=str(DEFAULT_CONFIG))
    bool_opt = argparse.BooleanOptionalAction
    kn = p_sb.add_argument_group("variant knobs (unset = today's pipeline)")
    kn.add_argument("--samples", type=int, help="Cycles samples of the training views (64 today)")
    kn.add_argument("--denoise", action=bool_opt, default=None, help="--no-denoise renders raw")
    kn.add_argument("--hires-frac", dest="hires_frac", type=float, help="share of views rendered at --hires-res")
    kn.add_argument("--hires-res", dest="hires_res", type=int)
    kn.add_argument("--volumes", action=bool_opt, default=None, help="--no-volumes hides volumes in training renders")
    kn.add_argument("--lpips-weight", dest="lpips_weight", type=float, help="Brush --lpips-loss-weight")
    kn.add_argument("--max-splats", dest="max_splats", type=int)
    kn.add_argument("--growth-grad-threshold", dest="growth_grad_threshold", type=float)
    kn.add_argument("--growth-select-fraction", dest="growth_select_fraction", type=float)
    kn.add_argument("--growth-stop-iter", dest="growth_stop_iter", type=int,
                    help="Brush --growth-stop-iter: step after which splats stop growing (the rest of training settles them)")
    kn.add_argument("--refine-every", dest="refine_every", help="Brush --refine-every: a number or 'auto' (= training images)")
    kn.add_argument("--w-hero-nb", dest="w_hero_nb", type=float, help="V weight of hero_nb (importance planner; 0.30 today)")
    kn.add_argument("--w-idle", dest="w_idle", type=float, help="V weight of idle (importance planner; 0.15 today)")
    kn.add_argument("--hero-cap", dest="hero_cap", type=float, help="ceiling on main-camera-anchored views, e.g. 0.35")
    kn.add_argument("--prune", action=bool_opt, default=None, help="prune stage between train and score")
    kn.add_argument("--prune-min-opacity", dest="prune_min_opacity", type=float)
    p_sb.set_defaults(func=_cmd_splat_bench)

    p_su = sub.add_parser(
        "splat-bench-suite", help="queue the benchmark runs x variants on the runner and aggregate the results")
    p_su.add_argument("--suite", default="default")
    p_su.add_argument("--runs", help="comma-separated run ids instead of the suite's")
    p_su.add_argument("--variants", help="comma-separated variant presets (see --list)")
    p_su.add_argument("--param", action="append", metavar="K=V", help="override a job param on every variant")
    p_su.add_argument("--list", action="store_true", help="print the suites and variant presets")
    p_su.add_argument("--dry-run", action="store_true", help="print the job requests, queue nothing")
    p_su.add_argument("--console-url", default="http://127.0.0.1:8765",
                      help="the runner's console (hub URL .../hub/r/<id> for a remote one; token from BENCH_HUB_TOKEN)")
    p_su.add_argument("--report", action="store_true", help="also write the aggregate report")
    p_su.add_argument("--report-only", action="store_true", help="write the aggregate report, queue nothing")
    p_su.add_argument("--baseline", help="variant the deltas compare to (default: the first variant)")
    p_su.add_argument("--out", help="report path (default runs/_reports/splat_bench_<suite>.json)")
    p_su.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_su.set_defaults(func=_cmd_splat_bench_suite)

    p_sh = sub.add_parser(
        "splat-share", help="pack finished splats into single self-contained, double-click HTML files "
                            "(hero camera, sky, title; CPU only)")
    p_sh.add_argument("run", nargs="*", help="run ids under the runs dir (an unfinished splat is an error)")
    p_sh.add_argument("--task", help="every run of this task id with a finished splat (unfinished ones are skipped)")
    p_sh.add_argument("--out", help="output folder (default <runs>/_share)")
    p_sh.add_argument("--runs-dir", help="runs directory (default $BENCH_RUNS_DIR, else config runs_root)")
    p_sh.add_argument("--max-mb", type=float, default=splat_share_default_mb(),
                      help="size budget: the finest LOD level whose HTML fits (default %(default)s MB)")
    p_sh.add_argument("--level", type=int, help="force one LOD level (0 = finest) regardless of size")
    p_sh.add_argument("--sh", type=int, default=0, choices=(0, 1, 2, 3),
                      help="spherical-harmonic bands to keep; above 0 is far too slow on a CPU (default 0)")
    p_sh.add_argument("--animate", action="store_true", help="keep the viewer's idle camera orbit")
    p_sh.add_argument("--no-sky", action="store_true", help="skip the Blender sky skybox")
    p_sh.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_sh.set_defaults(func=_cmd_splat_share)

    p_og = sub.add_parser(
        "optimize-glb",
        help="add web-optimized scene.web.glb / scene.preview.web.glb / scene.proxy.glb "
             "next to each run's raw GLBs (idempotent; needs node + npm install in "
             "tools/glb-optimize)")
    p_og.add_argument("--run", help="one run id (default: every run, archive included)")
    p_og.add_argument("--force", action="store_true",
                      help="regenerate even when the manifest says up to date")
    p_og.add_argument("--runs-root", help="override runs_root (e.g. primary checkout's runs/)")
    p_og.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_og.set_defaults(func=_cmd_optimize_glb)

    p_mp = sub.add_parser(
        "material-preview",
        help="bake unsupported materials to a separate scene.preview.glb")
    p_mp.add_argument("--run", required=True, help="one run id under runs_root")
    p_mp.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_mp.add_argument("--resolution", type=int, default=1024,
                      help="texture resolution per procedural material")
    p_mp.add_argument("--timeout", type=float, default=3600,
                      help="Blender timeout in seconds")
    p_mp.set_defaults(func=_cmd_material_preview)

    p_ov = sub.add_parser(
        "orbit-video",
        help="render/backfill renders/orbit.webm for one saved run")
    p_ov.add_argument("--run", required=True, help="one run id under runs_root")
    p_ov.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_ov.add_argument("--frames", type=int, help="override orbit frame count")
    p_ov.add_argument("--fps", type=int, help="override orbit playback fps")
    p_ov.add_argument("--resolution", type=int,
                      help="override square orbit render resolution")
    p_ov.add_argument("--samples", type=int, help="override orbit render samples")
    p_ov.add_argument("--margin", type=float, help="override framing margin")
    p_ov.add_argument("--timeout", type=float, default=None,
                      help="Blender timeout in seconds (default: config)")
    p_ov.add_argument("--neutral-lighting", choices=["auto", "on", "off"],
                      default="auto",
                      help="neutral hero rig instead of authored lights "
                           "(auto: on for 3d-mode runs)")
    p_ov.set_defaults(func=_cmd_orbit_video)

    p_fa = sub.add_parser(
        "fetch-assets",
        help="download + verify + prepare task inputs listed in "
             "tasks/_assets/<id>/fetch.yaml (idempotent)")
    p_fa.add_argument("--task", help="one task id (default: every manifest)")
    p_fa.add_argument("--force", action="store_true",
                      help="redo the preparation even if up to date")
    p_fa.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_fa.set_defaults(func=_cmd_fetch_assets)

    p_mm = sub.add_parser(
        "migrate-modes",
        help="rewrite run metrics.json to record mode + canonical slug (in place)")
    p_mm.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_mm.add_argument("--dry-run", action="store_true",
                      help="report what would change without writing")
    p_mm.set_defaults(func=_cmd_migrate_modes)

    p_ar = sub.add_parser(
        "archive",
        help="retire a run off the leaderboard/voting into runs/_archive/ "
             "(preserved + browsable), or --list the archive")
    p_ar.add_argument("run", nargs="?", help="one run id under runs_root")
    p_ar.add_argument("--reason", help="why the run is being archived "
                                       "(e.g. 'prompt v2 — superseded by v3')")
    p_ar.add_argument("--list", action="store_true",
                      help="list archived runs (id, archived-at, reason)")
    p_ar.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_ar.set_defaults(func=_cmd_archive)

    p_vm = sub.add_parser(
        "video-mp4",
        help="make renders/animation.mp4 / orbit.mp4 from existing .webm files that lack one (idempotent; "
             "needs ffmpeg). Run it ON THE RUNNER that owns the runs (CPU-heavy; run sync then pulls the MP4s to "
             "the dev PC). Runs pulled by sync are skipped here unless --force-synced")
    p_vm.add_argument("run", nargs="*", help="run ids under the runs dir")
    p_vm.add_argument("--all", action="store_true", help="every run")
    p_vm.add_argument("--runs-dir", help="runs directory (default $BENCH_RUNS_DIR, else config runs_root)")
    p_vm.add_argument("--dry-run", action="store_true", help="report what would be made without encoding")
    p_vm.add_argument("--force", action="store_true", help="redo .mp4 files that already exist")
    p_vm.add_argument("--force-synced", action="store_true",
                      help="also write into runs pulled from a runner by run sync (their next sync may then "
                           "report a conflict)")
    p_vm.add_argument("--include-archive", action="store_true", help="also process runs under _archive/")
    p_vm.add_argument("--config", default=str(DEFAULT_CONFIG))
    p_vm.set_defaults(func=_cmd_video_mp4)

    p_pf = sub.add_parser(
        "prune-frames",
        help="delete renders/anim and renders/sweep_* frame PNGs whose verified "
             "webm exists (use --dry-run first)")
    p_pf.add_argument("runs_dir", help="runs directory")
    p_pf.add_argument("--dry-run", action="store_true",
                      help="report what would be removed without deleting")
    p_pf.add_argument("--include-archive", action="store_true",
                      help="also process runs under _archive/")
    p_pf.set_defaults(func=_cmd_prune_frames)

    p_st = sub.add_parser(
        "strip-transcript",
        help="pull inline transcript images into content-addressed sidecars "
             "(in place, idempotent; a run dir or a runs root)")
    p_st.add_argument("target", help="a run dir or a runs root")
    p_st.set_defaults(func=_cmd_strip_transcript)

    p_pm = sub.add_parser(
        "publish-manifest",
        help="write a per-run size manifest into a staged runs dir")
    p_pm.add_argument("stage", help="staged runs directory (deploy/.stage/runs)")
    p_pm.set_defaults(func=_cmd_publish_manifest)

    p_pd = sub.add_parser(
        "publish-delta",
        help="print the upload/prune delta between a stage and the remote")
    p_pd.add_argument("stage", help="staged runs directory (deploy/.stage/runs)")
    p_pd.add_argument(
        "--remote", required=True,
        help="file of '<unit_id> <digest>' lines produced by the remote lister")
    p_pd.set_defaults(func=_cmd_publish_delta)

    p_scan = sub.add_parser(
        "scan-public",
        help="check a public repo for keys and personal details: every file version in its history, commit details and "
             "release files (exit 1 on a finding; values are never printed)")
    p_scan.add_argument("--repo", default=str(REPO_ROOT), help="repository to check")
    p_scan.add_argument("--rev", default="HEAD", help="check everything reachable from this revision")
    p_scan.add_argument("--file", action="append", default=[], help="also check a release file (zips are opened); repeatable")
    p_scan.add_argument("--files-only", action="store_true", help="skip the history and check only --file")
    p_scan.add_argument("--require-markers", action="store_true",
                        help="fail when the private markers file (~/.blender-bench/private-markers.txt) is missing")
    p_scan.set_defaults(func=_cmd_scan_public)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
