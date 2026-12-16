# Blender-Bench Run Console — Backend

A local FastAPI service wrapping the `blenderbench` harness. It is the execution
backend for the main site's dev-only `/dev/evals` workspace and also keeps its
older static frontend as a fallback.

## Run it

```sh
cd apps/console
uv sync
OPENROUTER_API_KEY=sk-... uv run uvicorn console.app:app --port 8765
```

Then hit the JSON API at `http://127.0.0.1:8765/api/...` and static run
artifacts at `http://127.0.0.1:8765/runs/<run_id>/renders/hero.png`.

For LAN use, bind Uvicorn to `0.0.0.0` and set `BENCH_RUNNER_TOKEN`. When
the token is present, all API, frontend, and artifact requests require the
`X-Blender-Bench-Token` header. `GET /api/health` reports connection and
configuration readiness without launching Blender.

The portable Windows runner may start without `OPENROUTER_API_KEY`. After
pairing, `POST /api/settings/{route}` (`openrouter`, `anthropic`, `openai`,
`google` -- a Gemini API key)
protects the submitted key for that provider route with current-user Windows
DPAPI and activates it for new jobs; `DELETE` removes it.
Neither endpoint returns the value, and both reject mutation during an active
eval. Because the default LAN connection is HTTP, configure credentials only
on a trusted Private network unless HTTPS is provided in front of the runner.

The packaged runner uses Blender Lab MCP v1.0.0 from the official addon ZIP and
MCPB release assets. Setup verifies both assets, frozen-syncs the MCPB into a
separate environment, and reports its provenance through health.

## Important: runs are LIVE and SERIAL

- Launching a run (`POST /api/runs`) **opens a real Blender GUI window** and
  drives it over MCP (port 9876). It costs real OpenRouter API tokens.
- Only **one run at a time**: Blender's GUI + port 9876 allow a single session.
  Additional single or batch requests join the serial queue.
- Each contestant needs its own route's key (`anthropic/*` -> Anthropic,
  `openai/*` -> OpenAI, `google/*` -> a Gemini API key or a Vertex AI project,
  everything else -> OpenRouter), configured through
  Eval Lab or the environment; a launch whose contestant lacks it returns
  `400` naming the key.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET  | `/api/health` | Report Blender, official MCP, key, and queue readiness |
| POST | `/api/settings/{route}` | DPAPI-protect and activate a runner-local key (`openrouter`, `anthropic`, `openai`, `google`) |
| DELETE | `/api/settings/{route}` | Remove that route's protected runner-local key |
| GET  | `/api/contestants` | List contestants from `harness/contestants.yaml` |
| POST | `/api/contestants` | Append a contestant (409 on duplicate slug) |
| GET  | `/api/tasks` | List tasks from `tasks/*.md` |
| GET  | `/api/content` | `{hash, files}` of the benchmark content set: `tasks/` (minus any `_fetched/` path) + `harness/contestants.yaml` |
| PUT  | `/api/content` | Replace that content set with a zip body (validated hostile-first, staged, then applied; `_fetched/` never touched); returns the new hash |
| GET  | `/api/run-matrix` | Historical task/contestant coverage |
| POST | `/api/runs` | Launch a run in the background |
| POST | `/api/batch` | Queue a task × contestant batch; optional `skip_completed` |
| GET  | `/api/queue` | Running, pending, and recently completed serial jobs |
| POST | `/api/queue/clear` | Clear pending jobs without interrupting the active run |
| POST | `/api/queue/cancel` | Stop the active Blender run while preserving pending jobs |
| GET  | `/api/runs/current` | In-progress / last run status (`idle` if none) |
| GET  | `/api/runs` | Past-run summaries, newest first |
| GET  | `/api/runs/{run_id}` | Full metrics + artifact URLs |
| PUT  | `/api/runs/{run_id}/publication` | Select/unselect a successful run for deployment |
| —    | `/runs/...` | Static run artifacts (StaticFiles mount) |
| POST | `/api/sync/ticket` | `{ticket, expires_iso, lan:[{host,port}], cert_sha256, runner_id}` for LAN run sync |

Run sync over the LAN (runner-agent-014, `console/lan_sync.py`): on a runner
(`BENCH_RUNNER_TOKEN` set) the console also serves the same app over TLS on
`BENCH_LAN_TLS_PORT` (default 8767, `off` disables), with a self-signed EC P-256
cert kept in `.runner/lan-tls/` (`cert_sha256` = sha256 of its DER, lowercase
hex; the dev PC pins it). A ticket from `POST /api/sync/ticket` lasts 15 min and,
sent as `X-Bench-Sync-Ticket`, replaces the runner token **only** on the TLS
listener and only for `GET /api/health`, `GET /api/runs`,
`GET /api/runs/{id}/files` and `GET /runs/{id}/<file>` of finished runs whose id
has the run-id shape (`__`, no leading `.`/`_`, no separators). Everything else
is 401. `/api/runs` summaries carry `fingerprint` (sha1 over sorted
`relpath\0size\0mtime_ns\n`, cached on the run dir + `metrics.json` mtimes);
`/api/health` carries `lan: {tls_port, firewall, profile}`. Open the ports once
with `scripts/runner-lan-enable.ps1` (elevated).

Repo paths default to this checkout; override the repo root with the
`BENCH_REPO_ROOT` env var (used by the tests).

Content sync: the dev PC is the source of truth for `tasks/` and
`harness/contestants.yaml`. Eval Lab (`POST /api/dev/runner-content-sync`)
compares its hash with the runner's `GET /api/content` before every launch and
PUTs a zip of the content set when they differ. The hash is sha256 over sorted
`<posix relpath>	<sha256 of bytes>
` lines; `console/content.py` and
`apps/web/lib/runnerContent.ts` both implement it and pin one shared test
vector. Uploads are capped (300 MB uncompressed, 5000 files) and refused whole
on any absolute/drive/backslash/`..` path, symlink, duplicate, `_fetched` or
out-of-set entry. Applying during a run is safe: the harness reads its task at
run start.

Publication choices are stored atomically in
`data/published-runs.json`. This generated local manifest is the handoff to the
deployment sync; unsuccessful runs cannot be selected.

## Tests

```sh
cd apps/console
uv run pytest -q
```

Tests are hermetic — no Blender, no network. They point the app at a temp
fixture repo and monkeypatch `run_once`.
