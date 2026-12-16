// User intent: VPS side — runners dial in here so Eval Lab can reach machines behind any NAT, and runners fetch updates here.
use crate::proto::{self, RelayRequest, RelayResponse, REQUEST_HEADERS, RESPONSE_HEADERS, TOKEN_HEADER};
use axum::{
    body::{Body, Bytes},
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, Path, Request, State,
    },
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};

const MAX_BODY: usize = 1 << 30;
/// Time to headers: request sent until the agent's answer (and, for a streamed body, its upload) is in.
const RELAY_TIMEOUT: Duration = Duration::from_secs(600);
/// How long either side of a streamed response waits for the other (the upload may beat the WS frame).
const STREAM_PARK: Duration = Duration::from_secs(30);
/// Chunks buffered between an upload and its client: hub memory per transfer stays at a few chunks.
const STREAM_CHUNKS: usize = 8;

#[derive(Debug, Clone, Deserialize)]
pub struct HubConfig {
    #[serde(default = "default_listen")]
    pub listen: String,
    /// Token Eval Lab sends as X-Blender-Bench-Token for every hub runner.
    pub operator_token: String,
    /// Folder holding latest.json and release exes.
    #[serde(default)]
    pub updates_dir: Option<PathBuf>,
    /// runner id -> runner token.
    #[serde(default)]
    pub runners: HashMap<String, String>,
}

fn default_listen() -> String {
    "127.0.0.1:8770".into()
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<RelayResponse>>>>;

struct Conn {
    tx: mpsc::UnboundedSender<String>,
    pending: Pending,
    /// What the agent sent as X-Bench-Runner-Version; None for 0.1.x agents, which don't understand control frames.
    version: Option<String>,
    /// The agent declared `stream_upload` and was sent the caps frame: its large bodies arrive via /resp/{id}.
    stream_upload: bool,
}

type Chunk = Result<Bytes, std::io::Error>;

/// What an upload hands its relay: the body channel, and a signal the relay sends once it has taken it.
struct Upload {
    body: mpsc::Receiver<Chunk>,
    taken: oneshot::Sender<()>,
}

struct Hub {
    cfg: HubConfig,
    conns: Mutex<HashMap<String, Arc<Conn>>>,
    next_id: AtomicU64,
    /// Relays to a stream-capable runner that may get a `/resp/{id}` upload, keyed (runner id, request id).
    streams: Mutex<HashMap<(String, u64), oneshot::Sender<Upload>>>,
}

pub fn router(cfg: HubConfig) -> Router {
    let hub = Arc::new(Hub { cfg, conns: Mutex::default(), next_id: AtomicU64::new(1), streams: Mutex::default() });
    Router::new()
        .route("/", get(|| async { "bench-hub ok" }))
        .route("/connect", get(connect))
        .route("/api/runners", get(list_runners))
        .route("/api/notify-update", post(notify_update))
        .route("/r/{id}/{*rest}", any(relay))
        .route("/resp/{req_id}", post(upload))
        .route("/updates/{name}", get(update_file))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .with_state(hub)
}

pub async fn serve(cfg: HubConfig) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind(&cfg.listen).await?;
    println!("bench-hub listening on {} ({} runners configured)", cfg.listen, cfg.runners.len());
    axum::serve(listener, router(cfg)).await?;
    Ok(())
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers.get("authorization")?.to_str().ok()?.strip_prefix("Bearer ")
}

fn runner_for_token<'a>(hub: &'a Hub, token: &str) -> Option<&'a str> {
    hub.cfg.runners.iter().find(|(_, t)| proto::token_eq(t, token)).map(|(id, _)| id.as_str())
}

fn operator_ok(hub: &Hub, headers: &HeaderMap) -> bool {
    headers
        .get(TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|t| proto::token_eq(t, &hub.cfg.operator_token))
}

fn error(status: StatusCode, msg: &str) -> Response {
    (status, Json(serde_json::json!({ "error": msg }))).into_response()
}

async fn connect(State(hub): State<Arc<Hub>>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    let Some(id) = bearer(&headers).and_then(|t| runner_for_token(&hub, t)).map(str::to_owned) else {
        return error(StatusCode::UNAUTHORIZED, "unknown runner token");
    };
    let version = headers.get(proto::VERSION_HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let stream_upload = headers
        .get(proto::CAPS_HEADER)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|caps| caps.split(',').any(|c| c.trim() == proto::STREAM_UPLOAD));
    ws.max_message_size(MAX_BODY * 2)
        .max_frame_size(MAX_BODY * 2)
        .on_upgrade(move |socket| runner_session(hub, id, version, stream_upload, socket))
}

