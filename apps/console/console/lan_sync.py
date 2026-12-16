# User intent: let the dev PC download finished runs straight from a runner over the LAN, safely:
# TLS with a self-signed cert pinned through the hub, plus a short-lived read-only ticket that only
# opens finished-run downloads (raw transcripts can contain provider API keys). runner-agent-014.
"""LAN run-sync support for the runner console.

Holds the TLS listener (a second ``uvicorn.Server`` serving the same app), its
certificate, the in-memory sync tickets and their request scope, the per-run
fingerprint cache, and the best-effort firewall/network-profile probe.
"""
from __future__ import annotations

import asyncio
import contextlib
import datetime as _dt
import hashlib
import ipaddress
import json
import os
import secrets
import socket
import subprocess
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path

import uvicorn

from blenderbench.splat_contract import is_syncable

from .paths import runner_state_dir

DEFAULT_TLS_PORT = 8767
TLS_PORT_ENV = "BENCH_LAN_TLS_PORT"
TLS_HOST_ENV = "BENCH_LAN_TLS_HOST"
RUNNER_ID_ENV = "BENCH_RUNNER_ID"
TICKET_HEADER = "X-Bench-Sync-Ticket"
TICKET_TTL_S = 15 * 60
# Bounds memory if something requests tickets in a loop; the oldest go first.
_MAX_TICKETS = 64
# ASGI scope key set only by the TLS listener's wrapper. A client cannot put
# anything into the scope, so this can't be forged by a request header.
LAN_TLS_SCOPE_KEY = "blenderbench.lan_tls"
FIREWALL_RULE_PREFIX = "Blender-Bench Runner TCP"


# --- Certificate -------------------------------------------------------------
def tls_dir() -> Path:
    return runner_state_dir() / "lan-tls"


def cert_paths() -> tuple[Path, Path]:
    d = tls_dir()
    return d / "cert.pem", d / "key.pem"


def _load_cert_der(cert_path: Path, key_path: Path) -> bytes | None:
    """DER of a usable existing cert/key pair, else None."""
    from cryptography import x509
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    try:
        cert = x509.load_pem_x509_certificate(cert_path.read_bytes())
        key = serialization.load_pem_private_key(key_path.read_bytes(), password=None)
    except (OSError, ValueError, TypeError):
        return None
    if not isinstance(key, ec.EllipticCurvePrivateKey):
        return None
    if cert.public_key().public_numbers() != key.public_key().public_numbers():
        return None
    return cert.public_bytes(serialization.Encoding.DER)


def ensure_cert() -> tuple[Path, Path, str]:
    """Create the LAN cert once (EC P-256, 10 years) and reuse it after.

    Returns (cert_path, key_path, sha256 hex of the DER cert). A missing,
    unreadable or mismatched pair is replaced; a good one is never rewritten,
    so the fingerprint the dev PC learns stays stable across restarts.
    """
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    cert_path, key_path = cert_paths()
    der = _load_cert_der(cert_path, key_path)
    if der is not None:
        return cert_path, key_path, hashlib.sha256(der).hexdigest()

    cert_path.parent.mkdir(parents=True, exist_ok=True)
    key = ec.generate_private_key(ec.SECP256R1())
    host = socket.gethostname() or "blender-bench-runner"
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, host[:64])])
    now = _dt.datetime.now(_dt.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - _dt.timedelta(days=1))
        .not_valid_after(now + _dt.timedelta(days=3650))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    key_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    cert_pem = cert.public_bytes(serialization.Encoding.PEM)
    for path, data in ((key_path, key_pem), (cert_path, cert_pem)):
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_bytes(data)
        os.replace(tmp, path)
    der = cert.public_bytes(serialization.Encoding.DER)
    return cert_path, key_path, hashlib.sha256(der).hexdigest()


# --- TLS listener ------------------------------------------------------------
def configured_tls_port() -> int | None:
    """TLS port from ``BENCH_LAN_TLS_PORT`` (default 8767); None = disabled.

    ``0``/``off`` disable it. The listener only runs on a token-protected
    runner (the caller checks that), never on an open local console.
    """
    raw = os.environ.get(TLS_PORT_ENV, "").strip().lower()
    if not raw:
        return DEFAULT_TLS_PORT
    if raw in {"0", "off", "false", "no"}:
        return None
    try:
        port = int(raw)
    except ValueError:
        return None
    return port if 1 <= port <= 65535 else None


