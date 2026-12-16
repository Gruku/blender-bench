// User intent: the station's public web port. It stays up while the Next servers behind it are rebuilt and swapped,
// so a rebuild never takes the local site (or Eval Lab on another device) down (station mode, 2026-11-29).
use axum::{
    body::Body,
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Router,
};
use futures_util::StreamExt;
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    pin::Pin,
    sync::{
        atomic::{AtomicU16, Ordering},
        Arc, Mutex,
    },
    task::{Context, Poll},
    time::Duration,
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

/// Headers that belong to one hop and are never forwarded.
const HOP_BY_HOP: [&str; 8] = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
/// Routes that are loopback-only in the web app (it checks the socket address and X-Forwarded-For); the proxy
/// refuses them for LAN clients itself too, so a proxy bug can never open them.
const LOOPBACK_ONLY: [&str; 1] = [PUBLISH_PATH];
/// The runner publish runs inside the Next server that started it (its state lives in that server's memory), so
/// while one runs on a server being retired, these calls keep going to that server.
pub const PUBLISH_PATH: &str = "/api/dev/runner-publish";
/// Open connections at once; the LAN can see this port, so a client can't hold an unbounded number.
const MAX_CONNECTIONS: usize = 256;

/// Where requests go: the live Next server's loopback port, or nothing (then a "site is starting" page).
pub struct Proxy {
    upstream: AtomicU16,
    /// Where publish calls go while a publish runs on a retiring server (0: follow `upstream`).
    publish_upstream: AtomicU16,
    /// Requests (response bodies included) still running per upstream port.
    inflight: Mutex<HashMap<u16, usize>>,
    down_reason: Mutex<String>,
    http: reqwest::Client,
}

impl Proxy {
    pub fn new() -> Arc<Self> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .pool_idle_timeout(Duration::from_secs(30))
            .build()
            .expect("http client");
        Arc::new(Self {
            upstream: AtomicU16::new(0),
            publish_upstream: AtomicU16::new(0),
            inflight: Mutex::new(HashMap::new()),
            down_reason: Mutex::new("starting".into()),
            http,
        })
    }

    /// Sends publish calls to `port` (a retiring server whose publish still runs) until `unpin_publish`.
    pub fn pin_publish(&self, port: u16) {
        self.publish_upstream.store(port, Ordering::SeqCst);
    }

    pub fn unpin_publish(&self, port: u16) {
        let _ = self.publish_upstream.compare_exchange(port, 0, Ordering::SeqCst, Ordering::SeqCst);
    }

    /// Requests to `port` that haven't finished (their response body included).
    pub fn inflight(&self, port: u16) -> usize {
        self.inflight.lock().unwrap().get(&port).copied().unwrap_or(0)
    }

    fn begin(self: &Arc<Self>, port: u16) -> InFlight {
        *self.inflight.lock().unwrap().entry(port).or_default() += 1;
        InFlight { proxy: self.clone(), port }
    }

    pub fn set_upstream(&self, port: u16) {
        self.upstream.store(port, Ordering::SeqCst);
    }

    /// No server to send to; `reason` is shown on the placeholder page ("building", "stopped", ...).
    pub fn set_down(&self, reason: impl Into<String>) {
        *self.down_reason.lock().unwrap() = reason.into();
        self.upstream.store(0, Ordering::SeqCst);
    }

    pub fn upstream(&self) -> Option<u16> {
        Some(self.upstream.load(Ordering::SeqCst)).filter(|p| *p != 0)
    }

    pub fn router(self: &Arc<Self>) -> Router {
        Router::new().fallback(forward).with_state(self.clone())
    }

    /// Serves on `listener` until the task is aborted (a rebind aborts it; open connections end with it).
    pub async fn serve(self: Arc<Self>, listener: tokio::net::TcpListener) -> std::io::Result<()> {
        let listener = CappedListener { inner: listener, slots: Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS)) };
        axum::serve(listener, self.router().into_make_service_with_connect_info::<Peer>()).await
    }
}

/// The client's address, as the proxy's handlers see it.
#[derive(Clone, Copy, Debug)]
struct Peer(SocketAddr);

