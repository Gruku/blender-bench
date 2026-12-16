// User intent: a runner must stay up and recover cleanly (runner-agent-015): the agent adopts a healthy console
// instead of killing a running eval, clears a stale one, reads console output only from a file (never a pipe), and
// survives a big hub transfer while the console floods its log across rotations.
use axum::{
    body::{Body, Bytes},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use bench_runner::{
    agent::{AgentConfig, Shared, CONSOLE_LOG, CONSOLE_SERVICE},
    hub::HubConfig,
};
use futures_util::StreamExt;
use std::{
    collections::HashMap,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

const TOKEN: &str = "console-secret";
static CHUNK: [u8; 64 << 10] = [b'x'; 64 << 10];

async fn spawn(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{addr}")
}

/// Stands in for apps/console: `/api/health` (healthy or not), an idle queue, and a `big` body of `big` bytes.
fn fake_console(healthy: bool, big: u64) -> Router {
    let authed = |h: &HeaderMap| h.get("x-blender-bench-token").and_then(|v| v.to_str().ok()) == Some(TOKEN);
    Router::new()
        .route(
            "/api/health",
            get(move |h: HeaderMap| async move {
                if !healthy {
                    return (StatusCode::SERVICE_UNAVAILABLE, "wedged").into_response();
                }
                if !authed(&h) {
                    return (StatusCode::UNAUTHORIZED, "bad token").into_response();
                }
                Json(serde_json::json!({ "ok": true, "service": CONSOLE_SERVICE })).into_response()
            }),
        )
        .route("/api/queue", get(|| async { Json(serde_json::json!({ "counts": { "running": 0, "pending": 0 } })) }))
        .route(
            "/big",
            get(move || async move {
                let chunks = futures_util::stream::iter(0..big / CHUNK.len() as u64)
                    .map(|_| Ok::<_, std::io::Error>(Bytes::from_static(&CHUNK)));
                ([("content-length", big.to_string())], Body::from_stream(chunks)).into_response()
            }),
        )
}

/// A runner package folder whose setup script records that it ran (and with which console log), floods its
/// stdout and stderr, then idles like a serving console.
fn runner_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("bench-runner-it-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join(".runner")).unwrap();
    std::fs::write(
        dir.join("setup-and-start-runner.ps1"),
        "param([switch]$SkipFirewall)\r\n\
         Set-Content -LiteralPath (Join-Path $PSScriptRoot 'ran.txt') -Value $env:BENCH_CONSOLE_LOG\r\n\
         Write-Host 'fake console starting'\r\n\
         1..3000 | ForEach-Object { Write-Output \"flood line $_\" }\r\n\
         [Console]::Error.WriteLine('fake console stderr line')\r\n\
         Write-Host 'fake console serving'\r\n\
         Start-Sleep -Seconds 300\r\n",
    )
    .unwrap();
    dir
}

fn config(console_url: String, hub_url: String, dir: &Path) -> AgentConfig {
    AgentConfig {
        hub_url,
        runner_token: "runner-secret".into(),
        console_url,
        console_token: Some(TOKEN.into()),
        runner_dir: Some(dir.to_path_buf()),
        auto_update: false,
    }
}

async fn wait_for_log(shared: &Shared, needle: &str, within: Duration) {
    let t = Instant::now();
    while !shared.log_lines().iter().any(|l| l.contains(needle)) {
        assert!(t.elapsed() < within, "no {needle:?} in the agent log: {:#?}", shared.log_lines());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn adopts_a_healthy_console_instead_of_restarting_it() {
    let console = spawn(fake_console(true, 0)).await;
    let dir = runner_dir("adopt");
    let shared = Shared::new();
    let cfg = Arc::new(config(console, String::new(), &dir));
    tokio::spawn(bench_runner::agent::supervise(dir.clone(), cfg, reqwest::Client::new(), shared.clone()));

    wait_for_log(&shared, "adopting the healthy console", Duration::from_secs(15)).await;
    // Still adopted a while later: the setup script (which kills port holders, and so a running eval) never ran.
    tokio::time::sleep(Duration::from_secs(7)).await;
    assert!(!dir.join("ran.txt").exists(), "the setup script ran: {:#?}", shared.log_lines());
    assert!(!shared.log_lines().iter().any(|l| l.contains("starting console")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replaces_a_wedged_console_and_reads_its_output_from_a_file() {
    // Something holds the console port but doesn't answer health: after a few tries it is treated as stale.
    let console = spawn(fake_console(false, 0)).await;
    let dir = runner_dir("wedged");
    let shared = Shared::new();
    // Not busy: no Blender (this PC may have one open).
    shared.set_blender_image("bench-runner-no-such-blender.exe");
    let cfg = Arc::new(config(console, String::new(), &dir));
    tokio::spawn(bench_runner::agent::supervise(dir.clone(), cfg, reqwest::Client::new(), shared.clone()));

    wait_for_log(&shared, "starting console via", Duration::from_secs(20)).await;
    wait_for_log(&shared, "[console] fake console serving", Duration::from_secs(30)).await;
    let log = dir.join(".runner").join(CONSOLE_LOG);
    let told = std::fs::read_to_string(dir.join("ran.txt")).unwrap();
    assert_eq!(told.trim(), log.display().to_string(), "the console must be told where to log");
    let lines = shared.log_lines();
    assert!(lines.iter().any(|l| l == "[console] flood line 3000"));
    assert!(lines.iter().any(|l| l == "[console] fake console stderr line"));
    // Stdout and stderr went to the file, not to a pipe the agent holds.
    let text = std::fs::read_to_string(&log).unwrap();
    assert!(text.contains("flood line 1\r\n") || text.contains("flood line 1\n"));
    assert!(text.contains("fake console stderr line"));

    shared.set_enabled(false);
    wait_for_log(&shared, "console stopped", Duration::from_secs(20)).await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A console whose health answers can be switched off mid-test (503 while "busy").
fn switchable_console(healthy: Arc<AtomicBool>) -> Router {
    Router::new()
        .route(
            "/api/health",
            get(move || {
                let healthy = healthy.load(Ordering::Relaxed);
                async move {
                    if healthy {
                        Json(serde_json::json!({ "ok": true, "service": CONSOLE_SERVICE })).into_response()
                    } else {
                        (StatusCode::SERVICE_UNAVAILABLE, "busy").into_response()
                    }
                }
            }),
        )
        .route("/api/queue", get(|| async { Json(serde_json::json!({ "counts": { "running": 1, "pending": 0 } })) }))
}

/// 2026-11-29 j598: an adopted console that stopped answering mid-eval was declared dead after three checks and the
/// setup script ran under the live eval. While its queue shows a job it stays adopted; once idle it is replaced.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn keeps_a_busy_adopted_console_and_replaces_it_only_when_idle() {
    let healthy = Arc::new(AtomicBool::new(true));
    let console = spawn(switchable_console(healthy.clone())).await;
    let dir = runner_dir("busy");
    let shared = Shared::new();
    shared.set_blender_image("bench-runner-no-such-blender.exe");
    // What the agent's queue poller would have read: one eval running.
    shared.evals_running.store(1, Ordering::Relaxed);
    let cfg = Arc::new(config(console, String::new(), &dir));
    tokio::spawn(bench_runner::agent::supervise(dir.clone(), cfg, reqwest::Client::new(), shared.clone()));
    wait_for_log(&shared, "adopting the healthy console", Duration::from_secs(15)).await;

    healthy.store(false, Ordering::Relaxed);
    wait_for_log(&shared, "did not answer health (Bad, 1 in a row)", Duration::from_secs(15)).await;
    // The old rule gave up after 3 failed checks (15 s); stay well past that.
    tokio::time::sleep(Duration::from_secs(22)).await;
    assert!(!dir.join("ran.txt").exists(), "a busy console was restarted: {:#?}", shared.log_lines());
    assert!(!shared.log_lines().iter().any(|l| l.contains("giving up the adopted console")));

    // The queue empties (as the poller would see once the console answers it) but health keeps failing.
    shared.evals_running.store(0, Ordering::Relaxed);
    healthy.store(true, Ordering::Relaxed);
    wait_for_log(&shared, "answers again after", Duration::from_secs(15)).await;
    healthy.store(false, Ordering::Relaxed);
    wait_for_log(&shared, "giving up the adopted console", Duration::from_secs(30)).await;
    wait_for_log(&shared, "starting console via", Duration::from_secs(30)).await;
    shared.set_enabled(false);
    wait_for_log(&shared, "console stopped", Duration::from_secs(20)).await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A new agent (after a crash or update) finds the port held by a console that doesn't answer while Blender runs:
/// it adopts it as busy instead of running the setup script, which would kill the eval.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn adopts_an_unanswering_console_while_blender_runs() {
    let console = spawn(fake_console(false, 0)).await;
    let dir = runner_dir("blender-busy");
    let shared = Shared::new();
    // This test process stands in for Blender.
    let me = std::env::current_exe().unwrap();
    shared.set_blender_image(me.file_name().unwrap().to_str().unwrap());
    let cfg = Arc::new(config(console, String::new(), &dir));
    tokio::spawn(bench_runner::agent::supervise(dir.clone(), cfg, reqwest::Client::new(), shared.clone()));
    wait_for_log(&shared, "but Blender is running, so it is busy", Duration::from_secs(20)).await;
    wait_for_log(&shared, "Blender is running, so it is not restarted", Duration::from_secs(15)).await;
    tokio::time::sleep(Duration::from_secs(12)).await;
    assert!(!dir.join("ran.txt").exists(), "the setup script ran under a live eval: {:#?}", shared.log_lines());
    let _ = std::fs::remove_dir_all(&dir);
}

/// The field crashes: a ~500 MB run streamed through the hub (crash 1, 22 MB in) while the console flooded the
/// agent with glTF export lines across a log rotation (crash 2). Both at once, through the real agent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn big_hub_transfer_during_a_console_line_flood() {
    const BIG: u64 = 512 << 20;
    // Past CONSOLE_LOG_MAX (8 MiB), so the console log rotates at least once mid-transfer.
    const FLOOD_MIN: u64 = 40_000;
    let console = spawn(fake_console(true, BIG)).await;
    let hub = spawn(bench_runner::hub::router(HubConfig {
        listen: String::new(),
        operator_token: "operator".into(),
        updates_dir: None,
        runners: HashMap::from([("box1".into(), "runner-secret".into())]),
    }))
    .await;
    let dir = runner_dir("flood");
    let shared = Shared::new();
    tokio::spawn(bench_runner::agent::run(config(console, hub.clone(), &dir), shared.clone()));
    wait_for_log(&shared, "adopting the healthy console", Duration::from_secs(15)).await;
    let http = reqwest::Client::new();
    let t = Instant::now();
    while !shared.hub_online.load(Ordering::Relaxed) {
        assert!(t.elapsed() < Duration::from_secs(10), "agent never reached the hub");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // The console writes its own log file (stdio_guard) in bursts for as long as the run streams.
    let streaming = Arc::new(AtomicBool::new(true));
    let flood = {
        let log = dir.join(".runner").join(CONSOLE_LOG);
        let streaming = streaming.clone();
        std::thread::spawn(move || {
            let mut f = std::fs::OpenOptions::new().create(true).append(true).open(log).unwrap();
            let pad = "x".repeat(220);
            let mut i = 0u64;
            while i < FLOOD_MIN || streaming.load(Ordering::Relaxed) {
                i += 1;
                f.write_all(format!("INFO: glTF export line {i} of the robotic-arm-animate scene {pad}
").as_bytes()).unwrap();
                if i % 500 == 0 {
                    std::thread::sleep(Duration::from_millis(1));
                }
            }
            f.write_all(format!("flood done after {i} lines
").as_bytes()).unwrap();
            i
        })
    };
    let r = http.get(format!("{hub}/r/box1/big")).header("x-blender-bench-token", "operator").send().await.unwrap();
    assert_eq!(r.status(), 200);
    let mut body = r.bytes_stream();
    let mut got = 0u64;
    while let Some(chunk) = body.next().await {
        let chunk = chunk.unwrap();
        assert!(chunk.iter().all(|b| *b == b'x'));
        got += chunk.len() as u64;
    }
    assert_eq!(got, BIG);
    streaming.store(false, Ordering::Relaxed);
    let lines = flood.join().unwrap();

    wait_for_log(&shared, &format!("[console] flood done after {lines} lines"), Duration::from_secs(30)).await;
    let state = dir.join(".runner");
    assert!(state.join("bench-runner.log.1").exists(), "the agent log never rotated under the flood");
    assert!(state.join("console.log.1").exists(), "the console log never rotated under the flood");
    assert!(shared.hub_online.load(Ordering::Relaxed), "the agent lost the hub");
    assert!(!dir.join("ran.txt").exists(), "a healthy console was restarted");
    println!("{} MiB streamed during a {lines}-line flood in {:?}", BIG >> 20, t.elapsed());
    let _ = std::fs::remove_dir_all(&dir);
}