def _tls_scope_marker(inner):
    """ASGI wrapper that tags every request on the TLS listener."""

    async def app(scope, receive, send):
        if scope.get("type") in ("http", "websocket"):
            scope = dict(scope)
            scope[LAN_TLS_SCOPE_KEY] = True
        await inner(scope, receive, send)

    return app


class _QuietServer(uvicorn.Server):
    """A uvicorn server that leaves signal handling to the main server."""

    @contextlib.contextmanager
    def capture_signals(self):
        yield


@dataclass
class TlsListener:
    server: uvicorn.Server
    task: asyncio.Task
    port: int
    cert_sha256: str


_LISTENER: TlsListener | None = None


def listener() -> TlsListener | None:
    current = _LISTENER
    if current is None or current.task.done():
        return None
    return current


async def start_tls_listener(app, port: int, host: str | None = None) -> TlsListener | None:
    """Serve ``app`` over TLS on ``port`` (0 = ephemeral) in this event loop.

    ``lifespan="off"``: the main server owns startup/shutdown hooks, so they run
    once. A bind or cert failure is logged and leaves the console running
    without the LAN listener (sync then falls back to the hub).
    """
    global _LISTENER
    if listener() is not None:
        return _LISTENER
    host = host or os.environ.get(TLS_HOST_ENV, "").strip() or "0.0.0.0"
    try:
        cert_path, key_path, sha = ensure_cert()
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            if os.name == "nt":
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((host, port))
        except OSError:
            sock.close()
            raise
        bound = sock.getsockname()[1]
        config = uvicorn.Config(
            _tls_scope_marker(app),
            lifespan="off",
            ssl_certfile=str(cert_path),
            ssl_keyfile=str(key_path),
            proxy_headers=False,
            server_header=False,
            access_log=False,
            log_level="warning",
            timeout_graceful_shutdown=5,
        )
        server = _QuietServer(config)
        task = asyncio.create_task(server.serve(sockets=[sock]))
        for _ in range(100):  # up to ~5 s for the socket to start serving
            if server.started or task.done():
                break
            await asyncio.sleep(0.05)
        if not server.started:
            if task.done() and task.exception() is not None:
                raise task.exception()
            raise RuntimeError("TLS listener did not start")
    except Exception as exc:  # noqa: BLE001 - LAN sync is optional
        print(f"[console] LAN TLS listener not started on port {port}: "
              f"{type(exc).__name__}: {exc}")
        return None
    _LISTENER = TlsListener(server=server, task=task, port=bound, cert_sha256=sha)
    print(f"[console] LAN TLS listener on {host}:{bound} (cert sha256 {sha})")
    return _LISTENER


async def stop_tls_listener() -> None:
    global _LISTENER
    current, _LISTENER = _LISTENER, None
    if current is None:
        return
    current.server.should_exit = True
    try:
        await asyncio.wait_for(current.task, timeout=10)
    except (asyncio.TimeoutError, asyncio.CancelledError, Exception):  # noqa: BLE001
        current.task.cancel()


def lan_addresses() -> list[str]:
    """Non-loopback, non-link-local IPv4 addresses of this machine."""
    found: list[str] = []
    candidates: list[str] = []
    # The address of the default route first: the one the LAN most likely sees.
    with contextlib.suppress(OSError):
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            probe.connect(("192.0.2.1", 9))  # TEST-NET-1; no packet is sent
            candidates.append(probe.getsockname()[0])
        finally:
            probe.close()
    with contextlib.suppress(OSError):
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            candidates.append(info[4][0])
    for raw in candidates:
        try:
            ip = ipaddress.IPv4Address(raw)
        except ValueError:
            continue
        if ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast:
            continue
        if raw not in found:
            found.append(raw)
    return found


