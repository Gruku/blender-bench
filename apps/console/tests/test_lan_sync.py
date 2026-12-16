# User intent: prove the LAN run-sync surface is safe — the TLS listener serves with a stable cert,
# and a sync ticket opens only finished-run downloads on that listener (runner-agent-014 lane B).
"""LAN TLS listener, sync tickets, run fingerprints and the health ``lan`` block."""
import hashlib
import json
import os
import ssl
import subprocess
import time

import httpx
import pytest
from fastapi.testclient import TestClient

import console.app as appmod
from console import lan_sync
from console.app import app
from test_app import FIXTURE_METRICS, repo  # noqa: F401  (repo is a fixture)

TOKEN = "runner-token-for-tests-0123456789"
RUN_ID = FIXTURE_METRICS["run_id"]
UNFINISHED = "cabin-pond__gpt-5.2__r1__20260713-111111"
ARCHIVED = "smoke-cube__old__r1__20260101-000000"
JUNK = "nounderscores"


@pytest.fixture(autouse=True)
def _reset_lan_state():
    lan_sync.clear_tickets()
    lan_sync.clear_fingerprints()
    lan_sync.reset_lan_probe()
    yield
    lan_sync.clear_tickets()


@pytest.fixture
def runs(repo):  # noqa: F811
    root = repo / "runs"
    unfinished = root / UNFINISHED
    unfinished.mkdir()
    (unfinished / "transcript.jsonl").write_text("{}\n", encoding="utf-8")
    archived = root / "_archive" / ARCHIVED
    archived.mkdir(parents=True)
    (archived / "metrics.json").write_text(json.dumps(FIXTURE_METRICS), encoding="utf-8")
    (archived / "transcript.jsonl").write_text("secret\n", encoding="utf-8")
    junk = root / JUNK
    junk.mkdir()
    (junk / "metrics.json").write_text("{}", encoding="utf-8")
    (root / RUN_ID / "transcript.jsonl").write_text('{"type":"user"}\n', encoding="utf-8")
    return root


@pytest.fixture
def tls(runs, monkeypatch):
    """The console with its token set and the TLS listener on an ephemeral port."""
    monkeypatch.setenv("BENCH_RUNNER_TOKEN", TOKEN)
    monkeypatch.setenv(lan_sync.TLS_HOST_ENV, "127.0.0.1")
    monkeypatch.setattr(lan_sync, "configured_tls_port", lambda: 0)
    monkeypatch.setattr(lan_sync, "lan_addresses", lambda: ["192.168.50.20"])
    loads = []
    monkeypatch.setattr(appmod.key_slots, "load_persisted_keys",
                        lambda: loads.append(1) or {})
    with TestClient(app) as plain:
        listener = lan_sync.listener()
        assert listener is not None and listener.port > 0
        with httpx.Client(base_url=f"https://127.0.0.1:{listener.port}",
                          verify=False, timeout=10) as client:
            yield plain, client, listener, loads
    assert lan_sync.listener() is None  # stopped by the main shutdown hook


def _ticket(plain) -> dict:
    r = plain.post("/api/sync/ticket", headers={appmod.RUNNER_TOKEN_HEADER: TOKEN})
    assert r.status_code == 200, r.text
    return r.json()


def _h(ticket):
    return {lan_sync.TICKET_HEADER: ticket}


# --- Certificate ---------------------------------------------------------------
def test_cert_is_created_once_and_reused(repo):  # noqa: F811
    cert, key, sha = lan_sync.ensure_cert()
    assert cert.parent == repo / ".runner" / "lan-tls"
    assert cert.is_file() and key.is_file()
    stamp = (cert.stat().st_mtime_ns, key.stat().st_mtime_ns)

    _, _, again = lan_sync.ensure_cert()
    assert again == sha
    assert (cert.stat().st_mtime_ns, key.stat().st_mtime_ns) == stamp

    from cryptography import x509
    from cryptography.hazmat.primitives.asymmetric import ec
    loaded = x509.load_pem_x509_certificate(cert.read_bytes())
    assert isinstance(loaded.public_key().curve, ec.SECP256R1)
    life = loaded.not_valid_after_utc - loaded.not_valid_before_utc
    assert life.days >= 3650

    key.write_text("garbage", encoding="utf-8")  # a broken pair is replaced
    _, _, regenerated = lan_sync.ensure_cert()
    assert regenerated != sha


