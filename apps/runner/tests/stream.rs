// User intent: prove large hub responses travel as a separate streamed upload, so one big download never stalls
// other calls to that runner, and that old agents / old hubs keep working on the v1 inline path (runner-agent-014).
use axum::{
    body::{Body, Bytes},
    extract::ws::WebSocketUpgrade,
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use bench_runner::{
    agent::{AgentConfig, Shared},
    hub::HubConfig,
    proto::{self, RelayRequest, RelayResponse},
};
use futures_util::{SinkExt, StreamExt};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

const BIG: u64 = 200 << 20;
const MEDIUM: usize = 3 << 20;
static CHUNK: [u8; 64 << 10] = [b'x'; 64 << 10];

async fn spawn(router: Router) -> (String, SocketAddr) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (format!("http://{addr}"), addr)
}

/// Sets its flag when dropped: proves the console's response stream was closed.
struct DropFlag(Arc<AtomicBool>);
impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Stands in for apps/console: a small listing, a 200 MiB file, a 3 MiB file, and an endless unknown-length body.
fn fake_console(endless_dropped: Arc<AtomicBool>) -> Router {
    let authed = |h: &HeaderMap| h.get("x-blender-bench-token").and_then(|v| v.to_str().ok()) == Some("console-secret");
    Router::new()
        .route(
            "/api/runs",
            get(move |h: HeaderMap| async move {
                if !authed(&h) {
                    return (axum::http::StatusCode::UNAUTHORIZED, "bad token").into_response();
                }
                Json(serde_json::json!({ "runs": ["a__b"] })).into_response()
            }),
        )
        .route(
            "/big",
            get(|| async {
                let chunks = futures_util::stream::iter(0..BIG / CHUNK.len() as u64)
                    .map(|_| Ok::<_, std::io::Error>(Bytes::from_static(&CHUNK)));
                ([("content-type", "application/octet-stream"), ("content-length", &BIG.to_string())], Body::from_stream(chunks))
                    .into_response()
            }),
        )
        .route("/medium", get(|| async { vec![b'm'; MEDIUM] }))
        .route(
            "/endless",
            get(move || {
                let flag = endless_dropped.clone();
                async move {
                    let guard = DropFlag(flag);
                    let chunks = futures_util::stream::repeat_with(move || {
                        let _keep = &guard;
                        Ok::<_, std::io::Error>(Bytes::from_static(&CHUNK))
                    });
                    Response::new(Body::from_stream(chunks))
                }
            }),
        )
}

/// A link shared by every connection through it, throttled to `rate` bytes/s (one token bucket, FIFO reservations).
struct Link {
    rate: f64,
    next: Mutex<tokio::time::Instant>,
}

impl Link {
    async fn pass(&self, n: usize) {
        let at = {
            let mut next = self.next.lock().unwrap();
            let start = (*next).max(tokio::time::Instant::now());
            *next = start + Duration::from_secs_f64(n as f64 / self.rate);
            start
        };
        // Windows timers tick coarsely; only sleep once the link is actually behind.
        if at > tokio::time::Instant::now() + Duration::from_millis(2) {
            tokio::time::sleep_until(at).await;
        }
    }
}

async fn pump(mut r: tokio::net::tcp::OwnedReadHalf, mut w: tokio::net::tcp::OwnedWriteHalf, link: Arc<Link>) {
    let mut buf = vec![0u8; 16 << 10];
    loop {
        let n = match r.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        link.pass(n).await;
        if w.write_all(&buf[..n]).await.is_err() {
            break;
        }
    }
    let _ = w.shutdown().await;
}

/// TCP proxy to `target` over one throttled link: the runner's uplink to the hub.
async fn throttled_proxy(target: SocketAddr, rate: f64) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let link = Arc::new(Link { rate, next: Mutex::new(tokio::time::Instant::now()) });
    tokio::spawn(async move {
        while let Ok((inbound, _)) = listener.accept().await {
            let link = link.clone();
            tokio::spawn(async move {
                let Ok(outbound) = tokio::net::TcpStream::connect(target).await else { return };
                let (ir, iw) = inbound.into_split();
                let (or, ow) = outbound.into_split();
                tokio::spawn(pump(ir, ow, link.clone()));
                tokio::spawn(pump(or, iw, link));
            });
        }
    });
    format!("http://{addr}")
}