# --- Tickets -----------------------------------------------------------------
# sha256(ticket) -> (expiry epoch, scope, run id). scope "sync" = read-only run downloads (run id None);
# scope "seed" = write access to ONE run's seeding files (runner-workhorse-011), short-lived.
_TICKETS: "OrderedDict[str, tuple[float, str, str | None]]" = OrderedDict()
SEED_TICKET_TTL_S = 10 * 60
_TICKET_LOCK = threading.Lock()


def _now() -> float:
    return time.time()


def _ticket_key(ticket: str) -> str:
    return hashlib.sha256(ticket.encode("utf-8", "surrogatepass")).hexdigest()


def _prune(now: float) -> None:
    for key in [k for k, (exp, _scope, _run) in _TICKETS.items() if exp <= now]:
        del _TICKETS[key]


def issue_ticket(scope: str = "sync", run_id: str | None = None) -> tuple[str, float]:
    """A new random 256-bit ticket and its expiry (epoch seconds)."""
    ticket = secrets.token_urlsafe(32)
    now = _now()
    expires = now + (SEED_TICKET_TTL_S if scope == "seed" else TICKET_TTL_S)
    with _TICKET_LOCK:
        _prune(now)
        _TICKETS[_ticket_key(ticket)] = (expires, scope, run_id)
        while len(_TICKETS) > _MAX_TICKETS:
            _TICKETS.popitem(last=False)
    return ticket, expires


def ticket_valid(ticket: str) -> bool:
    if not ticket or len(ticket) > 256:
        return False
    now = _now()
    with _TICKET_LOCK:
        _prune(now)
        record = _TICKETS.get(_ticket_key(ticket))
    return record is not None and record[0] > now


def clear_tickets() -> None:
    with _TICKET_LOCK:
        _TICKETS.clear()


def runner_id() -> str:
    return os.environ.get(RUNNER_ID_ENV, "").strip() or socket.gethostname()


def ticket_info(ticket: str) -> tuple[str, str | None] | None:
    """(scope, run id) of a live ticket, else None."""
    if not ticket or len(ticket) > 256:
        return None
    now = _now()
    with _TICKET_LOCK:
        _prune(now)
        record = _TICKETS.get(_ticket_key(ticket))
    return None if record is None or record[0] <= now else (record[1], record[2])


def ticket_payload(scope: str = "sync", run_id: str | None = None) -> dict:
    ticket, expires = issue_ticket(scope, run_id)
    current = listener()
    return {
        "ticket": ticket,
        "expires_iso": _dt.datetime.fromtimestamp(expires, _dt.timezone.utc).isoformat(),
        # Lifetime, not a timestamp: callers count it from when they received the ticket, so PC/runner clock skew cannot expire it.
        "ttl_s": max(0, int(expires - time.time())),
        "lan": ([{"host": host, "port": current.port} for host in lan_addresses()]
                if current is not None else []),
        "cert_sha256": current.cert_sha256 if current is not None else None,
        "runner_id": runner_id(),
    }


# --- Ticket scope ------------------------------------------------------------
_RESERVED_NAMES = {"_archive"}


def is_run_id_shape(run_id: str) -> bool:
    """Same shape the dev PC's safeRunId accepts: has ``__``, no leading
    ``.``/``_``, no path separators or drive/stream colons."""
    return (
        bool(run_id)
        and len(run_id) <= 255
        and "__" in run_id
        and run_id[0] not in "._"
        and not any(ch in run_id for ch in "/\\:\x00")
        and run_id not in _RESERVED_NAMES
    )


def _finished_run_dir(runs_root: Path, run_id: str) -> Path | None:
    if not is_run_id_shape(run_id):
        return None
    root = runs_root.resolve()
    run_dir = (root / run_id).resolve()
    if run_dir.parent != root or not (run_dir / "metrics.json").is_file():
        return None
    return run_dir


