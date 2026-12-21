# bench-runner

One executable that makes a Windows PC a Blender-Bench runner reachable from Eval Lab,
with no port forwarding: the **agent** dials out to the **hub** on the VPS, and the hub
relays Eval Lab's runner calls to the machine's local console.

```
Eval Lab --HTTPS--> hub /hub/r/<id>/...  <--WSS-- agent --HTTP--> console :8765
```

Example hub: `https://runner.example.invalid/hub` (tokens: `~/.blender-bench/hub.toml`
on the dev PC, `/srv/example-hub/hub.toml` on the VPS).

## Runner machine

1. Extract `blender-bench-runner-windows.zip` (built with `-AgentExe`, so
   `bench-runner.exe` is inside) anywhere.
2. Double-click `bench-runner.exe`. A window opens: hub URL, runner token, package folder
   (defaults to the exe's folder), **Connect**. It saves `bench-runner.toml`
   (see `agent.example.toml`) and starts.
3. Setup runs behind the window (`setup-and-start-runner.ps1 -SkipFirewall`, no console
   window): Blender **5.3** (WinGet installs 5.3.0 next to other versions if missing), uv,
   the Python envs and the official MCP bundles. First start takes a while; watch Logs.
4. The window shows Hub / Console / Evals status, with Start/Stop, Check for update,
   Logs, Settings (Save and restart) and "Start with Windows". Closing minimizes;
   **Quit** stops the runner. Opening the exe again brings the window forward.
5. Updates are checked at start, right away when the hub is told a new version is out
   (`publish-runner.ps1` does that), and hourly as a fallback. They are applied only while
   the queue is idle (nothing running or pending); a busy runner retries every 15 s until idle.
6. The agent's log is also written to `<runner folder>/.runner/bench-runner.log`
   (next to the exe when no runner folder is set), rotated to `.log.1` at about 1 MB.
7. A console already on the console port is **adopted**, never restarted for being slow. An
   adopted console that stops answering `/api/health` is replaced only when its process is
   gone (nothing listens on the port, 2 checks), or when no Blender runs and its queue is idle:
   after 3 error answers or 12 timeouts in a row. While Blender runs it is never replaced; while
   its queue last showed a job, not for 30 minutes. A new agent that finds the port held by a
   console that doesn't answer while Blender runs adopts it as busy too.
8. If the window itself crashes (2026-11-29: an egui-wgpu panic when a GPU allocation failed),
   the agent and its hub connection keep running without it, and the runner restarts itself
   (window included, adopting the console) as soon as the queue is idle.
9. The setup script reinstalls the Blender MCP runtime (`.runner/blender-mcp-v1.0.0`) only
   when it fails its check (install record, every bundle file present at its size, venv
   imports `blmcp`), never while a process runs from it, and swaps it in all-or-nothing.
   Its test: `powershell -File scripts/tests/test-mcp-runtime-install.ps1`.

### The job queue across restarts and updates

The console journals its queue to `<runner folder>/.runner/jobs.jsonl` (kept by updates), so a
restart (agent update, crash, reboot) changes this much:

- **Pending jobs, evals included, survive and start again on their own** as soon as the console
  is back. To stop queued evals from running after a restart, pause the queue first: the pause
  survives too, and holds evals only (bakes, GLB and other post jobs keep running).
- An eval that was **running** is not re-run (it spends API credit). It is marked an error,
  unless its run had already written `metrics.json`, in which case it counts as finished and its
  post-steps (bake, orbit, GLB) are queued.
- A running bake/GLB/maintenance job is requeued from scratch (at most 3 times); its process
  tree dies with the console, so nothing half-finished keeps writing into the run.
- If the journal cannot be written (full disk, locked file), evals pause with "job journal not
  writable" rather than start unrecorded; fix the cause, then resume.

`bench-runner agent` runs the same thing headless. From PowerShell, pipe CLI subcommands
through `| Out-Host` (the exe is a window app, so PowerShell otherwise doesn't wait for
or show its output): `.\bench-runner.exe update | Out-Host`.

## Dev PC: the station

`bench-runner station` runs the dev PC's own stack in one quiet window, instead of `scripts/dev-stack.ps1`'s two
PowerShell windows and a Next dev server:

- **Console** on 8766 (`uv run uvicorn console.app:app` in `apps/console`, `BENCH_REPO_ROOT` = the checkout, provider
  keys from the environment as before), supervised by the same code as a runner's console (a healthy console already
  on the port is adopted, never restarted mid-eval).