impl axum::extract::connect_info::Connected<axum::serve::IncomingStream<'_, CappedListener>> for Peer {
    fn connect_info(stream: axum::serve::IncomingStream<'_, CappedListener>) -> Self {
        Peer(*stream.remote_addr())
    }
}

/// Counts one request against its upstream until dropped (with the response body that carries it).
struct InFlight {
    proxy: Arc<Proxy>,
    port: u16,
}

impl Drop for InFlight {
    fn drop(&mut self) {
        let mut map = self.proxy.inflight.lock().unwrap();
        if let Some(n) = map.get_mut(&self.port) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                map.remove(&self.port);
            }
        }
    }
}

/// A listener that stops accepting past MAX_CONNECTIONS open connections until one closes.
struct CappedListener {
    inner: tokio::net::TcpListener,
    slots: Arc<tokio::sync::Semaphore>,
}

impl axum::serve::Listener for CappedListener {
    type Io = Capped;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let permit = self.slots.clone().acquire_owned().await.expect("semaphore never closes");
        let (io, addr) = axum::serve::Listener::accept(&mut self.inner).await;
        (Capped { io, _permit: permit }, addr)
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        self.inner.local_addr()
    }
}

/// A connection holding one of the listener's slots until it closes.
struct Capped {
    io: tokio::net::TcpStream,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl AsyncRead for Capped {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl AsyncWrite for Capped {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

/// The path as a router would see it: percent-decoded, empty and "." segments dropped, ".." applied, lower case.
/// Matching loopback-only and publish routes on this means "//api/dev/%72unner-publish" can't slip past.
pub(crate) fn normalize_path(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() && path.is_char_boundary(i + 1) && path.is_char_boundary(i + 3) {
            if let Ok(b) = u8::from_str_radix(&path[i + 1..i + 3], 16) {
                decoded.push(b);
                i += 3;
                continue;
            }
        }
        decoded.push(bytes[i]);
        i += 1;
    }
    let text = String::from_utf8_lossy(&decoded).replace('\\', "/").to_ascii_lowercase();
    let mut parts: Vec<&str> = Vec::new();
    for seg in text.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    format!("/{}", parts.join("/"))
}

fn under(path: &str, route: &str) -> bool {
    path == route || path.starts_with(&format!("{route}/"))
}

/// True when `path` is loopback-only and `peer` isn't loopback.
pub(crate) fn refused(peer: IpAddr, path: &str) -> bool {
    let path = normalize_path(path);
    !peer.to_canonical().is_loopback() && LOOPBACK_ONLY.iter().any(|p| under(&path, p))
}

/// The request headers sent on: hop-by-hop ones dropped (and any named in Connection), Host kept, and the real
/// client appended to X-Forwarded-For so the app still sees who asked.
pub(crate) fn upstream_headers(incoming: &HeaderMap, peer: IpAddr) -> HeaderMap {
    let mut out = strip_hop_by_hop(incoming);
    let peer = peer.to_canonical().to_string();
    let xff = match incoming.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        Some(prev) if !prev.trim().is_empty() => format!("{prev}, {peer}"),
        _ => peer,
    };
    if let Ok(v) = HeaderValue::from_str(&xff) {
        out.insert(HeaderName::from_static("x-forwarded-for"), v);
    }
    out.insert(HeaderName::from_static("x-forwarded-proto"), HeaderValue::from_static("http"));
    out
}

pub(crate) fn strip_hop_by_hop(headers: &HeaderMap) -> HeaderMap {
    let named: Vec<String> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|s| s.trim().to_ascii_lowercase())
        .collect();
    let mut out = headers.clone();
    for name in HOP_BY_HOP.iter().copied().chain(named.iter().map(String::as_str)) {
        out.remove(name);
    }
    out
}