async fn runner_session(hub: Arc<Hub>, id: String, version: Option<String>, stream_upload: bool, socket: WebSocket) {
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    println!(
        "runner {id} connected (agent {}{})",
        version.as_deref().unwrap_or("0.1.x"),
        if stream_upload { ", stream_upload" } else { "" }
    );
    // Queued before the conn is visible in `conns`, so it goes out before any request can.
    if stream_upload {
        let _ = tx.send(proto::caps_frame());
    }
    let conn = Arc::new(Conn { tx, pending: Pending::default(), version, stream_upload });
    hub.conns.lock().unwrap().insert(id.clone(), conn.clone());

    let (mut sink, mut stream) = socket.split();
    let mut ping = tokio::time::interval(Duration::from_secs(30));
    loop {
        tokio::select! {
            out = rx.recv() => match out {
                Some(text) => if sink.send(Message::Text(text.into())).await.is_err() { break },
                None => break,
            },
            _ = ping.tick() => if sink.send(Message::Ping(Bytes::new())).await.is_err() { break },
            msg = stream.next() => match msg {
                Some(Ok(Message::Text(text))) => match serde_json::from_str::<RelayResponse>(&text) {
                    Ok(resp) => {
                        if let Some(waiter) = conn.pending.lock().unwrap().remove(&resp.id) {
                            let _ = waiter.send(resp);
                        }
                    }
                    Err(e) => eprintln!("runner {id}: bad frame: {e}"),
                },
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(_)) => {}
            },
        }
    }

    // A reconnect may already have replaced this session; only remove our own entry.
    let mut conns = hub.conns.lock().unwrap();
    if conns.get(&id).is_some_and(|c| Arc::ptr_eq(c, &conn)) {
        conns.remove(&id);
    }
    println!("runner {id} disconnected");
}

async fn list_runners(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Response {
    if !operator_ok(&hub, &headers) {
        return error(StatusCode::UNAUTHORIZED, "operator token required");
    }
    let online = hub.conns.lock().unwrap();
    let mut ids: Vec<_> = hub.cfg.runners.keys().cloned().collect();
    ids.sort();
    let list: Vec<_> = ids
        .into_iter()
        .map(|id| {
            let conn = online.get(&id);
            serde_json::json!({
                "id": id,
                "online": conn.is_some(),
                "agent_version": conn.and_then(|c| c.version.clone()),
                // Bulk downloads through the hub are safe only when this is true (they won't block the WebSocket).
                "stream_upload": conn.is_some_and(|c| c.stream_upload),
            })
        })
        .collect();
    Json(list).into_response()
}

/// Tells every connected runner to check for an update now (after a publish). Agents that didn't advertise a
/// version (0.1.x) are skipped: they'd only log the frame as bad, and they still poll on their own timer.
async fn notify_update(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Response {
    if !operator_ok(&hub, &headers) {
        return error(StatusCode::UNAUTHORIZED, "operator token required");
    }
    let frame = proto::update_available_frame();
    let (mut notified, mut skipped) = (Vec::new(), Vec::new());
    for (id, conn) in hub.conns.lock().unwrap().iter() {
        if conn.version.is_some() && conn.tx.send(frame.clone()).is_ok() {
            notified.push(id.clone());
        } else {
            skipped.push(id.clone());
        }
    }
    notified.sort();
    skipped.sort();
    println!("update nudge: notified {notified:?}, skipped {skipped:?}");
    Json(serde_json::json!({ "notified": notified, "skipped": skipped })).into_response()
}

async fn relay(State(hub): State<Arc<Hub>>, Path((id, rest)): Path<(String, String)>, req: Request) -> Response {
    if !operator_ok(&hub, req.headers()) {
        return error(StatusCode::UNAUTHORIZED, "operator token required");
    }
    let Some(conn) = hub.conns.lock().unwrap().get(&id).cloned() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "runner offline");
    };

    let method = req.method().to_string();
    let query = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();
    let headers: Vec<(String, String)> = REQUEST_HEADERS
        .iter()
        .filter_map(|h| Some((h.to_string(), req.headers().get(*h)?.to_str().ok()?.to_owned())))
        .collect();
    let body = match axum::body::to_bytes(req.into_body(), MAX_BODY).await {
        Ok(b) => b,
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "body too large"),
    };

    let req_id = hub.next_id.fetch_add(1, Ordering::Relaxed);
    let deadline = tokio::time::Instant::now() + RELAY_TIMEOUT;
    // Opened before the request goes out: the agent's upload may arrive before its stream frame.
    let mut slot = conn.stream_upload.then(|| StreamSlot::open(&hub, &id, req_id));
    let frame = RelayRequest { id: req_id, method, path: format!("/{rest}{query}"), headers, body: proto::encode(&body) };
    let (done_tx, done_rx) = oneshot::channel();
    conn.pending.lock().unwrap().insert(req_id, done_tx);
    if conn.tx.send(serde_json::to_string(&frame).expect("frame serializes")).is_err() {
        conn.pending.lock().unwrap().remove(&req_id);
        return error(StatusCode::SERVICE_UNAVAILABLE, "runner offline");
    }

    let resp = match tokio::time::timeout_at(deadline, done_rx).await {
        Ok(Ok(resp)) => resp,
        Ok(Err(_)) => return error(StatusCode::BAD_GATEWAY, "runner disconnected mid-request"),
        Err(_) => {
            conn.pending.lock().unwrap().remove(&req_id);
            return error(StatusCode::GATEWAY_TIMEOUT, "runner did not answer in time");
        }
    };

    let mut out = if resp.stream {
        let Some(slot) = slot.as_mut() else {
            return error(StatusCode::BAD_GATEWAY, "runner streamed a response it was not offered");
        };
        // Status and headers go out only once the body is here: a missing upload is a 504, never an empty 200.
        let park = deadline.min(tokio::time::Instant::now() + STREAM_PARK);
        let Ok(Ok(upload)) = tokio::time::timeout_at(park, &mut slot.rx).await else {
            return error(StatusCode::GATEWAY_TIMEOUT, "runner's response upload never arrived");
        };
        let _ = upload.taken.send(());
        let body = futures_util::stream::unfold(upload.body, |mut rx| async move { rx.recv().await.map(|c| (c, rx)) });
        Response::new(Body::from_stream(body))
    } else {
        Response::new(Body::from(proto::decode(&resp.body)))
    };
    *out.status_mut() = StatusCode::from_u16(resp.status).unwrap_or(StatusCode::BAD_GATEWAY);
    for (name, value) in resp.headers {
        // A streamed body's length is known only from the agent; passing it on lets clients detect truncation.
        let allowed = RESPONSE_HEADERS.contains(&name.as_str()) || (resp.stream && name == "content-length");
        if allowed {
            if let (Ok(n), Ok(v)) = (name.parse::<axum::http::HeaderName>(), HeaderValue::from_str(&value)) {
                out.headers_mut().insert(n, v);
            }
        }
    }
    out
}