def ticket_scope_allows(method: str, path: str, runs_root: Path) -> bool:
    """Whether a sync ticket may authorize this request on the TLS listener.

    ``path`` is the decoded ASGI path. Only GET /api/health, GET /api/runs,
    GET /api/runs/{id}/files and GET /runs/{id}/<file> for a finished,
    shaped run id. Any ``.``/``..``/empty segment or backslash is refused so
    the /runs static mount can't be walked out of the run directory.
    """
    if method != "GET":
        return False
    if path in ("/api/health", "/api/runs"):
        return True
    parts = path.split("/")
    # "/api/runs/<id>/files" -> ["", "api", "runs", "<id>", "files"]
    if len(parts) == 5 and parts[:3] == ["", "api", "runs"] and parts[4] == "files":
        return _finished_run_dir(runs_root, parts[3]) is not None
    # "/runs/<id>/<rel...>" -> ["", "runs", "<id>", rel...]
    if len(parts) >= 4 and parts[:2] == ["", "runs"]:
        run_dir = _finished_run_dir(runs_root, parts[2])
        rest = parts[3:]
        if run_dir is None:
            return False
        if any(seg in ("", ".", "..") or any(ch in seg for ch in "\\:\x00")
               for seg in rest):
            return False
        target = run_dir.joinpath(*rest).resolve()
        return target != run_dir and target.is_relative_to(run_dir)
    return False


def _seed_rel_ok(rest: list[str]) -> bool:
    """Seed file path segments: benign names only (the PUT handler re-validates; this is the first gate)."""
    return bool(rest) and not any(
        seg in ("", ".", "..") or seg.startswith(".") or any(ch in seg for ch in "\\:\x00") for seg in rest)


def seed_scope_allows(method: str, path: str, run_id: str | None) -> bool:
    """A seed ticket opens only PUT /api/runs/<its run id>/files/<file> and GET .../seed-state of that
    same run, plus the health probe. Never reads, never another run, never any other route."""
    if method == "GET" and path == "/api/health":
        return True
    if not run_id or not is_run_id_shape(run_id):
        return False
    parts = path.split("/")
    # "/api/runs/<id>/seed-state" -> ["", "api", "runs", "<id>", "seed-state"]
    if method == "GET":
        return len(parts) == 5 and parts[:3] == ["", "api", "runs"] and parts[3] == run_id and parts[4] == "seed-state"
    # "/api/runs/<id>/files/<rel...>" -> ["", "api", "runs", "<id>", "files", rel...]
    if method == "PUT":
        return (len(parts) >= 6 and parts[:3] == ["", "api", "runs"] and parts[3] == run_id
                and parts[4] == "files" and _seed_rel_ok(parts[5:]))
    return False


def ticket_authorizes(ticket: str, method: str, path: str, runs_root: Path) -> bool:
    """Whether a live ticket of ITS scope may authorize this request on the TLS listener."""
    info = ticket_info(ticket)
    if info is None:
        return False
    scope, run_id = info
    if scope == "seed":
        return seed_scope_allows(method, path, run_id)
    return ticket_scope_allows(method, path, runs_root)


# --- Fingerprint -------------------------------------------------------------
_FP_CACHE: dict[str, tuple[tuple[int, int], str]] = {}
_FP_LOCK = threading.Lock()


def _compute_fingerprint(run_dir: Path) -> str:
    entries = []
    for path in run_dir.rglob("*"):
        try:
            if not path.is_file():
                continue
            st = path.stat()
        except OSError:
            continue
        rel = path.relative_to(run_dir).as_posix()
        if not is_syncable(rel):
            continue  # runner-only splat scratch / model.ply: never synced, so never part of the identity
        entries.append((rel, st.st_size, st.st_mtime_ns))
    entries.sort()
    digest = hashlib.sha1()
    for rel, size, mtime_ns in entries:
        digest.update(f"{rel}\0{size}\0{mtime_ns}\n".encode("utf-8", "surrogatepass"))
    return digest.hexdigest()


def run_fingerprint(run_dir: Path) -> str | None:
    """sha1 over sorted (relpath, size, mtime_ns), cached per run.

    The cache key is the run dir's own mtime plus metrics.json's mtime, so a
    re-render that rewrites metrics.json (or adds/removes a top-level entry)
    invalidates it without re-statting every screenshot sidecar each poll.
    """
    try:
        key = (run_dir.stat().st_mtime_ns, (run_dir / "metrics.json").stat().st_mtime_ns)
    except OSError:
        return None
    name = run_dir.name
    with _FP_LOCK:
        hit = _FP_CACHE.get(name)
        if hit is not None and hit[0] == key:
            return hit[1]
    fingerprint = _compute_fingerprint(run_dir)
    with _FP_LOCK:
        _FP_CACHE[name] = (key, fingerprint)
    return fingerprint


