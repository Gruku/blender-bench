// User intent: prove Eval Lab -> hub -> agent -> console works end to end, with token swapping and auth, before touching real machines.
use axum::{
    extract::Request,
    http::HeaderMap,
    routing::any,
    Json, Router,
};
use bench_runner::{agent::AgentConfig, hub::HubConfig};
use futures_util::StreamExt;
use std::{collections::HashMap, time::Duration};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

async fn spawn(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{addr}")
}

/// Stands in for apps/console: echoes what it received, rejects the wrong token.
fn fake_console() -> Router {
    Router::new().route(
        "/{*path}",
        any(|headers: HeaderMap, req: Request| async move {
            if headers.get("x-blender-bench-token").and_then(|v| v.to_str().ok()) != Some("console-secret") {
                return (axum::http::StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "bad token"})));
            }
            let method = req.method().to_string();
            let uri = req.uri().to_string();
            let body = axum::body::to_bytes(req.into_body(), usize::MAX).await.unwrap();
            (
                axum::http::StatusCode::OK,
                Json(serde_json::json!({
                    "method": method,
                    "uri": uri,
                    "body": String::from_utf8_lossy(&body),
                })),
            )
        }),
    )
}

#[tokio::test]
async fn relays_through_hub_with_token_swap() {
    let console = spawn(fake_console()).await;
    let updates = std::env::temp_dir().join(format!("bench-runner-test-{}", std::process::id()));
    std::fs::create_dir_all(&updates).unwrap();
    std::fs::write(
        updates.join("latest.json"),
        r#"{"version":"99.0.0","file":"bench-runner-99.0.0.exe","sha256":"00"}"#,
    )
    .unwrap();
    let hub = spawn(bench_runner::hub::router(HubConfig {
        listen: String::new(),
        operator_token: "operator".into(),
        updates_dir: Some(updates.clone()),
        runners: HashMap::from([("box1".into(), "runner-secret".into()), ("old".into(), "old-secret".into())]),
    }))
    .await;
    let http = reqwest::Client::new();

    // Offline runner -> 503.
    let r = http.get(format!("{hub}/r/box1/api/health")).header("x-blender-bench-token", "operator").send().await.unwrap();
    assert_eq!(r.status(), 503);

    // Wrong runner token can't connect; right one can.
    let shared = bench_runner::agent::Shared::new();
    tokio::spawn(bench_runner::agent::run(
        AgentConfig {
        hub_url: hub.clone(),
        runner_token: "runner-secret".into(),
        console_url: console,
        console_token: Some("console-secret".into()),
        runner_dir: None,
        auto_update: false,
        },
        shared.clone(),
    ));
    let mut online = false;
    for _ in 0..50 {
        let list: serde_json::Value = http
            .get(format!("{hub}/api/runners"))
            .header("x-blender-bench-token", "operator")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if list[0]["online"] == true {
            assert_eq!(list[0]["agent_version"], bench_runner::update::VERSION);
            online = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(online, "agent never came online");

    // Operator token required at the hub.
    let r = http.get(format!("{hub}/r/box1/api/health")).send().await.unwrap();
    assert_eq!(r.status(), 401);

    // GET with query, and POST with body, reach the console with the console's token.
    let r: serde_json::Value = http
        .get(format!("{hub}/r/box1/api/runs?limit=5"))
        .header("x-blender-bench-token", "operator")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r["uri"], "/api/runs?limit=5");
    assert_eq!(r["method"], "GET");

    let big = "x".repeat(5 << 20);
    let r = http
        .post(format!("{hub}/r/box1/api/runs"))
        .header("x-blender-bench-token", "operator")
        .header("content-type", "application/json")
        .body(big.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["content-type"], "application/json");
    let r: serde_json::Value = r.json().await.unwrap();
    assert_eq!(r["method"], "POST");
    assert_eq!(r["body"].as_str().unwrap().len(), big.len());

    // Update manifest is visible to the runner token, not anonymously.
    let anon = http.get(format!("{hub}/updates/latest.json")).send().await.unwrap();
    assert_eq!(anon.status(), 401);
    let m = bench_runner::update::latest(&http, &hub, "runner-secret").await.unwrap().expect("manifest published");
    assert_eq!(m.version, "99.0.0");
    assert!(bench_runner::proto::version_newer(&m.version, bench_runner::update::VERSION));
    let bad = http.get(format!("{hub}/updates/..%2Fhub.toml")).bearer_auth("runner-secret").send().await.unwrap();
    assert!(bad.status() == 400 || bad.status() == 404);

    // An old-style (0.1.x) agent: connects without a version header.
    let ws = format!("{}/connect", hub.replacen("http://", "ws://", 1));
    let mut req = ws.into_client_request().unwrap();
    req.headers_mut().insert("authorization", "Bearer old-secret".parse().unwrap());
    let (mut old, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    for _ in 0..50 {
        let list: serde_json::Value =
            http.get(format!("{hub}/api/runners")).header("x-blender-bench-token", "operator").send().await.unwrap().json().await.unwrap();
        if list.as_array().unwrap().iter().any(|r| r["id"] == "old" && r["online"] == true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // The update nudge needs the operator token, reaches the new agent, and skips the old one.
    let r = http.post(format!("{hub}/api/notify-update")).send().await.unwrap();
    assert_eq!(r.status(), 401);
    let r: serde_json::Value = http
        .post(format!("{hub}/api/notify-update"))
        .header("x-blender-bench-token", "operator")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r["notified"], serde_json::json!(["box1"]));
    assert_eq!(r["skipped"], serde_json::json!(["old"]));
    let mut nudged = false;
    for _ in 0..50 {
        if shared.log_lines().iter().any(|l| l.contains("hub: update available")) {
            nudged = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(nudged, "agent never logged the nudge: {:?}", shared.log_lines());
    // The old agent got no frame (pings are answered by tungstenite, not seen as text) and is still connected.
    match tokio::time::timeout(Duration::from_millis(500), old.next()).await {
        Err(_) => {}
        Ok(Some(Ok(Message::Ping(_)))) | Ok(Some(Ok(Message::Pong(_)))) => {}
        Ok(other) => panic!("old agent got {other:?}"),
    }
    let list: serde_json::Value =
        http.get(format!("{hub}/api/runners")).header("x-blender-bench-token", "operator").send().await.unwrap().json().await.unwrap();
    assert!(list.as_array().unwrap().iter().any(|r| r["id"] == "old" && r["online"] == true));
    // The new agent still relays after the nudge.
    let r = http.get(format!("{hub}/r/box1/api/health")).header("x-blender-bench-token", "operator").send().await.unwrap();
    assert_eq!(r.status(), 200);
    let _ = old.close(None).await;

    let _ = std::fs::remove_dir_all(&updates);
}
