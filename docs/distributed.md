# Connect a second PC

Station runs the site and Eval Lab. Runner starts the worker console, Blender and its queue. Each machine runs one evaluation at a time. You can connect directly on a trusted LAN or operate a Hub for remote workers.

```text
Station / Eval Lab  ── HTTPS ──►  your Hub  ◄── WSS ──  Runner  ──►  local console
```

Use disposable workers with an interactive Windows desktop. Anyone controlling a worker can run model-generated code on it. Protect operator access accordingly. The hosted leaderboard does not provide a public relay.

## Option A · private LAN

1. Verify and extract `Blender-Bench-Runner-Windows.zip` on a second Windows x64 PC. Run **start-runner.cmd**. First setup needs internet, can install Blender 5.3 and uv, downloads the official MCP bundles and may request a Private-network firewall rule.
2. Keep the launcher open. Copy the printed LAN URL and pairing token privately. Use a trusted isolated network only. Plain HTTP exposes traffic to network observers. Never forward port 8765 to the internet.
3. On Station, open [Eval Lab](http://127.0.0.1:3001/dev/evals) → **Runner & Keys** → **Runner Connection**. Add the URL and pairing token, then **Save & Test**. Use the Hub option with TLS for untrusted networks.
4. Check the [worker checklist](#worker-checklist). See the [LAN reference](runner/README.md) for credentials, ports and advanced processing options.

## Option B · your own Hub

Use the Linux x86-64 binary on a host you administer. The same program also supports `hub` on Windows. The commands below run the Linux service in the foreground for a first check.

```sh
chmod +x Blender-Bench-Hub-Linux
umask 077
mkdir -p updates
./Blender-Bench-Hub-Linux gen-token
./Blender-Bench-Hub-Linux gen-token
```

Store the two different values privately. Create `hub.toml` with one operator token and a unique token for each worker. Replace both placeholders before starting. Never distribute this file.

```toml
listen = "127.0.0.1:8770"
operator_token = "REPLACE_WITH_FIRST_VALUE"
updates_dir = "./updates"

[runners]
renderbox = "REPLACE_WITH_SECOND_VALUE"
```

Run `./Blender-Bench-Hub-Linux hub --config hub.toml` as an unprivileged user. For persistent operation use a service manager with the same working directory. Put a TLS proxy in front. For example, on a dedicated domain you control, Caddy can strip the prefix and forward WebSocket upgrades.

```caddy
bench.example.org {
    handle_path /hub/* {
        reverse_proxy 127.0.0.1:8770
    }
}
```

| Where | URL after replacing the domain | Credential |
| --- | --- | --- |
| Worker · **bench-runner.exe** → **Connect** | `https://bench.example.org/hub` | Token for `renderbox` |
| Station · **Runner Connection** → **Save & Test** | `https://bench.example.org/hub/r/renderbox` | Operator token |

![Runner setup with an example Hub URL and empty token](images/runner-setup.png)

Select the extracted Runner folder. Do not start the LAN launcher for this route. Keep each worker's configuration private. Add another worker by generating its own token, adding a new ID under `[runners]` and restarting the Hub when idle. Repeat pairing with the new ID.

## Worker checklist

1. Before adding provider keys, confirm the runner is online and health reports the expected Blender and MCP versions. Missing provider credentials can leave an otherwise connected worker degraded.
2. On the selected worker, configure only the provider you intend to use. Check **Save & Test** again. If authentication fails, check the worker ID, route and token roles. If offline, check the worker log and proxy path.
3. After checking costs and isolation, submit one small task through Eval Lab. Confirm the selected machine shows the job and receives the output. Check its render before scheduling a batch. Verify tasks and contestants on each worker before comparing results.
4. Keep `.runner`, `bench-runner.toml`, registry files, logs and keys private. Drain the queue before quitting or upgrading. Only use an update host you trust. Updates use hashes over HTTPS and have no independent signature.

## Build and update

From a clean source checkout on Windows, run `cargo build --release --locked --manifest-path apps/runner/Cargo.toml`, then `.\scripts\build-runner-archive.ps1 -AgentExe .\apps\runner\target\release\bench-runner.exe`. Test the new ZIP on a spare worker. Keep the last working package for rollback. For fleet updates, configure your own [publishing settings](../README.md) and review the [update protocol](../apps/runner/README.md#shipping-code-to-runners) before publishing. A publisher can replace code on every connected machine.