async fn forward(State(proxy): State<Arc<Proxy>>, ConnectInfo(Peer(peer)): ConnectInfo<Peer>, req: Request) -> Response {
    let path = req.uri().path().to_owned();
    if refused(peer.ip(), &path) {
        return (StatusCode::FORBIDDEN, axum::Json(serde_json::json!({"error": "publish is loopback-only"}))).into_response();
    }
    let pinned = proxy.publish_upstream.load(Ordering::SeqCst);
    let port = if pinned != 0 && under(&normalize_path(&path), PUBLISH_PATH) { Some(pinned) } else { proxy.upstream() };
    let Some(port) = port else {
        return unavailable(&proxy.down_reason.lock().unwrap().clone(), &path);
    };
    let guard = proxy.begin(port);
    let path_and_query = req.uri().path_and_query().map(|p| p.as_str().to_owned()).unwrap_or_else(|| "/".into());
    let headers = upstream_headers(req.headers(), peer.ip());
    let method = req.method().clone();
    let body = reqwest::Body::wrap_stream(req.into_body().into_data_stream());
    let sent = proxy.http.request(method, format!("http://127.0.0.1:{port}{path_and_query}")).headers(headers).body(body).send().await;
    match sent {
        Ok(resp) => {
            let mut out = Response::builder().status(resp.status());
            if let Some(h) = out.headers_mut() {
                *h = strip_hop_by_hop(resp.headers());
            }
            // The guard rides with the body: the request counts as running until its last byte is sent.
            let body = resp.bytes_stream().map(move |chunk| {
                let _ = &guard;
                chunk
            });
            out.body(Body::from_stream(body)).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
        }
        // The server went away between the swap check and the call (a crash, or a retired one): say so plainly.
        Err(e) => unavailable(&format!("the site server did not answer ({e})"), &path),
    }
}