def invalidate_fingerprint(run_id: str) -> None:
    with _FP_LOCK:
        _FP_CACHE.pop(run_id, None)


def clear_fingerprints() -> None:
    with _FP_LOCK:
        _FP_CACHE.clear()


# --- Firewall / network profile ----------------------------------------------
_LAN_PROBE_TTL_S = 120.0
_lan_probe_cache: dict | None = None
_lan_probe_at: float = 0.0
_lan_probe_running = False
_lan_probe_lock = threading.Lock()

_PROFILE_NAMES = {"private": "Private", "public": "Public",
                  "domainauthenticated": "Domain", "domain": "Domain"}


def _probe_windows(tls_port: int) -> dict:
    """One PowerShell call: firewall rule for the TLS port + network profiles."""
    rule = f"{FIREWALL_RULE_PREFIX} {int(tls_port)}"
    script = (
        "$ErrorActionPreference='SilentlyContinue';"
        "$p=@(Get-NetConnectionProfile | ForEach-Object { [string]$_.NetworkCategory });"
        f"$r=@(Get-NetFirewallRule -DisplayName '{rule}' | Where-Object "
        "{ [string]$_.Enabled -eq 'True' -and [string]$_.Direction -eq 'Inbound' "
        "-and [string]$_.Action -eq 'Allow' });"
        "@{profiles=$p; rule=($r.Count -gt 0)} | ConvertTo-Json -Compress"
    )
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    out = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True, text=True, timeout=15, creationflags=flags, check=False,
    )
    data = json.loads(out.stdout.strip() or "{}")
    profiles = data.get("profiles") or []
    if isinstance(profiles, str):
        profiles = [profiles]
    names = {_PROFILE_NAMES.get(str(p).lower()) for p in profiles} - {None}
    # The firewall rule is Private-only, so a Private connection is what makes
    # the LAN path work; report the best one present.
    profile = next((n for n in ("Private", "Domain", "Public") if n in names), "unknown")
    rule_ok = data.get("rule")
    firewall = "ok" if rule_ok is True else "missing" if rule_ok is False else "unknown"
    return {"firewall": firewall, "profile": profile}


def probe_lan_environment(tls_port: int | None) -> dict:
    """Firewall/profile, best effort; "unknown" when it can't be read."""
    if os.name != "nt" or tls_port is None:
        return {"firewall": "unknown", "profile": "unknown"}
    try:
        return _probe_windows(tls_port)
    except Exception:  # noqa: BLE001 - diagnostics only
        return {"firewall": "unknown", "profile": "unknown"}


def _refresh_probe(tls_port: int | None) -> None:
    global _lan_probe_cache, _lan_probe_at, _lan_probe_running
    result = probe_lan_environment(tls_port)  # never raises
    with _lan_probe_lock:
        _lan_probe_cache = {"port": tls_port, **result}
        _lan_probe_at = time.monotonic()
        _lan_probe_running = False


def lan_health() -> dict:
    """``{tls_port, firewall, profile}`` for /api/health.

    The PowerShell probe is slow, so it runs in a background thread and is
    cached; health never blocks on it ("unknown" until the first result).
    """
    global _lan_probe_running
    current = listener()
    tls_port = current.port if current is not None else None
    with _lan_probe_lock:
        cached = _lan_probe_cache
        stale = (cached is None or cached.get("port") != tls_port
                 or time.monotonic() - _lan_probe_at > _LAN_PROBE_TTL_S)
        start = stale and not _lan_probe_running
        if start:
            _lan_probe_running = True
    if start:
        threading.Thread(target=_refresh_probe, args=(tls_port,), daemon=True).start()
    if cached is None or cached.get("port") != tls_port:
        cached = {"firewall": "unknown", "profile": "unknown"}
    return {"tls_port": tls_port, "firewall": cached["firewall"],
            "profile": cached["profile"]}


def reset_lan_probe() -> None:
    global _lan_probe_cache, _lan_probe_at
    with _lan_probe_lock:
        _lan_probe_cache = None
        _lan_probe_at = 0.0