# --- TLS listener + lifecycle ----------------------------------------------------
def test_tls_listener_serves_the_pinned_cert_and_hooks_run_once(tls):
    plain, client, listener, loads = tls
    pem = ssl.get_server_certificate(("127.0.0.1", listener.port))
    der = ssl.PEM_cert_to_DER_cert(pem)
    assert hashlib.sha256(der).hexdigest() == listener.cert_sha256
    # The runner token keeps working over TLS, for everything.
    r = client.get("/api/queue", headers={appmod.RUNNER_TOKEN_HEADER: TOKEN})
    assert r.status_code == 200
    assert loads == [1]  # startup hooks ran once, not again for the TLS server


def test_listener_off_without_runner_token(repo, monkeypatch):  # noqa: F811
    monkeypatch.delenv("BENCH_RUNNER_TOKEN", raising=False)
    monkeypatch.setattr(lan_sync, "configured_tls_port", lambda: 0)
    with TestClient(app) as plain:
        assert lan_sync.listener() is None
        body = plain.post("/api/sync/ticket").json()
        assert body["lan"] == [] and body["cert_sha256"] is None


def test_configured_tls_port(monkeypatch):
    monkeypatch.delenv(lan_sync.TLS_PORT_ENV, raising=False)
    assert lan_sync.configured_tls_port() == 8767
    for raw, want in (("9443", 9443), ("off", None), ("0", None), ("junk", None),
                      ("70000", None)):
        monkeypatch.setenv(lan_sync.TLS_PORT_ENV, raw)
        assert lan_sync.configured_tls_port() == want


# --- Ticket issue ------------------------------------------------------------
def test_ticket_endpoint_contract(tls):
    plain, _client, listener, _ = tls
    assert plain.post("/api/sync/ticket").status_code == 401  # normal token auth
    body = _ticket(plain)
    assert set(body) == {"ticket", "expires_iso", "ttl_s", "lan", "cert_sha256", "runner_id"}
    assert len(body["ticket"]) >= 43  # 256 bits, urlsafe base64
    assert body["lan"] == [{"host": "192.168.50.20", "port": listener.port}]
    assert body["cert_sha256"] == listener.cert_sha256
    assert body["runner_id"]
    from datetime import datetime, timezone
    left = (datetime.fromisoformat(body["expires_iso"])
            - datetime.now(timezone.utc)).total_seconds()
    assert 14 * 60 < left <= 15 * 60
    assert 14 * 60 < body["ttl_s"] <= 15 * 60  # lifetime, immune to clock skew between runner and caller
    assert _ticket(plain)["ticket"] != body["ticket"]


def test_lan_addresses_skip_loopback_and_link_local(monkeypatch):
    monkeypatch.setattr(lan_sync.socket, "getaddrinfo", lambda *a, **k: [
        (0, 0, 0, "", (ip, 0)) for ip in
        ("127.0.0.1", "169.254.3.4", "192.168.50.20", "10.0.0.7", "192.168.50.20")])
    addresses = lan_sync.lan_addresses()
    assert "127.0.0.1" not in addresses and "169.254.3.4" not in addresses
    assert "192.168.50.20" in addresses and "10.0.0.7" in addresses
    assert len(addresses) == len(set(addresses))


# --- Ticket scope ------------------------------------------------------------
def test_ticket_opens_listed_gets_for_finished_runs_on_tls(tls):
    plain, client, _listener, _ = tls
    t = _ticket(plain)["ticket"]
    assert client.get("/api/health", headers=_h(t)).status_code == 200
    listing = client.get("/api/runs", headers=_h(t))
    assert listing.status_code == 200
    listed = {r["run_id"] for r in listing.json()}
    assert RUN_ID in listed and UNFINISHED not in listed and ARCHIVED not in listed
    files = client.get(f"/api/runs/{RUN_ID}/files", headers=_h(t))
    assert files.status_code == 200
    assert "transcript.jsonl" in {f["path"] for f in files.json()["files"]}
    hero = client.get(f"/runs/{RUN_ID}/renders/hero.png", headers=_h(t))
    assert hero.status_code == 200 and hero.content == b"\x89PNG fake"
    assert client.get(f"/runs/{RUN_ID}/transcript.jsonl", headers=_h(t)).status_code == 200