fn unavailable(reason: &str, path: &str) -> Response {
    if path.starts_with("/api/") || path.starts_with("/_next/") {
        let body = axum::Json(serde_json::json!({"error": format!("site unavailable: {reason}")}));
        return (StatusCode::SERVICE_UNAVAILABLE, [(header::RETRY_AFTER, "3")], body).into_response();
    }
    let reason = reason.replace('&', "&amp;").replace('<', "&lt;");
    let html = format!(
        "<!doctype html><meta charset=utf-8><meta http-equiv=refresh content=3><title>Blender-Bench station</title>\
         <body style=\"background:#151514;color:#d2cfc8;font:16px system-ui;padding:40px\">\
         <p style=\"color:#8a9eeb;font-weight:700;letter-spacing:.08em\">BLENDER-BENCH STATION</p>\
         <p>The site is not serving right now: {reason}.</p><p>This page reloads itself.</p>"
    );
    (StatusCode::SERVICE_UNAVAILABLE, [(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::RETRY_AFTER, "3")], html).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::any;

    #[test]
    fn publish_is_refused_for_lan_clients_only() {
        let lan: IpAddr = "192.168.1.20".parse().unwrap();
        let local: IpAddr = "127.0.0.1".parse().unwrap();
        let mapped: IpAddr = "::ffff:127.0.0.1".parse().unwrap();
        assert!(refused(lan, "/api/dev/runner-publish"));
        assert!(refused(lan, "/api/dev/runner-publish/x"));
        assert!(!refused(lan, "/api/dev/runner-publishing-notes"));
        assert!(!refused(lan, "/dev/evals"));
        assert!(!refused(local, "/api/dev/runner-publish"));
        assert!(!refused(mapped, "/api/dev/runner-publish"));
    }

    #[test]
    fn paths_are_normalized_before_matching() {
        let lan: IpAddr = "192.168.1.20".parse().unwrap();
        for sneaky in ["//api/dev/runner-publish", "/api//dev/runner-publish/", "/api/dev/%72unner-publish", "/API/dev/Runner-Publish", "/x/../api/dev/./runner-publish", "/api%2Fdev%2Frunner-publish"] {
            assert!(refused(lan, sneaky), "{sneaky} slipped through");
        }
        assert_eq!(normalize_path("/dev/evals?x=1"), "/dev/evals?x=1");
        assert_eq!(normalize_path("/a/%zz/b"), "/a/%zz/b");
        assert_eq!(normalize_path("/../.."), "/");
    }

    #[test]
    fn forwarded_for_appends_the_real_client_and_hop_headers_go() {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", HeaderValue::from_static("127.0.0.1"));
        h.insert("connection", HeaderValue::from_static("keep-alive, x-secret-hop"));
        h.insert("x-secret-hop", HeaderValue::from_static("1"));
        h.insert("keep-alive", HeaderValue::from_static("timeout=5"));
        h.insert("host", HeaderValue::from_static("192.168.1.5:3001"));
        let out = upstream_headers(&h, "192.168.1.20".parse().unwrap());
        // A LAN client claiming to be loopback still shows up as itself, so the app's loopback checks refuse it.
        assert_eq!(out["x-forwarded-for"], "127.0.0.1, 192.168.1.20");
        assert_eq!(out["host"], "192.168.1.5:3001");
        assert!(out.get("connection").is_none() && out.get("keep-alive").is_none() && out.get("x-secret-hop").is_none());
        let fresh = upstream_headers(&HeaderMap::new(), "::ffff:10.0.0.7".parse().unwrap());
        assert_eq!(fresh["x-forwarded-for"], "10.0.0.7");
    }

    /// A real round trip: method, path, query, body, Host and status/headers come through; with no upstream the
    /// placeholder answers 503 (HTML for pages, JSON for API calls).
    #[tokio::test]
    async fn forwards_requests_and_answers_503_while_no_server_is_live() {
        let echo = Router::new().fallback(any(|req: Request| async move {
            let (parts, body) = req.into_parts();
            let body = axum::body::to_bytes(body, 1 << 20).await.unwrap();
            let host = parts.headers.get("host").and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
            let xff = parts.headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
            (
                StatusCode::CREATED,
                [("x-echo", "yes")],
                format!("{} {} host={host} xff={xff} body={}", parts.method, parts.uri, String::from_utf8_lossy(&body)),
            )
        }));
        let up = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = up.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(up, echo).await });

        let proxy = Proxy::new();
        let front = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let front_port = front.local_addr().unwrap().port();
        tokio::spawn(proxy.clone().serve(front));
        let http = reqwest::Client::new();
        let base = format!("http://127.0.0.1:{front_port}");

        proxy.set_down("building");
        let page = http.get(format!("{base}/dev/evals")).send().await.unwrap();
        assert_eq!(page.status(), 503);
        assert!(page.text().await.unwrap().contains("building"));
        let api = http.get(format!("{base}/api/dev/runner/api/queue")).send().await.unwrap();
        assert_eq!(api.status(), 503);
        assert!(api.json::<serde_json::Value>().await.unwrap()["error"].as_str().unwrap().contains("building"));

        proxy.set_upstream(up_port);
        let r = http.post(format!("{base}/api/x?q=1")).body("hello").send().await.unwrap();
        assert_eq!(r.status(), 201);
        assert_eq!(r.headers()["x-echo"], "yes");
        let text = r.text().await.unwrap();
        assert!(text.starts_with("POST /api/x?q=1 "), "{text}");
        assert!(text.contains(&format!("host=127.0.0.1:{front_port}")), "{text}");
        assert!(text.contains("xff=127.0.0.1") && text.ends_with("body=hello"), "{text}");
        assert_eq!(proxy.inflight(up_port), 0, "a finished request still counts");

        // A pinned publish goes to its own server; everything else follows the live one.
        let other = Router::new().fallback(any(|| async { "old server" }));
        let old = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let old_port = old.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(old, other).await });
        proxy.pin_publish(old_port);
        let publish = http.get(format!("{base}/api/dev/runner-publish")).send().await.unwrap().text().await.unwrap();
        assert_eq!(publish, "old server");
        let page = http.get(format!("{base}/dev/evals")).send().await.unwrap().text().await.unwrap();
        assert!(page.starts_with("GET /dev/evals"), "{page}");
        proxy.unpin_publish(old_port);
        let publish = http.get(format!("{base}/api/dev/runner-publish")).send().await.unwrap().text().await.unwrap();
        assert!(publish.starts_with("GET /api/dev/runner-publish"), "{publish}");
    }
}
