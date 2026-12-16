# User intent: prove run seeding is safe — writes only over the LAN TLS listener with a run-scoped short-lived
# seed ticket (the runner token never leaves the runner), no traversal, atomic per file, temp files outside the
# run, a finished run never overwritten, and a splat job no longer holds the run-sync gate (runner-workhorse-011).
"""PUT /api/runs/{id}/files/{path}, GET /api/runs/{id}/seed-state, seed tickets and their scope."""
import asyncio
import hashlib
import json

import httpx
import pytest
from fastapi.testclient import TestClient

import console.app as appmod
from console import lan_sync, run_seed
from console.app import app
from test_app import FIXTURE_METRICS, repo  # noqa: F401  (repo is a fixture)

TOKEN = "runner-token-for-tests-0123456789"
SEEDED = "cube-room__sonnet-5__r1__20260101-000000"
OTHER = "cube-room__sonnet-5__r2__20260101-000100"
HDR = appmod.RUNNER_TOKEN_HEADER
TICKET = lan_sync.TICKET_HEADER


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def put(client, run_id, rel, data, headers=None, token=True):
    h = {"x-content-sha256": sha(data)}
    if token:
        h[HDR] = TOKEN
    h.update(headers or {})
    return client.put(f"/api/runs/{run_id}/files/{rel}", content=data, headers=h)


@pytest.fixture(autouse=True)
def _reset():
    lan_sync.clear_tickets()
    yield
    lan_sync.clear_tickets()


@pytest.fixture
def seed(repo, monkeypatch):  # noqa: F811
    """The console as the TLS listener sees it (scope marker set), token configured, no real listener."""
    monkeypatch.setenv("BENCH_RUNNER_TOKEN", TOKEN)
    monkeypatch.setenv(run_seed.MIN_FREE_GB_ENV, "0")
    monkeypatch.setattr(lan_sync, "configured_tls_port", lambda: None)
    with TestClient(lan_sync._tls_scope_marker(app)) as client:
        yield client, repo / "runs"


@pytest.fixture
def tls(repo, monkeypatch):  # noqa: F811
    """A real TLS listener on an ephemeral port: tickets are checked by the real scoped middleware."""
    monkeypatch.setenv("BENCH_RUNNER_TOKEN", TOKEN)
    monkeypatch.setenv(run_seed.MIN_FREE_GB_ENV, "0")
    monkeypatch.setenv(lan_sync.TLS_HOST_ENV, "127.0.0.1")
    monkeypatch.setattr(lan_sync, "configured_tls_port", lambda: 0)
    monkeypatch.setattr(lan_sync, "lan_addresses", lambda: ["192.168.50.20"])
    monkeypatch.setattr(appmod.runner_secrets, "load_persisted_keys", lambda: {})
    with TestClient(app) as plain:
        listener = lan_sync.listener()
        assert listener is not None
        with httpx.Client(base_url=f"https://127.0.0.1:{listener.port}", verify=False, timeout=10) as lan:
            yield plain, lan, repo / "runs"


def issue(plain, run_id=None, scope="seed"):
    body = {"scope": scope, "run_id": run_id} if scope == "seed" else None
    r = plain.post("/api/sync/ticket", json=body, headers={HDR: TOKEN})
    assert r.status_code == 200, r.text
    return r.json()["ticket"]


def tput(lan, run_id, rel, data, ticket):
    return lan.put(f"/api/runs/{run_id}/files/{rel}", content=data,
                   headers={"x-content-sha256": sha(data), TICKET: ticket})


# --- the upload itself -------------------------------------------------------------------------

def test_seed_assembles_run_and_metrics_last_finishes_it(seed):
    client, root = seed
    r = put(client, SEEDED, "scene.blend", b"BLEND" * 100)
    assert r.status_code == 200 and r.json()["status"] == "written" and r.json()["finished"] is False
    run = root / SEEDED
    assert (run / "scene.blend").read_bytes() == b"BLEND" * 100
    assert (run / run_seed.SEED_MARKER).is_file()
    assert client.get(f"/api/runs/{SEEDED}/files", headers={HDR: TOKEN}).status_code == 404  # unfinished
    r = put(client, SEEDED, "metrics.json", json.dumps({"status": "ok", "task": "cube-room"}).encode())
    assert r.status_code == 200 and r.json()["finished"] is True
    assert not (run / run_seed.SEED_MARKER).exists()
    manifest = client.get(f"/api/runs/{SEEDED}/files", headers={HDR: TOKEN}).json()
    assert {f["path"] for f in manifest["files"]} == {"scene.blend", "metrics.json"}