@pytest.mark.parametrize("method,path", [
    ("GET", f"/runs/_archive/{ARCHIVED}/transcript.jsonl"),
    ("GET", "/api/runs/_archive/files"),
    ("GET", f"/runs/{UNFINISHED}/transcript.jsonl"),
    ("GET", f"/api/runs/{UNFINISHED}/files"),
    ("GET", f"/runs/{JUNK}/metrics.json"),
    ("GET", f"/api/runs/{JUNK}/files"),
    ("GET", f"/runs/{RUN_ID}/%2e%2e/_archive/{ARCHIVED}/transcript.jsonl"),
    ("GET", f"/runs/{RUN_ID}/renders/%2e%2e/%2e%2e/{UNFINISHED}/transcript.jsonl"),
    ("GET", f"/runs/{RUN_ID}/..%5C{UNFINISHED}%5Ctranscript.jsonl"),
    ("GET", f"/api/runs/{RUN_ID}"),
    ("GET", "/api/runs/current"),
    ("GET", "/api/queue"),
    ("GET", "/api/contestants"),
    ("GET", "/api/content"),
    ("POST", "/api/runs"),
    ("POST", "/api/settings/openrouter"),
    ("DELETE", "/api/settings/openrouter"),
    ("DELETE", f"/api/runs/{RUN_ID}"),
    ("PUT", f"/api/runs/{RUN_ID}/publication"),
    ("POST", "/api/sync/ticket"),
    ("HEAD", f"/runs/{RUN_ID}/renders/hero.png"),
])
def test_ticket_rejected_outside_its_scope(tls, method, path):
    plain, client, _listener, _ = tls
    t = _ticket(plain)["ticket"]
    r = client.request(method, path, headers=_h(t), json={} if method != "GET" else None)
    assert r.status_code == 401, (method, path, r.status_code)


def test_ticket_ignored_on_the_plain_listener(tls):
    plain, _client, _listener, _ = tls
    t = _ticket(plain)["ticket"]
    for path in ("/api/health", "/api/runs", f"/runs/{RUN_ID}/renders/hero.png"):
        assert plain.get(path, headers=_h(t)).status_code == 401


def test_tls_listener_needs_a_ticket_or_the_token(tls):
    _plain, client, _listener, _ = tls
    assert client.get("/api/health").status_code == 401
    assert client.get("/api/health", headers=_h("not-a-ticket")).status_code == 401
    assert client.get("/api/runs", headers={appmod.RUNNER_TOKEN_HEADER: "wrong"}).status_code == 401


def test_ticket_expires(tls, monkeypatch):
    plain, client, _listener, _ = tls
    t = _ticket(plain)["ticket"]
    assert client.get("/api/runs", headers=_h(t)).status_code == 200
    real_now = time.time()
    monkeypatch.setattr(lan_sync, "_now", lambda: real_now + 15 * 60 + 1)
    assert client.get("/api/runs", headers=_h(t)).status_code == 401


def test_scope_check_rejects_traversal_and_reserved_ids(runs):
    root = runs
    ok = lambda p: lan_sync.ticket_scope_allows("GET", p, root)  # noqa: E731
    assert ok(f"/runs/{RUN_ID}/renders/hero.png")
    assert not ok(f"/runs/{RUN_ID}")
    assert not ok(f"/runs/{RUN_ID}/")
    assert not ok(f"/runs/{RUN_ID}/./metrics.json")
    assert not ok(f"/runs/{RUN_ID}//metrics.json")
    assert not ok(f"/runs/{RUN_ID}/../{UNFINISHED}/transcript.jsonl")
    assert not ok(f"/runs/{RUN_ID}/renders\\..\\..\\{UNFINISHED}\\transcript.jsonl")
    assert not ok(f"/runs/{RUN_ID}/metrics.json:stream")
    assert not ok("/runs/_archive/x__y/metrics.json")
    assert not ok("/runs/.sync/x__y.json")
    assert not ok("/api/runs/../files")
    assert not lan_sync.ticket_scope_allows("POST", "/api/runs", root)
    for bad in ("", ".x__y", "_x__y", "a/b__c", "a\\b__c", "noshape", "_archive", "c:__x"):
        assert not lan_sync.is_run_id_shape(bad), bad
    assert lan_sync.is_run_id_shape(RUN_ID)