/// A relay's half of the stream rendezvous; dropping it (answer done, timeout, client gone) closes it, so a later
/// upload for that id is rejected and an upload already parked on it sees the relay is gone.
struct StreamSlot {
    hub: Arc<Hub>,
    key: (String, u64),
    rx: oneshot::Receiver<Upload>,
}

impl StreamSlot {
    fn open(hub: &Arc<Hub>, runner: &str, req_id: u64) -> Self {
        let (tx, rx) = oneshot::channel();
        let key = (runner.to_owned(), req_id);
        hub.streams.lock().unwrap().insert(key.clone(), tx);
        Self { hub: hub.clone(), key, rx }
    }
}

impl Drop for StreamSlot {
    fn drop(&mut self) {
        self.hub.streams.lock().unwrap().remove(&self.key);
    }
}

/// `POST /resp/{id}` from an agent: the body of its streamed answer to request `id`, piped to the waiting client
/// through a small bounded channel (never buffered whole). Only the runner the request went to may upload it.
async fn upload(State(hub): State<Arc<Hub>>, Path(req_id): Path<u64>, req: Request) -> Response {
    let Some(runner) = bearer(req.headers()).and_then(|t| runner_for_token(&hub, t)).map(str::to_owned) else {
        return error(StatusCode::UNAUTHORIZED, "runner token required");
    };
    let Some(slot) = hub.streams.lock().unwrap().remove(&(runner, req_id)) else {
        return error(StatusCode::NOT_FOUND, "no request waiting for this upload");
    };
    let (tx, rx) = mpsc::channel::<Chunk>(STREAM_CHUNKS);
    let (taken_tx, taken_rx) = oneshot::channel();
    if slot.send(Upload { body: rx, taken: taken_tx }).is_err() {
        return error(StatusCode::GONE, "request is no longer waiting");
    }
    // Parks until the relay has the agent's stream frame; gives up if that doesn't happen in time.
    if !matches!(tokio::time::timeout(STREAM_PARK, taken_rx).await, Ok(Ok(()))) {
        return error(StatusCode::GONE, "relay did not take the upload");
    }
    let mut body = req.into_body().into_data_stream();
    while let Some(chunk) = body.next().await {
        match chunk {
            Ok(bytes) => {
                if tx.send(Ok(bytes)).await.is_err() {
                    // The client went away; returning drops the rest of the upload, which stops the agent.
                    return error(StatusCode::GONE, "client disconnected");
                }
            }
            Err(e) => {
                // Make the client see a broken body rather than a clean, short one.
                let _ = tx.send(Err(std::io::Error::other(e.to_string()))).await;
                return error(StatusCode::BAD_REQUEST, "upload interrupted");
            }
        }
    }
    Json(serde_json::json!({ "ok": true })).into_response()
}

async fn update_file(State(hub): State<Arc<Hub>>, Path(name): Path<String>, headers: HeaderMap) -> Response {
    let authed = bearer(&headers).is_some_and(|t| runner_for_token(&hub, t).is_some()) || operator_ok(&hub, &headers);
    if !authed {
        return error(StatusCode::UNAUTHORIZED, "runner token required");
    }
    let Some(dir) = &hub.cfg.updates_dir else {
        return error(StatusCode::NOT_FOUND, "updates not configured");
    };
    let safe = !name.is_empty()
        && !name.starts_with('.')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    if !safe {
        return error(StatusCode::BAD_REQUEST, "bad file name");
    }
    match tokio::fs::read(dir.join(&name)).await {
        Ok(bytes) => {
            let ctype = if name.ends_with(".json") { "application/json" } else { "application/octet-stream" };
            ([("content-type", ctype), ("cache-control", "no-store")], bytes).into_response()
        }
        Err(_) => error(StatusCode::NOT_FOUND, "no such file"),
    }
}