- **Runner tools**: before the console first starts (and again on every site build, since the pins in
  `scripts/runner-tools.json` can change), the station runs `scripts/install-runner-tools.ps1 -Root <console root>` hidden
  and idempotently, the installer the runner setup also uses (portable Node, GLB optimizer, Brush, splat-transform), so evals
  run here get their splat child jobs. Its output goes to the station log; a failure or warning shows in the window's Tools
  row and never stops the console. `tools = false` turns it off; `splat_work_dir` (default `D:\bench-splat`, written by
  `install-station.ps1` when D: exists) becomes the console's `BENCH_SPLAT_WORK_DIR`.
- **Site** as a production build: `next build` into `apps/web/.next-station-a` or `-b` (the idle one), then
  `next start` on a free loopback port, with `BENCH_DEV=1`, `BENCH_RUNS_DIR` = the checkout's `runs/` and
  `BENCH_RUNNER_CONFIG_FILE` = `data/runner-connection.json`. A small proxy in the exe owns port 3001 and switches to
  the new server only once it answers; a failed build, or one whose server won't start, leaves the old one serving.
  Builds run at below-normal priority.
- **Rebuild** on demand, and a "master moved, rebuild?" banner when the checkout's HEAD differs from the live build.
- **LAN toggle**: binds 0.0.0.0 and shows `http://<lan-ip>:3001/dev/evals` big with a QR code for a phone or tablet; adds the
  same firewall rule as `dev-stack.ps1 -Lan` ("Blender-Bench LAN web (3001)") when it may, else a button asks for
  admin once. The proxy passes the real client in `X-Forwarded-For` and refuses `/api/dev/runner-publish` to LAN
  clients itself.