def test_seed_keeps_temp_files_out_of_the_run_and_sweeps_them(seed):
    client, root = seed
    bad = put(client, SEEDED, "scene.blend", b"abc", headers={"x-content-sha256": sha(b"other")})
    assert bad.status_code == 422
    run = root / SEEDED
    assert not [p for p in run.rglob("*") if p.is_file() and p.name != run_seed.SEED_MARKER]
    tmp = root / run_seed.TMP_DIRNAME
    assert not list(tmp.glob("*")) if tmp.exists() else True
    # a stale leftover of this run goes when the run finishes; another run's stays until startup
    tmp.mkdir(exist_ok=True)
    (tmp / f"{SEEDED}.dead.part").write_bytes(b"x")
    (tmp / f"{OTHER}.dead.part").write_bytes(b"x")
    put(client, SEEDED, "metrics.json", b'{"status":"ok"}')
    assert not (tmp / f"{SEEDED}.dead.part").exists() and (tmp / f"{OTHER}.dead.part").exists()
    assert [p.name for p in root.iterdir() if p.is_dir() and (p / "metrics.json").exists()] != [run_seed.TMP_DIRNAME]


def test_startup_sweeps_leftover_uploads(repo, monkeypatch):  # noqa: F811
    monkeypatch.setattr(lan_sync, "configured_tls_port", lambda: None)
    tmp = repo / "runs" / run_seed.TMP_DIRNAME
    tmp.mkdir(parents=True)
    (tmp / f"{SEEDED}.dead.part").write_bytes(b"x")
    with TestClient(app):
        pass
    assert not list(tmp.iterdir())


def test_finished_run_resend_stores_nothing(seed):
    client, root = seed
    put(client, SEEDED, "scene.blend", b"one")
    put(client, SEEDED, "metrics.json", b'{"status":"ok"}')
    again = put(client, SEEDED, "scene.blend", b"one")
    assert again.status_code == 200 and again.json()["status"] == "unchanged"
    assert not list((root / run_seed.TMP_DIRNAME).glob("*"))  # hashed and dropped, never stored
    assert put(client, SEEDED, "scene.blend", b"two").status_code == 409
    assert (root / SEEDED / "scene.blend").read_bytes() == b"one"
    assert put(client, SEEDED, "extra.bin", b"x").status_code == 409
    assert not (root / SEEDED / "extra.bin").exists()


@pytest.mark.parametrize("rel", ["../escape.txt", "a/../../escape.txt", "a//b", ".seeding", "sub/.hidden",
                                 "C:evil.txt", "a\\b.txt", "x.txt.",
                                 "CON", "nul.txt", "a/COM1.blend", "lpt9", "Aux.json", "PRN",
                                 "Metrics.json", "METRICS.JSON"])
def test_seed_rejects_unsafe_paths(seed, rel):
    client, root = seed
    r = put(client, SEEDED, rel, b"x")
    assert r.status_code in (400, 404, 405), (rel, r.status_code)
    assert not (root.parent / "escape.txt").exists() and not (root / "escape.txt").exists()
    assert [p for p in root.rglob("*") if p.is_file() and SEEDED in p.parts] == []  # nothing was written


def test_nested_metrics_json_is_an_ordinary_file(seed):
    client, root = seed
    assert put(client, SEEDED, "renders/metrics.json", b"{}").status_code == 200
    assert (root / SEEDED / run_seed.SEED_MARKER).exists()  # did not finish the run


def test_seed_rejects_bad_run_ids(seed):
    client, root = seed
    assert put(client, "nounderscores", "scene.blend", b"x").status_code == 400
    assert put(client, "_archive", "scene.blend", b"x").status_code in (400, 404)