# --- Fingerprint -------------------------------------------------------------
def test_runs_listing_carries_a_fingerprint(runs, monkeypatch):
    monkeypatch.delenv("BENCH_RUNNER_TOKEN", raising=False)
    with TestClient(app) as plain:
        summary = next(r for r in plain.get("/api/runs").json() if r["run_id"] == RUN_ID)
    assert summary["fingerprint"] == lan_sync._compute_fingerprint(runs / RUN_ID)
    assert len(summary["fingerprint"]) == 40


def _bump(path, ns):
    os.utime(path, ns=(ns, ns))


def test_fingerprint_cache_invalidation(runs, monkeypatch):
    run_dir = runs / RUN_ID
    base = 1_700_000_000_000_000_000
    _bump(run_dir, base)
    _bump(run_dir / "metrics.json", base)
    calls = []
    real = lan_sync._compute_fingerprint
    monkeypatch.setattr(lan_sync, "_compute_fingerprint",
                        lambda d: calls.append(d) or real(d))

    first = lan_sync.run_fingerprint(run_dir)
    assert lan_sync.run_fingerprint(run_dir) == first
    assert len(calls) == 1  # cached

    # A nested change alone is not re-statted (the point of the cache key).
    (run_dir / "renders" / "hero.png").write_bytes(b"\x89PNG re-rendered!")
    assert lan_sync.run_fingerprint(run_dir) == first
    assert len(calls) == 1

    # A re-render rewrites metrics.json last: its mtime invalidates.
    _bump(run_dir / "metrics.json", base + 5_000_000_000)
    second = lan_sync.run_fingerprint(run_dir)
    assert len(calls) == 2 and second != first

    # A new top-level file changes the run dir's own mtime: invalidates.
    (run_dir / "scene.blend").write_bytes(b"blend")
    _bump(run_dir, base + 9_000_000_000)
    third = lan_sync.run_fingerprint(run_dir)
    assert len(calls) == 3 and third != second


# --- Health lan block --------------------------------------------------------
def _wait_for_lan(client, want, headers=None):
    deadline = time.monotonic() + 5
    while True:
        lan = client.get("/api/health", headers=headers or {}).json()["lan"]
        if lan["firewall"] == want or time.monotonic() > deadline:
            return lan
        time.sleep(0.05)


def test_health_reports_lan_block(tls, monkeypatch):
    plain, _client, listener, _ = tls
    monkeypatch.setattr(lan_sync, "probe_lan_environment",
                        lambda port: {"firewall": "ok", "profile": "Private"})
    lan = _wait_for_lan(plain, "ok", {appmod.RUNNER_TOKEN_HEADER: TOKEN})
    assert lan == {"tls_port": listener.port, "firewall": "ok", "profile": "Private"}


def test_health_lan_block_unknown_without_listener(repo, monkeypatch):  # noqa: F811
    with TestClient(app) as plain:
        lan = plain.get("/api/health").json()["lan"]
    assert lan == {"tls_port": None, "firewall": "unknown", "profile": "unknown"}


@pytest.mark.parametrize("stdout,want", [
    ('{"profiles":["Public","Private"],"rule":true}', {"firewall": "ok", "profile": "Private"}),
    ('{"profiles":"Public","rule":false}', {"firewall": "missing", "profile": "Public"}),
    ('{"profiles":["DomainAuthenticated"],"rule":true}', {"firewall": "ok", "profile": "Domain"}),
    ('{"profiles":[],"rule":null}', {"firewall": "unknown", "profile": "unknown"}),
    ("not json", {"firewall": "unknown", "profile": "unknown"}),
])
def test_firewall_profile_probe_parsing(monkeypatch, stdout, want):
    monkeypatch.setattr(lan_sync.os, "name", "nt")
    monkeypatch.setattr(lan_sync.subprocess, "run", lambda *a, **k:
                        subprocess.CompletedProcess(a, 0, stdout=stdout, stderr=""))
    assert lan_sync.probe_lan_environment(8767) == want