- **Publish to runners**: the window's Publish card runs the checkout's `scripts/publish-runner.ps1` (Windows
  PowerShell, never Git Bash) through the same job runner as the tools installer, output streamed into the Station log, with
  a visible state (idle, running, succeeded with the revision and kind that shipped, failed with the last lines). Because it
  leaves the PC, the button opens a confirm step naming the branch, short revision and Cargo version that would ship; uncommitted
  runner files (the script's own rule) block it, and a branch other than master needs a ticked box. **Dry run** runs `-DryRun`
  (builds and stages, uploads nothing). One at a time; Quit asks first while one runs (and stops it if confirmed).
- **Update station** (the "This station" card): the installer records which source each exe was built from
  (`bench-runner.build.json` next to it: Cargo version and the last commit touching `apps/runner`, so a commit to the site
  or tasks never counts, a change to the station's own source does, as does a version bump). The card shows what runs, whether
  the checkout has moved on, and "Update station..." (also `bench-runner station --update`, and what `install-station.ps1`
  does when a station is running). After a confirm step that names the version, revision and exe path, the station builds the
  release exe (`install-station.ps1 -BuildOnly`, below-normal priority, output in the Station log), checks that it runs, swaps
  it over itself (the running exe is renamed to `.old`, the new one copied in: the same swap the runner's hub update uses)
  and starts it. The new process waits for the single-instance pipe, then **adopts the running console and the site server**,
  exactly like the restart after a window crash, so a running eval is not interrupted and the site stays up. A failed build or
  install changes nothing and shows the last output lines. A small guard process (the old exe's `station-guard`) watches the
  new station: if nothing answers on the station port within 25 s and it never confirms it is up, it puts the old exe and build
  record back, starts it and leaves a note the restarted station shows (the failed exe stays as `bench-runner.bad`); it does not
  catch an exe that stays up but whose window fails. Refused while a site build or switch, a publish or the tools install
  runs; while it builds, Rebuild/Restart/Stop/Start, `station --rebuild`, Publish and the tools check are locked (the window
  says so), and a job that still began (the site rebuilding itself when master moves) is waited for, up to 30 minutes, before the
  hand-over, because the new station cannot adopt a running build. `:3001` is unreachable for a few seconds during the
  hand-over. `update_command` in station.toml replaces the build step.
- **The window** (overhaul 0.6.0): a fixed header with
  the overall state ("All running", "2 need you", "Starting"), the version, Zoom and Quit; then **Needs you** (one notice per
  problem, worst first, each with its fix: stale console, site behind its branch, failed build, station out of date or a failed
  update, console not answering, tools failed, an unreachable runner or hub, a runner behind the published version, failed
  publish, LAN with no address or firewall rule), **This PC** (site, console with its running jobs, tools), **Runners** (the hub:
  latency, runners online, published version and package revision; then one block per runner in the registry, hub-routed or
  LAN: online or the reason it is not, agent version, latency, freshness, running jobs with progress, queue, last finished job,
  console code verdict), **Publish to runners**, **Open on another device** (LAN, QR), **This station** (update, Start with
  Windows, config) and **Logs** (tabs Station, Console, Site server, Build). From 1000 pt wide the page has two columns.
  Every action that interrupts work or leaves the PC opens an inline confirm panel first (Quit, Restart or Stop console
  while evals run or wait, Publish, Dry run, Update station); a disabled button always prints why. The window opens at
  **150% zoom** (Ctrl +, Ctrl -, Ctrl 0 or the Zoom buttons; remembered as `zoom` in station.toml).
  Runner data comes from each runner's `/api/queue?done=1` (10 s) and `/api/health` (60 s), the hub's
  `/hub/api/runners` (10 s) and `/hub/updates/latest.json` (5 min), all with the registry's tokens, which are never shown or
  logged. The registry entry for this station's own console is the Console row, not a runner block.
  The runner window (`bench-runner.exe` on a runner PC) shares the theme and components; its Stop and Quit ask first while an eval runs.
- **Picture tests** (no window, no focus, no mouse): `cargo test` runs the behaviour tests (clicks, sizes, printed reasons) over
  every named state in `src/station_gui/fixtures.rs` with `egui_kittest`; the committed pictures under `tests/snapshots/`
  (taken at the default 150% zoom, 760 pt wide, and 1100 pt for a few states) are checked with
  `cargo test --test station_snapshots --test runner_snapshots --test ui_gallery -- --ignored`; `UPDATE_SNAPSHOTS=1` rewrites them
  and the diff shows in git.
- Start with Windows (`station --minimized`: minimized without ever being shown or taking focus).
- **Console code check**: the console reports in `/api/health` `code` which git revision of its code (`apps/console/console`, `harness/blenderbench`, `harness/config.toml`, `pyproject.toml`, `uv.lock`) it loaded at start and whether the checkout has moved on (`fresh` / `stale` / `unknown`, rechecked every 45 s). The Console card shows "Console runs older code (...)" with the restart cost when it is stale; Eval Lab shows the same for the local console. A console that outlived a station update is judged by its own start revision. Nothing restarts automatically.
- A replaced server is stopped after the grace period only once nothing still streams from it (at most 2 more
  minutes), and never while a runner publish (`/api/dev/runner-publish`, which lives in that server) runs in it: publish
  calls keep going to that server until the publish ends (cap 90 min), and a rebuild into its slot waits. Starting and
  retiring servers are listed in `state.json`, so a station that dies mid-swap leaves them to the next one to stop.
- One station per PC, window or `--no-window` (single-instance pipe `blender-bench-station`, the runner window's is `blender-bench-runner`; `BENCH_STATION_INSTANCE` names another for a scratch station). A start that cannot take its pipe says why in a message box and the log. The proxy caps open connections at 256.
- The window never activates itself; only launching the exe again brings it forward. A window crash leaves the
  services running and the station restarts itself when no build runs, adopting the console and the site server
  (`.runner/station/state.json`). Quit stops everything (asks twice while an eval or a build runs).

Config: `~/.blender-bench/station.toml` (created on first start; `checkout`, `web_port`, `console_port`, `lan`, and
optional `update_command`, `runs_dir`, `registry_file`, `console_repo_root`, `console_dir`, `console_command`, `state_dir`, `tools`,
`tools_command` (`{script}`, `{root}`, `{checkout}` replaced), `splat_work_dir`, `zoom` (1.0 to 2.5, default 1.5)).
`--config <file>` points at another one; `--no-window` runs the same services in a terminal; `station --rebuild`
asks the running station to rebuild now (scripts, a post-merge hook); `station --update` asks it to update itself.
The station runs from an installed copy outside the build folder (so `cargo build` and `publish-runner.ps1` never hit a
running exe). First install: `scripts\install-station.ps1` (builds, installs with `bench-runner station-install`, starts). After
that the station updates itself from its window; running the script again with a station up just asks it to. A station older
than 0.5.2 cannot be asked: the script then builds and installs under it (the running exe is renamed aside) and you restart the
station by hand once. `-NoStart` always means build and install only.

## Eval Lab

RUNNER CONNECTION -> add runner: URL `https://runner.example.invalid/hub/r/<id>`,
token = the hub's `operator_token`. The agent swaps in the console's own token, so
`runnerProxy.ts` needs no change.

## Hub (VPS)

    # from a git archive of apps/runner in /srv/example-hub/src/apps/runner
    docker build -t bench-hub .
    docker run -d --name bench-hub --restart unless-stopped \
      -p 127.0.0.1:8770:8770 -v /srv/example-hub:/data bench-hub

`/srv/example-hub/hub.toml` from `hub.example.toml` (add a runner = new `[runners]` line +
`docker restart bench-hub`). Caddy, inside the existing site block:

    runner.example.invalid {
        handle_path /hub/* {
            reverse_proxy localhost:8770
        }
        handle {
            reverse_proxy localhost:3000
        }
    }

`GET /hub/api/runners` (operator token) lists runners, whether they're online, their agent
version and `stream_upload` (true when the connected agent sends large bodies over the reverse
upload below, so bulk downloads through the hub don't block that runner's other calls). `POST /hub/api/notify-update` (operator token) tells every connected 0.2+ agent to check
for an update now; 0.1.x agents (no `X-Bench-Runner-Version` on `/connect`) are skipped.

## Shipping code to runners

Set the publishing variables listed in the [root README](../../README.md), then run from a committed checkout in PowerShell.

    scripts\publish-runner.ps1            # -DryRun to stage and show what would ship; -AllowDirty to skip the clean check

It builds the exe and the runner package (`build-runner-archive.ps1 -AgentExe`), reads the hub's
`latest.json`, and then:

- **Package-only** (the usual case: harness, console, tasks or script changes). The package is
  versioned by git revision (`package_revision` in `latest.json` = the zip's `manifest.json`
  `source_revision`). `bench-runner publish-package <zip> <updates_dir>` stages it as
  `blender-bench-runner-<rev12>.zip` and rewrites only the package fields of `latest.json`. An agent
  whose installed `<runner folder>\manifest.json` revision differs waits for an idle queue, stops
  the console (and anything else holding the console port), extracts the package with its own exe
  left out, and lets the supervisor restart the console. No relaunch. A failed extract is logged
  and retried on the next check.
  The manifest also carries `source_dirty` (true when runner code paths had uncommitted changes at
  build time). The console reports both through `GET /api/content` as `package_revision` and
  `package_dirty` (null on a runner without a manifest or an old console), and Eval Lab compares
  them with master over the code paths in `scripts/runner-package-paths.json` (the one list of what
  ships; dirty checks in `build-runner-archive.ps1` and `publish-runner.ps1` cover those paths only,
  because `tasks/` and `contestants.yaml` sync live).
- **Full release**, only when `version` in `Cargo.toml` is newer than the hub's (bump it when the
  Rust code changes): `bench-runner make-release <exe> <updates_dir> --package <zip>` writes a new
  `latest.json`; agents swap the exe, extract the package and relaunch. If the package fails to
  extract, the exe swap is rolled back.

Then it uploads with scp (zip and exe first, `latest.json` last) to `/srv/example-hub/updates/` and
calls `/hub/api/notify-update`, so runners pick it up within seconds when idle. `.runner/` state
(tokens, keys, Python envs) isn't in the package and survives. Integrity is sha256 over HTTPS from
the token-gated hub; manifests aren't signed. 0.1.x agents ignore `package_revision` (unknown JSON
fields are skipped) and only take full releases.

## Limits

Requests and small responses travel base64 in one WebSocket message (about 1 GB cap, held in
memory). Since 0.3.0, responses over 1 MiB or of unknown length are streamed instead: the agent
(which declares `X-Bench-Runner-Caps: stream_upload` on `/connect`) gets a
`{"type":"caps","stream_upload":true}` frame from the hub as its first frame, and then answers
with a small `{"id","status","headers","stream":true}` frame plus `POST {hub}/resp/{id}` (runner
bearer token) carrying the console's body, never buffered. The hub pairs the two (either may
arrive first; each waits up to 30 s), sends status and headers only once the upload is in (else
504), and pipes it to the client through a few-chunk channel; a client that disconnects ends the
upload and the console read. Old agents and old hubs stay on the inline path. Order of rollout:
hub first, then agents. No tray icon (closing minimizes to the taskbar). Deleted files in a
new package aren't removed from runners.

    cargo test   # unit + end-to-end relay test (fake console, real hub + agent)