def test_seed_size_cap_and_missing_headers(seed, monkeypatch):
    client, root = seed
    monkeypatch.setenv(run_seed.MAX_FILE_BYTES_ENV, "2")
    assert put(client, SEEDED, "scene.blend", b"abc").status_code == 413
    r = client.put(f"/api/runs/{SEEDED}/files/scene.blend", content=b"abc", headers={HDR: TOKEN})
    assert r.status_code == 400  # no sha header


def test_seed_refuses_a_run_that_is_not_a_seed(seed):
    client, root = seed
    live = root / SEEDED
    live.mkdir(parents=True)
    (live / "transcript.jsonl").write_text("{}", encoding="utf-8")  # an eval in progress
    assert put(client, SEEDED, "scene.blend", b"x").status_code == 409
    assert not (live / "scene.blend").exists()


def test_seed_refuses_when_disk_is_below_the_floor(seed, monkeypatch):
    client, root = seed
    monkeypatch.setenv(run_seed.MIN_FREE_GB_ENV, str(10**9))
    assert put(client, SEEDED, "scene.blend", b"x").status_code == 507


def test_seed_state_reports_held_files_for_resume(seed):
    client, root = seed
    put(client, SEEDED, "scene.blend", b"data")
    s = client.get(f"/api/runs/{SEEDED}/seed-state", params=[("path", "scene.blend"), ("path", "metrics.json")],
                   headers={HDR: TOKEN}).json()
    assert s["exists"] and s["seeding"] and not s["finished"]
    assert s["files"] == [{"path": "scene.blend", "bytes": 4, "sha256": sha(b"data")}]
    gone = client.get("/api/runs/never__seen__r1__x/seed-state", params=[("path", "scene.blend")],
                      headers={HDR: TOKEN}).json()
    assert gone["exists"] is False and gone["files"] == []


def test_runs_lock_is_exclusive_per_run_and_cleans_up():
    async def main():
        order = []

        async def worker(name, hold):
            async with run_seed._RunLock(SEEDED):
                order.append(f"in-{name}")
                await asyncio.sleep(hold)
                order.append(f"out-{name}")

        await asyncio.gather(worker("a", 0.05), worker("b", 0), asyncio.create_task(worker("c", 0)))
        return order

    order = asyncio.run(main())
    for i in range(0, 6, 2):  # never interleaved
        assert order[i].startswith("in-") and order[i + 1] == order[i].replace("in-", "out-")
    assert run_seed._LOCKS == {}


# --- who may write ------------------------------------------------------------------------------

def test_seed_requires_the_runner_token_even_in_tls_scope(seed):
    client, root = seed
    assert put(client, SEEDED, "scene.blend", b"x", token=False).status_code == 401
    assert put(client, SEEDED, "scene.blend", b"x", headers={HDR: "wrong"}).status_code == 401
    assert not (root / SEEDED).exists()


def test_seed_is_refused_outside_the_tls_listener_and_without_a_runner_token(repo, monkeypatch):  # noqa: F811
    monkeypatch.setattr(lan_sync, "configured_tls_port", lambda: None)
    monkeypatch.setenv("BENCH_RUNNER_TOKEN", TOKEN)
    with TestClient(app) as plain:  # no TLS scope marker: the hub/loopback listener
        r = put(plain, SEEDED, "scene.blend", b"x")
        assert r.status_code == 403 and "LAN TLS" in r.json()["error"]
        assert plain.get(f"/api/runs/{SEEDED}/seed-state", headers={HDR: TOKEN}).status_code == 403
    monkeypatch.delenv("BENCH_RUNNER_TOKEN")
    with TestClient(lan_sync._tls_scope_marker(app)) as open_console:
        r = put(open_console, SEEDED, "scene.blend", b"x", token=False)
        assert r.status_code in (401, 403)  # the TLS scope never serves without a token (middleware), nor does the route
    assert not (repo / "runs" / SEEDED).exists()


# --- seed tickets, through the real TLS listener and its scoped middleware -------------------------