fn hub_router() -> Router {
    bench_runner::hub::router(HubConfig {
        listen: String::new(),
        operator_token: "operator".into(),
        updates_dir: None,
        runners: HashMap::from([
            ("box1".into(), "runner-secret".into()),
            ("box2".into(), "box2-secret".into()),
            ("old".into(), "old-secret".into()),
        ]),
    })
}

async fn runners(http: &reqwest::Client, hub: &str) -> Vec<serde_json::Value> {
    let list: serde_json::Value =
        http.get(format!("{hub}/api/runners")).header("x-blender-bench-token", "operator").send().await.unwrap().json().await.unwrap();
    list.as_array().unwrap().clone()
}

async fn wait_online(http: &reqwest::Client, hub: &str, id: &str) -> serde_json::Value {
    for _ in 0..100 {
        if let Some(r) = runners(http, hub).await.into_iter().find(|r| r["id"] == id && r["online"] == true) {
            return r;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("runner {id} never came online");
}

fn start_agent(hub_url: String, console: String) -> Arc<Shared> {
    let shared = Shared::new();
    tokio::spawn(bench_runner::agent::run(
        AgentConfig {
            hub_url,
            runner_token: "runner-secret".into(),
            console_url: console,
            console_token: Some("console-secret".into()),
            runner_dir: None,
            auto_update: false,
        },
        shared.clone(),
    ));
    shared
}

fn op_get(http: &reqwest::Client, url: String) -> reqwest::RequestBuilder {
    http.get(url).header("x-blender-bench-token", "operator")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn listing_stays_fast_while_a_big_body_streams_over_a_throttled_link() {
    let (console, _) = spawn(fake_console(Arc::default())).await;
    let (hub, hub_addr) = spawn(hub_router()).await;
    // 40 MB/s shared by the agent's WebSocket and its uploads: 200 MiB takes over 5 s.
    let uplink = throttled_proxy(hub_addr, 40e6).await;
    let _agent = start_agent(uplink, console);
    let http = reqwest::Client::new();
    let runner = wait_online(&http, &hub, "box1").await;
    assert_eq!(runner["stream_upload"], true);

    let received = Arc::new(AtomicU64::new(0));
    let download = {
        let (http, hub, received) = (http.clone(), hub.clone(), received.clone());
        tokio::spawn(async move {
            let r = op_get(&http, format!("{hub}/r/box1/big")).send().await.unwrap();
            assert_eq!(r.status(), 200);
            assert_eq!(r.headers()["content-length"], BIG.to_string().as_str());
            assert_eq!(r.headers()["content-type"], "application/octet-stream");
            let mut body = r.bytes_stream();
            while let Some(chunk) = body.next().await {
                let chunk = chunk.unwrap();
                assert!(chunk.iter().all(|b| *b == b'x'));
                received.fetch_add(chunk.len() as u64, Ordering::Relaxed);
            }
            received.load(Ordering::Relaxed)
        })
    };
    let started = Instant::now();
    while received.load(Ordering::Relaxed) < 8 << 20 {
        assert!(started.elapsed() < Duration::from_secs(60), "download never got going");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let t = Instant::now();
    let r = op_get(&http, format!("{hub}/r/box1/api/runs")).send().await.unwrap();
    let elapsed = t.elapsed();
    assert_eq!(r.status(), 200);
    assert_eq!(r.json::<serde_json::Value>().await.unwrap()["runs"][0], "a__b");
    let mid = received.load(Ordering::Relaxed);
    assert!(elapsed < Duration::from_secs(2), "listing took {elapsed:?} during the transfer");
    assert!(mid < BIG, "transfer already finished; the listing proved nothing");

    assert_eq!(download.await.unwrap(), BIG);
    println!("listing {elapsed:?} at {} MiB of 200; whole transfer {:?}", mid >> 20, started.elapsed());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn client_disconnect_aborts_the_upload() {
    let dropped = Arc::new(AtomicBool::new(false));
    let (console, _) = spawn(fake_console(dropped.clone())).await;
    let (hub, _) = spawn(hub_router()).await;
    let agent = start_agent(hub.clone(), console);
    let http = reqwest::Client::new();
    wait_online(&http, &hub, "box1").await;

    let r = op_get(&http, format!("{hub}/r/box1/endless")).send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert!(r.headers().get("content-length").is_none());
    let mut body = r.bytes_stream();
    let mut got = 0;
    while got < 4 << 20 {
        got += body.next().await.unwrap().unwrap().len();
    }
    drop(body);

    let t = Instant::now();
    while !dropped.load(Ordering::SeqCst) {
        assert!(t.elapsed() < Duration::from_secs(10), "console stream still open after the client left");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let t = Instant::now();
    while !agent.log_lines().iter().any(|l| l.contains("not delivered")) {
        assert!(t.elapsed() < Duration::from_secs(10), "agent never noticed: {:?}", agent.log_lines());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // The runner is still usable afterwards, for small and streamed answers alike.
    let r = op_get(&http, format!("{hub}/r/box1/api/runs")).send().await.unwrap();
    assert_eq!(r.status(), 200);
    let r = op_get(&http, format!("{hub}/r/box1/medium")).send().await.unwrap();
    assert_eq!(r.bytes().await.unwrap().len(), MEDIUM);
}

async fn raw_agent(hub: &str, token: &str, headers: &[(&'static str, &str)]) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    let mut req = format!("{}/connect", hub.replacen("http://", "ws://", 1)).into_client_request().unwrap();
    req.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    for (k, v) in headers {
        req.headers_mut().insert(*k, v.parse().unwrap());
    }
    tokio_tungstenite::connect_async(req).await.unwrap().0
}

async fn next_text<S>(ws: &mut S) -> String
where
    S: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    loop {
        match tokio::time::timeout(Duration::from_secs(10), ws.next()).await.expect("no frame in time") {
            Some(Ok(Message::Text(t))) => return t.to_string(),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            other => panic!("unexpected {other:?}"),
        }
    }
}

#[tokio::test]
async fn old_agent_on_new_hub_stays_inline() {
    let (hub, _) = spawn(hub_router()).await;
    let http = reqwest::Client::new();
    // A 0.2.0 agent: has a version header but no caps, so it must never see the caps frame.
    let mut old = raw_agent(&hub, "old-secret", &[("x-bench-runner-version", "0.2.0")]).await;
    let runner = wait_online(&http, &hub, "old").await;
    assert_eq!(runner["stream_upload"], false);

    let client = tokio::spawn({
        let (http, hub) = (http.clone(), hub.clone());
        async move { op_get(&http, format!("{hub}/r/old/medium")).send().await.unwrap().bytes().await.unwrap() }
    });
    let req: RelayRequest = serde_json::from_str(&next_text(&mut old).await).expect("first frame is the request, not caps");
    assert_eq!(req.path, "/medium");
    let resp = serde_json::json!({ "id": req.id, "status": 200, "headers": [], "body": proto::encode(&vec![b'm'; MEDIUM]) });
    old.send(Message::Text(resp.to_string().into())).await.unwrap();
    assert_eq!(client.await.unwrap().len(), MEDIUM);
}

#[tokio::test]
async fn new_agent_on_old_hub_stays_inline() {
    let (console, _) = spawn(fake_console(Arc::default())).await;
    // An old hub: same /connect, no caps frame, and a strict v1 reader of the answer.
    let (answer_tx, answer_rx) = tokio::sync::oneshot::channel::<serde_json::Value>();
    let answer_tx = Arc::new(Mutex::new(Some(answer_tx)));
    let old_hub = Router::new().route(
        "/connect",
        get(move |ws: WebSocketUpgrade| {
            let answer_tx = answer_tx.clone();
            async move {
                ws.max_message_size(64 << 20).on_upgrade(move |mut socket| async move {
                    let req = RelayRequest { id: 7, method: "GET".into(), path: "/medium".into(), headers: vec![], body: String::new() };
                    socket.send(axum::extract::ws::Message::Text(serde_json::to_string(&req).unwrap().into())).await.unwrap();
                    while let Some(Ok(msg)) = socket.next().await {
                        if let axum::extract::ws::Message::Text(t) = msg {
                            if let Some(tx) = answer_tx.lock().unwrap().take() {
                                let _ = tx.send(serde_json::from_str(&t).unwrap());
                            }
                        }
                    }
                })
            }
        }),
    );
    let (old_hub, _) = spawn(old_hub).await;
    let _agent = start_agent(old_hub, console);

    let answer = tokio::time::timeout(Duration::from_secs(20), answer_rx).await.expect("agent never answered").unwrap();
    assert!(answer.get("stream").is_none(), "agent streamed to a hub that never offered it");
    let resp: RelayResponse = serde_json::from_value(answer).unwrap();
    assert_eq!((resp.id, resp.status), (7, 200));
    assert_eq!(proto::decode(&resp.body).len(), MEDIUM);
}

#[tokio::test]
async fn uploads_need_the_runners_token_and_a_waiting_request() {
    let (hub, _) = spawn(hub_router()).await;
    let http = reqwest::Client::new();
    // A capable agent: the caps frame is the first thing it hears.
    let mut agent =
        raw_agent(&hub, "runner-secret", &[("x-bench-runner-version", "9.9.9"), ("x-bench-runner-caps", "stream_upload")]).await;
    assert_eq!(proto::control_type(&next_text(&mut agent).await).as_deref(), Some(proto::CAPS));
    assert_eq!(wait_online(&http, &hub, "box1").await["stream_upload"], true);
    let _box2 = raw_agent(&hub, "box2-secret", &[("x-bench-runner-version", "9.9.9"), ("x-bench-runner-caps", "stream_upload")]).await;

    let client = tokio::spawn({
        let (http, hub) = (http.clone(), hub.clone());
        async move {
            let r = op_get(&http, format!("{hub}/r/box1/file")).send().await.unwrap();
            (r.status().as_u16(), r.headers().get("content-type").cloned(), r.text().await.unwrap())
        }
    });
    let req: RelayRequest = serde_json::from_str(&next_text(&mut agent).await).unwrap();
    let upload = |token: Option<&str>, id: u64| {
        let mut b = http.post(format!("{hub}/resp/{id}")).body("hello streamed");
        if let Some(t) = token {
            b = b.bearer_auth(t);
        }
        b.send()
    };
    assert_eq!(upload(None, req.id).await.unwrap().status(), 401);
    assert_eq!(upload(Some("not-a-runner"), req.id).await.unwrap().status(), 401);
    assert_eq!(upload(Some("box2-secret"), req.id).await.unwrap().status(), 404, "another runner's token");
    assert_eq!(upload(Some("runner-secret"), req.id + 1000).await.unwrap().status(), 404, "unknown id");

    // The upload may beat the stream frame: it parks until the frame arrives.
    let good = tokio::spawn(upload(Some("runner-secret"), req.id));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let head = RelayResponse {
        id: req.id,
        status: 201,
        headers: vec![("content-type".into(), "text/plain".into()), ("x-not-relayed".into(), "1".into())],
        body: String::new(),
        stream: true,
    };
    agent.send(Message::Text(serde_json::to_string(&head).unwrap().into())).await.unwrap();
    let (status, ctype, text) = client.await.unwrap();
    assert_eq!((status, text.as_str()), (201, "hello streamed"));
    assert_eq!(ctype.unwrap(), "text/plain");
    assert_eq!(good.await.unwrap().unwrap().status(), 200);
    // Used up: a second upload for the same id is rejected.
    assert_eq!(upload(Some("runner-secret"), req.id).await.unwrap().status(), 404);
}

#[tokio::test]
async fn stream_frame_from_an_agent_without_caps_is_refused() {
    let (hub, _) = spawn(hub_router()).await;
    let http = reqwest::Client::new();
    let mut old = raw_agent(&hub, "old-secret", &[("x-bench-runner-version", "0.2.0")]).await;
    wait_online(&http, &hub, "old").await;
    let client = tokio::spawn({
        let (http, hub) = (http.clone(), hub.clone());
        async move { op_get(&http, format!("{hub}/r/old/file")).send().await.unwrap().status().as_u16() }
    });
    let req: RelayRequest = serde_json::from_str(&next_text(&mut old).await).unwrap();
    let head = serde_json::json!({ "id": req.id, "status": 200, "headers": [], "stream": true });
    old.send(Message::Text(head.to_string().into())).await.unwrap();
    assert_eq!(client.await.unwrap(), 502);
}