def test_seed_ticket_writes_its_own_run_through_the_real_listener(tls):
    plain, lan, root = tls
    ticket = issue(plain, SEEDED)
    r = tput(lan, SEEDED, "scene.blend", b"BLEND", ticket)
    assert r.status_code == 200 and r.json()["status"] == "written"
    assert (root / SEEDED / "scene.blend").read_bytes() == b"BLEND"
    state = lan.get(f"/api/runs/{SEEDED}/seed-state", params=[("path", "scene.blend")], headers={TICKET: ticket})
    assert state.status_code == 200 and state.json()["files"][0]["bytes"] == 5
    assert lan.get("/api/health", headers={TICKET: ticket}).status_code == 200  # the LAN probe


def test_seed_ticket_for_another_run_is_refused(tls):
    plain, lan, root = tls
    ticket = issue(plain, SEEDED)
    assert tput(lan, OTHER, "scene.blend", b"x", ticket).status_code == 401
    assert lan.get(f"/api/runs/{OTHER}/seed-state", headers={TICKET: ticket}).status_code == 401
    assert not (root / OTHER).exists()


def test_seed_ticket_opens_nothing_else(tls):
    plain, lan, root = tls
    ticket = issue(plain, SEEDED)
    for method, path in [("GET", "/api/runs"), ("GET", f"/api/runs/{SEEDED}/files"), ("GET", f"/runs/{SEEDED}/metrics.json"),
                         ("POST", "/api/jobs"), ("DELETE", f"/api/runs/{SEEDED}"), ("GET", "/api/queue"),
                         ("PUT", f"/api/runs/{SEEDED}/publication")]:
        assert lan.request(method, path, headers={TICKET: ticket}).status_code == 401, (method, path)
    assert tput(lan, SEEDED, "../escape.txt", b"x", ticket).status_code in (401, 400, 404)


def test_expired_seed_ticket_is_refused(tls, monkeypatch):
    plain, lan, root = tls
    ticket = issue(plain, SEEDED)
    assert tput(lan, SEEDED, "scene.blend", b"x", ticket).status_code == 200
    real = lan_sync._now()
    monkeypatch.setattr(lan_sync, "_now", lambda: real + lan_sync.SEED_TICKET_TTL_S + 1)
    assert tput(lan, SEEDED, "extra.bin", b"x", ticket).status_code == 401
    assert lan.get(f"/api/runs/{SEEDED}/seed-state", headers={TICKET: ticket}).status_code == 401


def test_a_sync_ticket_cannot_seed(tls):
    plain, lan, root = tls
    sync_ticket = issue(plain, scope="sync")
    assert tput(lan, SEEDED, "scene.blend", b"x", sync_ticket).status_code == 401
    assert lan.get(f"/api/runs/{SEEDED}/seed-state", headers={TICKET: sync_ticket}).status_code == 401
    assert not (root / SEEDED).exists()


def test_issuing_a_seed_ticket_validates_the_run_id_and_needs_the_token(tls):
    plain, lan, root = tls
    for bad in ["nounderscores", "../x__y", None, 3]:
        r = plain.post("/api/sync/ticket", json={"scope": "seed", "run_id": bad}, headers={HDR: TOKEN})
        assert r.status_code == 400
    assert plain.post("/api/sync/ticket", json={"scope": "seed", "run_id": SEEDED}).status_code == 401


def test_seed_ticket_lasts_minutes_not_hours():
    assert lan_sync.SEED_TICKET_TTL_S <= 15 * 60 < lan_sync.TICKET_TTL_S + 1
    ticket, expires = lan_sync.issue_ticket("seed", SEEDED)
    assert lan_sync.ticket_info(ticket) == ("seed", SEEDED)
    assert expires - lan_sync._now() <= lan_sync.SEED_TICKET_TTL_S
    assert lan_sync.seed_scope_allows("PUT", f"/api/runs/{SEEDED}/files/renders/capture_result.json", SEEDED)
    assert not lan_sync.seed_scope_allows("PUT", f"/api/runs/{SEEDED}/files/a/../b", SEEDED)
    assert not lan_sync.seed_scope_allows("PUT", f"/api/runs/{SEEDED}/files/.seeding", SEEDED)
