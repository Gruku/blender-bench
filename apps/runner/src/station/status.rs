// User intent: the station window shows at a glance what every runner is doing and whether the hub is up -- online or
// why not, agent and console code versions, what runs and queues, the last finished job -- without opening Eval Lab.
// Tokens from the registry are used for requests and never kept in anything the window can show or log.
use crate::progress::{self, JobRow};
use crate::proto::TOKEN_HEADER;
use crate::station::backfill::{self, Backfill};
use crate::station::console_code::{self, ConsoleCode};
use crate::update::Manifest;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// What is read about a console once a minute: its code verdict and its passive splatting.
type Read = (Option<ConsoleCode>, Option<Backfill>);

/// How often the board looks at everything.
pub const CHECK_EVERY: Duration = Duration::from_secs(10);
/// A runner console's code verdict is read this often.
const CODE_EVERY: Duration = Duration::from_secs(60);
/// The hub's published versions are read this often.
const PUBLISHED_EVERY: Duration = Duration::from_secs(300);
/// A last good answer older than this many checks is shown as old data.
pub const STALE_AFTER_CHECKS: u32 = 3;
const TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Clone, Deserialize)]
struct Registry {
    #[serde(default)]
    runners: Vec<Entry>,
    #[serde(default)]
    active_id: Option<String>,
}

#[derive(Clone, Deserialize)]
struct Entry {
    id: String,
    #[serde(default)]
    name: String,
    url: String,
    #[serde(default)]
    token: Option<String>,
}

impl std::fmt::Debug for Entry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Entry").field("id", &self.id).field("name", &self.name).field("url", &self.url).field("token", &self.token.as_ref().map(|_| "<hidden>")).finish()
    }
}

/// How the station reaches a runner.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Hub,
    Lan,
    Local,
}

impl Route {
    pub fn word(self) -> &'static str {
        match self {
            Route::Hub => "hub",
            Route::Lan => "LAN",
            Route::Local => "local",
        }
    }
}

/// Where a runner stands, in the states the window words differently (see health_words).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Health {
    /// The first check has not finished.
    Checking,
    Online,
    /// The hub lists the runner as offline.
    HubOffline,
    /// The hub answers for the runner but its console does not (502/504).
    RelayDown,
    /// 401 or 403.
    TokenRejected,
    NoAnswer,
    Refused,
    /// The hub itself does not answer, so nothing routed through it can be known.
    HubDown,
    Other(String),
}

/// The last finished job a runner reports.
#[derive(Debug, Clone, PartialEq)]
pub struct DoneJob {
    /// "eval", "splat"...
    pub kind: String,
    pub title: String,
    /// "ok", "error", "cancelled"...
    pub status: String,
    pub finished_unix: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct RunnerStatus {
    pub id: String,
    pub name: String,
    pub url: String,
    pub active: bool,
    /// False for a hub runner that Eval Lab's registry does not list.
    pub registered: bool,
    pub route: Route,
    pub health: Health,
    /// None until the first check finishes; Some(true) only for Online.
    pub reachable: Option<bool>,
    pub running: u64,
    pub pending: u64,
    pub ms: u64,
    /// Why it is not Online, in words (also the old one-line error).
    pub error: Option<String>,
    /// Running jobs, then queued ones.
    pub jobs: Vec<JobRow>,
    pub last_done: Option<DoneJob>,
    /// The runner console's own code verdict (None until read, or for a console older than the check).
    pub code: Option<ConsoleCode>,
    /// Passive splatting on that console (None until read, or for a console without it).
    pub backfill: Option<Backfill>,
    pub agent_version: Option<String>,
    /// How long ago the last good answer came (None: never).
    pub last_ok_ago: Option<Duration>,
    /// How long the runner has been unreachable, as far as this station has watched.
    pub offline_for: Option<Duration>,
}

impl RunnerStatus {
    pub fn blank(id: &str, name: &str, url: &str, active: bool, registered: bool, route: Route) -> Self {
        Self {
            id: id.to_owned(),
            name: name.to_owned(),
            url: url.to_owned(),
            active,
            registered,
            route,
            health: Health::Checking,
            reachable: None,
            running: 0,
            pending: 0,
            ms: 0,
            error: None,
            jobs: Vec::new(),
            last_done: None,
            code: None,
            backfill: None,
            agent_version: None,
            last_ok_ago: None,
            offline_for: None,
        }
    }

    /// True when the answer on screen is older than STALE_AFTER_CHECKS checks.
    pub fn data_is_old(&self) -> bool {
        self.health == Health::Online && self.last_ok_ago.is_some_and(|a| a > CHECK_EVERY * STALE_AFTER_CHECKS)
    }
}

#[derive(Debug, Clone)]
pub struct HubRunner {
    pub id: String,
    pub online: bool,
    pub version: Option<String>,
}

/// What the hub offers runners to update to.
#[derive(Debug, Clone, PartialEq)]
pub struct Published {
    pub version: String,
    pub package_revision: Option<String>,
}

#[derive(Debug, Clone)]
pub struct HubStatus {
    pub base: String,
    pub ok: Option<bool>,
    pub runners: Vec<HubRunner>,
    pub error: Option<String>,
    pub ms: u64,
    pub published: Option<Published>,
}

/// What survives from one check to the next (never a token).
#[derive(Default)]
struct Memory {
    last_ok: Option<Instant>,
    offline_since: Option<Instant>,
    code: Option<(Instant, Option<ConsoleCode>, Option<Backfill>)>,
}

#[derive(Default)]
pub struct Board {
    runners: Mutex<Vec<RunnerStatus>>,
    hub: Mutex<Option<HubStatus>>,
    registry_error: Mutex<Option<String>>,
    checked: Mutex<Option<Instant>>,
    memory: Mutex<HashMap<String, Memory>>,
    published: Mutex<Option<(Instant, Option<Published>)>>,
}

impl Board {
    /// The last check's answers, with the ages measured now (a board that stops checking shows its data growing old).
    pub fn runners(&self) -> Vec<RunnerStatus> {
        let mut out = self.runners.lock().unwrap().clone();
        let mem = self.memory.lock().unwrap();
        for s in &mut out {
            if let Some(m) = mem.get(&s.id) {
                s.last_ok_ago = m.last_ok.map(|t| t.elapsed());
                s.offline_for = m.offline_since.map(|t| t.elapsed());
            }
        }
        out
    }
    pub fn hub(&self) -> Option<HubStatus> {
        self.hub.lock().unwrap().clone()
    }
    pub fn registry_error(&self) -> Option<String> {
        self.registry_error.lock().unwrap().clone()
    }
    pub fn checked(&self) -> Option<Instant> {
        *self.checked.lock().unwrap()
    }

    /// Re-reads the registry and checks every runner and the hub, once per "every". The registry entry that is this
    /// station's own console (console_url) is the Console row, not a runner.
    pub async fn run(self: Arc<Self>, registry: PathBuf, console_url: String, every: Duration, on_change: impl Fn() + Send + Sync + 'static) {
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().expect("http client");
        loop {
            self.check(&http, &registry, &console_url).await;
            on_change();
            tokio::time::sleep(every).await;
        }
    }

    async fn check(&self, http: &reqwest::Client, registry: &PathBuf, console_url: &str) {
        let reg = match std::fs::read(registry) {
            Ok(bytes) => match serde_json::from_slice::<Registry>(&bytes) {
                Ok(r) => r,
                Err(e) => return self.registry_failed(format!("{} is not a runner registry: {e}", registry.display())),
            },
            Err(e) => return self.registry_failed(format!("cannot read {}: {e}", registry.display())),
        };
        *self.registry_error.lock().unwrap() = None;
        let own = normalize(console_url);
        let entries: Vec<&Entry> = reg.runners.iter().filter(|e| normalize(&e.url) != own).collect();

        let mut hub = match hub_of(&reg) {
            Some((base, token)) => Some((check_hub(http, base.clone(), &token).await, token)),
            None => None,
        };
        if let Some((status, token)) = hub.as_mut() {
            status.published = self.published_for(http, &status.base, token, status.ok == Some(true)).await;
        }
        let hub_status = hub.as_ref().map(|(s, _)| s.clone());
        let hub_up = hub_status.as_ref().map(|h| h.ok == Some(true));

        let due: Vec<bool> = {
            let mem = self.memory.lock().unwrap();
            entries.iter().map(|e| mem.get(&e.id).and_then(|m| m.code.as_ref()).is_none_or(|(at, ..)| at.elapsed() >= CODE_EVERY)).collect()
        };
        let checks = entries.iter().zip(due).map(|(e, code_due)| check_runner(http, e, reg.active_id.as_deref() == Some(e.id.as_str()), hub_status.as_ref(), hub_up, code_due));
        let mut checked: Vec<(RunnerStatus, Option<Read>)> = futures_util::future::join_all(checks).await;

        // Hub runners the registry does not list still get a block.
        let mut extra = Vec::new();
        if let Some(h) = &hub_status {
            for r in &h.runners {
                if !checked.iter().any(|(s, _)| hub_id(&s.url).as_deref() == Some(r.id.as_str())) {
                    let mut s = RunnerStatus::blank(&r.id, &r.id, "", false, false, Route::Hub);
                    s.agent_version = r.version.clone();
                    if r.online {
                        s.health = Health::Online;
                        s.reachable = Some(true);
                    } else {
                        s.health = Health::HubOffline;
                        s.reachable = Some(false);
                        s.error = Some("the hub lists it as offline".into());
                    }
                    extra.push((s, None));
                }
            }
        }
        checked.extend(extra);

        let now = Instant::now();
        {
            let mut mem = self.memory.lock().unwrap();
            for (s, code) in checked.iter_mut() {
                let m = mem.entry(s.id.clone()).or_default();
                match &s.health {
                    Health::Online => {
                        m.last_ok = Some(now);
                        m.offline_since = None;
                    }
                    Health::Checking => {}
                    _ => {
                        m.offline_since.get_or_insert(now);
                    }
                }
                if let Some((c, b)) = code.take() {
                    m.code = Some((now, c, b));
                }
                s.code = m.code.as_ref().and_then(|(_, c, _)| c.clone());
                s.backfill = m.code.as_ref().and_then(|(_, _, b)| b.clone());
                s.last_ok_ago = m.last_ok.map(|t| t.elapsed());
                s.offline_for = m.offline_since.map(|t| t.elapsed());
            }
            let ids: Vec<&str> = checked.iter().map(|(s, _)| s.id.as_str()).collect();
            mem.retain(|id, _| ids.contains(&id.as_str()));
        }
        *self.runners.lock().unwrap() = checked.into_iter().map(|(s, _)| s).collect();
        *self.hub.lock().unwrap() = hub_status;
        *self.checked.lock().unwrap() = Some(now);
    }

    /// The hub's published exe and package versions, re-read every few minutes while the hub answers.
    async fn published_for(&self, http: &reqwest::Client, base: &str, token: &str, hub_ok: bool) -> Option<Published> {
        let cached = self.published.lock().unwrap().clone();
        if let Some((at, p)) = &cached {
            if at.elapsed() < PUBLISHED_EVERY || !hub_ok {
                return p.clone();
            }
        }
        if !hub_ok {
            return None;
        }
        let fresh = fetch_published(http, base, token).await;
        let keep = fresh.or_else(|| cached.and_then(|(_, p)| p));
        *self.published.lock().unwrap() = Some((Instant::now(), keep.clone()));
        keep
    }

    fn registry_failed(&self, why: String) {
        *self.registry_error.lock().unwrap() = Some(why);
        self.runners.lock().unwrap().clear();
        *self.checked.lock().unwrap() = Some(Instant::now());
    }
}

/// The hub base (".../hub") and operator token, from the first registry entry that goes through a hub.
fn hub_of(reg: &Registry) -> Option<(String, String)> {
    reg.runners.iter().find_map(|e| {
        let i = e.url.find("/hub/r/")?;
        Some((e.url[..i + 4].to_owned(), e.token.clone().unwrap_or_default()))
    })
}

/// "renderbox" from ".../hub/r/renderbox[/...]".
fn hub_id(url: &str) -> Option<String> {
    let rest = &url[url.find("/hub/r/")? + 7..];
    Some(rest.split('/').next()?.to_owned()).filter(|s| !s.is_empty())
}

fn normalize(url: &str) -> String {
    url.trim().trim_end_matches('/').to_ascii_lowercase().replace("localhost", "127.0.0.1")
}

fn route_of(url: &str) -> Route {
    let u = normalize(url);
    if u.contains("/hub/r/") {
        Route::Hub
    } else if u.contains("://127.") || u.contains("://[::1]") {
        Route::Local
    } else {
        Route::Lan
    }
}

/// Reads one runner. The second value is the console code verdict when it was read this time.
async fn check_runner(
    http: &reqwest::Client,
    e: &Entry,
    active: bool,
    hub: Option<&HubStatus>,
    hub_up: Option<bool>,
    code_due: bool,
) -> (RunnerStatus, Option<Read>) {
    let route = route_of(&e.url);
    let name = if e.name.is_empty() { e.url.clone() } else { e.name.clone() };
    let mut status = RunnerStatus::blank(&e.id, &name, &e.url, active, true, route);
    status.reachable = Some(false);
    let hub_runner = (route == Route::Hub).then(|| hub.zip(hub_id(&e.url)).and_then(|(h, id)| h.runners.iter().find(|r| r.id == id))).flatten();
    status.agent_version = hub_runner.and_then(|r| r.version.clone());
    if route == Route::Hub {
        if hub_up == Some(false) {
            status.health = Health::HubDown;
            status.error = Some("hub not answering".into());
            return (status, None);
        }
        if let Some(r) = hub_runner {
            if !r.online {
                status.health = Health::HubOffline;
                status.error = Some("the hub lists it as offline".into());
                return (status, None);
            }
        }
    }
    let base = e.url.trim_end_matches('/');
    let token = e.token.as_deref().filter(|t| !t.is_empty());
    let started = Instant::now();
    match get_json(http, &format!("{base}/api/queue?done=1"), token).await {
        Ok(q) => {
            status.health = Health::Online;
            status.reachable = Some(true);
            status.running = q["counts"]["running"].as_u64().unwrap_or(0);
            status.pending = q["counts"]["pending"].as_u64().unwrap_or(0);
            status.jobs = progress::parse_jobs(&q);
            status.last_done = q["done"].as_array().and_then(|d| d.last()).map(done_job);
        }
        Err(h) => {
            status.error = Some(health_words(&h));
            status.health = h;
        }
    }
    status.ms = started.elapsed().as_millis() as u64;
    let mut code = None;
    if status.health == Health::Online && code_due {
        let verdict = match get_json(http, &format!("{base}/api/health"), token).await {
            Ok(body) => console_code::parse_health(&body),
            Err(_) => None,
        };
        let splatting = get_json(http, &format!("{base}/api/splat-backfill?refresh=false"), token).await.ok().and_then(|b| backfill::parse(&b));
        code = Some((verdict, splatting));
    }
    (status, code)
}

fn done_job(j: &Value) -> DoneJob {
    let (kind, _, title) = progress::job_identity(j);
    DoneJob {
        kind: if kind.is_empty() { "job".into() } else { kind },
        title,
        status: j["status"].as_str().unwrap_or("").to_owned(),
        finished_unix: j["finished_iso"].as_str().and_then(iso_to_unix),
    }
}

/// GET with the runner's token; HTTP and transport failures become the Health they mean.
async fn get_json(http: &reqwest::Client, url: &str, token: Option<&str>) -> Result<Value, Health> {
    let mut req = http.get(url).timeout(TIMEOUT);
    if let Some(t) = token {
        req = req.header(TOKEN_HEADER, t);
    }
    match req.send().await {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.map_err(|e| Health::Other(format!("bad answer: {e}"))),
        Ok(r) => Err(match r.status().as_u16() {
            401 | 403 => Health::TokenRejected,
            502..=504 => Health::RelayDown,
            n => Health::Other(format!("HTTP {n}")),
        }),
        Err(e) if e.is_timeout() => Err(Health::NoAnswer),
        Err(e) if e.is_connect() => Err(Health::Refused),
        Err(e) => Err(Health::Other(e.without_url().to_string())),
    }
}

/// The failure as one sentence.
pub fn health_words(h: &Health) -> String {
    match h {
        Health::Checking => "checking".into(),
        Health::Online => "online".into(),
        Health::HubOffline => "the hub lists it as offline".into(),
        Health::RelayDown => "agent connected, console not answering".into(),
        Health::TokenRejected => "token rejected: fix it in Eval Lab, RUNNER CONNECTION".into(),
        Health::NoAnswer => "no answer in 8 s".into(),
        Health::Refused => "connection refused".into(),
        Health::HubDown => "hub not answering".into(),
        Health::Other(s) => s.clone(),
    }
}

async fn check_hub(http: &reqwest::Client, base: String, token: &str) -> HubStatus {
    let mut out = HubStatus { base: base.clone(), ok: Some(false), runners: Vec::new(), error: None, ms: 0, published: None };
    let started = Instant::now();
    match get_json(http, &format!("{base}/api/runners"), Some(token)).await {
        Ok(Value::Array(list)) => {
            out.ok = Some(true);
            out.runners = list
                .iter()
                .map(|v| HubRunner {
                    id: v["id"].as_str().unwrap_or("?").to_owned(),
                    online: v["online"].as_bool().unwrap_or(false),
                    version: v["agent_version"].as_str().map(str::to_owned),
                })
                .collect();
        }
        Ok(_) => out.error = Some("bad answer: not a list".into()),
        Err(h) => out.error = Some(match h {
            Health::TokenRejected => "operator token rejected".into(),
            other => health_words(&other),
        }),
    }
    out.ms = started.elapsed().as_millis() as u64;
    out
}

async fn fetch_published(http: &reqwest::Client, base: &str, token: &str) -> Option<Published> {
    let body = get_json(http, &format!("{base}/updates/latest.json"), Some(token)).await.ok()?;
    let m: Manifest = serde_json::from_value(body).ok()?;
    Some(Published { version: m.version, package_revision: m.package_revision })
}

/// "2026-11-30T21:04:11.123456+00:00" (or "Z", or no zone, taken as UTC) as Unix seconds. None for anything that is not
/// a real time between 1970 and the year 9999.
pub fn iso_to_unix(s: &str) -> Option<u64> {
    let (date, rest) = s.split_once(['T', ' '])?;
    let mut d = date.split('-').map(|p| p.parse::<i64>().ok());
    let (y, m, day) = (d.next()??, d.next()??, d.next()??);
    if d.next().is_some() || !(1970..=9999).contains(&y) || !(1..=12).contains(&m) || !(1..=31).contains(&day) {
        return None;
    }
    let time_end = rest.find(['Z', '+', '-']).unwrap_or(rest.len());
    let (clock, zone) = rest.split_at(time_end);
    let mut t = clock.split(':');
    let h: i64 = t.next()?.parse().ok()?;
    let mi: i64 = t.next()?.parse().ok()?;
    let sec: f64 = t.next().unwrap_or("0").parse().ok()?;
    if !(0..24).contains(&h) || !(0..60).contains(&mi) || !(0.0..61.0).contains(&sec) {
        return None;
    }
    // Days since 1970-01-01 for a proleptic Gregorian date.
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era.checked_mul(146_097)?.checked_add(doe)?.checked_sub(719_468)?;
    let mut unix = days.checked_mul(86_400)?.checked_add(h * 3600 + mi * 60 + sec as i64)?;
    if let Some(sign) = zone.chars().next().filter(|c| *c == '+' || *c == '-') {
        let mut z = zone[1..].split(':');
        let zh: i64 = z.next()?.parse().ok()?;
        let zm: i64 = z.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        if !(0..=14).contains(&zh) || !(0..60).contains(&zm) {
            return None;
        }
        let off = zh * 3600 + zm * 60;
        unix = if sign == '+' { unix.checked_sub(off)? } else { unix.checked_add(off)? };
    }
    u64::try_from(unix).ok()
}

pub fn now_unix() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::StatusCode, routing::get, Json, Router};
    use serde_json::json;

    #[test]
    fn the_hub_comes_from_the_first_hub_routed_runner() {
        let reg: Registry = serde_json::from_str(
            r#"{"runners":[{"id":"l","name":"local","url":"http://127.0.0.1:8766","token":"x"},
                {"id":"a","url":"https://example.test/hub/r/renderbox","token":"op"}],"active_id":"a"}"#,
        )
        .unwrap();
        assert_eq!(hub_of(&reg), Some(("https://example.test/hub".into(), "op".into())));
        assert_eq!(hub_id("https://example.test/hub/r/renderbox"), Some("renderbox".into()));
        assert_eq!(hub_id("http://127.0.0.1:8766"), None);
        let none: Registry = serde_json::from_str(r#"{"runners":[{"id":"l","url":"http://127.0.0.1:8766"}]}"#).unwrap();
        assert_eq!(hub_of(&none), None);
    }

    #[test]
    fn routes_and_urls_are_told_apart() {
        assert_eq!(route_of("https://x.test/hub/r/a"), Route::Hub);
        assert_eq!(route_of("http://localhost:8766/"), Route::Local);
        assert_eq!(route_of("http://192.168.50.20:8765"), Route::Lan);
        assert_eq!(normalize("http://LOCALHOST:8766/"), normalize("http://127.0.0.1:8766"));
    }

    #[test]
    fn iso_times_become_unix_seconds() {
        assert_eq!(iso_to_unix("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(iso_to_unix("2026-11-30T21:04:11+00:00"), Some(1_796_072_651));
        assert_eq!(iso_to_unix("2026-11-30T23:04:11.250000+02:00"), Some(1_796_072_651));
        assert_eq!(iso_to_unix("2026-11-30T21:04:11"), Some(1_796_072_651));
        assert_eq!(iso_to_unix("not a time"), None);
        for bad in ["1969-12-31T23:59:59Z", "10000-01-01T00:00:00Z", "2026-13-01T00:00:00Z", "2026-00-10T00:00:00Z", "2026-11-31T25:00:00Z", "2026-11-30T21:61:00Z", "2026-11-30T21:04:11+99:00", "2026-11-30-01T00:00:00Z", "99999999999-01-01T00:00:00Z"] {
            assert_eq!(iso_to_unix(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_registry_entry_never_prints_its_token() {
        let e = Entry { id: "a".into(), name: "A".into(), url: "http://x".into(), token: Some("super-secret".into()) };
        assert!(!format!("{e:?}").contains("super-secret"));
    }

    struct Fixture {
        registry: PathBuf,
        dir: PathBuf,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    // Reserve a loopback port without listening. Dropping a temporary listener
    // would let another parallel test bind that port before the request.
    fn refused_socket() -> tokio::net::TcpSocket {
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        socket
    }

    async fn serve(app: Router) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await });
        port
    }

    fn write_registry(name: &str, body: Value) -> Fixture {
        let dir = std::env::temp_dir().join(format!("bench-station-registry-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let registry = dir.join("runner-connection.json");
        std::fs::write(&registry, body.to_string()).unwrap();
        Fixture { registry, dir }
    }

    fn queue(running: u64, pending: u64) -> Value {
        json!({
            "counts": {"running": running, "pending": pending},
            "running_jobs": [{"id": "j1", "type": "eval", "task": "goldfish", "contestant": "sonnet-5", "status": "running", "progress": {}}],
            "pending": [{"id": "j2", "type": "splat", "run_id": "brig-at-sunrise", "status": "pending"}],
            "done": [{"id": "j0", "type": "eval", "task": "brig", "contestant": "fable", "status": "ok", "finished_iso": "2026-11-30T21:04:11+00:00"}]
        })
    }

    /// One reachable runner with its queue, jobs and last finished job, one with a wrong token, one that refuses,
    /// and a registry that can't be read.
    #[tokio::test]
    async fn checks_each_runner_queue_with_its_token() {
        let app = Router::new()
            .route(
                "/api/queue",
                get(|h: axum::http::HeaderMap| async move {
                    if h.get(TOKEN_HEADER).and_then(|v| v.to_str().ok()) != Some("secret") {
                        return Err(StatusCode::UNAUTHORIZED);
                    }
                    Ok(Json(queue(1, 4)))
                }),
            )
            .route("/api/health", get(|| async { Json(json!({"service": "blender-bench-runner", "code": {"state": "stale", "reason": "started on a, checkout has b"}})) }));
        let port = serve(app).await;
        let reserved = refused_socket();
        let dead = reserved.local_addr().unwrap().port();
        let fx = write_registry(
            "basic",
            json!({"version": 2, "active_id": "up", "runners": [
                {"id": "up", "name": "Up", "url": format!("http://127.0.0.1:{port}"), "token": "secret"},
                {"id": "wrong", "name": "Wrong token", "url": format!("http://127.0.0.1:{port}"), "token": "nope"},
                {"id": "down", "name": "Down", "url": format!("http://127.0.0.1:{dead}")}
            ]}),
        );
        let board = Board::default();
        board.check(&reqwest::Client::new(), &fx.registry, "http://127.0.0.1:1").await;
        let r = board.runners();
        assert_eq!((r[0].reachable, r[0].running, r[0].pending, r[0].active, r[0].route), (Some(true), 1, 4, true, Route::Local));
        assert_eq!(r[0].jobs.len(), 2);
        assert!(!r[0].jobs[0].queued && r[0].jobs[1].queued);
        let done = r[0].last_done.clone().unwrap();
        assert_eq!((done.kind.as_str(), done.title.as_str(), done.status.as_str(), done.finished_unix), ("eval", "brig · fable", "ok", Some(1_796_072_651)));
        assert_eq!(r[0].code.as_ref().map(|c| c.state.as_str()), Some("stale"));
        assert_eq!((r[1].health.clone(), r[1].error.as_deref()), (Health::TokenRejected, Some("token rejected: fix it in Eval Lab, RUNNER CONNECTION")));
        assert_eq!(r[2].health, Health::Refused);
        assert!(r[2].offline_for.is_some() && r[0].offline_for.is_none() && r[0].last_ok_ago.is_some());
        assert!(board.hub().is_none());
        std::fs::write(&fx.registry, "not json").unwrap();
        board.check(&reqwest::Client::new(), &fx.registry, "http://127.0.0.1:1").await;
        assert!(board.registry_error().unwrap().contains("not a runner registry"));
        assert!(board.runners().is_empty());
    }

    /// The registry entry that is this station's own console is the Console row, not a runner block.
    #[tokio::test]
    async fn the_stations_own_console_is_not_a_runner() {
        let port = serve(Router::new().route("/api/queue", get(|| async { Json(queue(0, 0)) }))).await;
        let fx = write_registry(
            "own",
            json!({"runners": [
                {"id": "local", "name": "This PC", "url": format!("http://localhost:{port}/")},
                {"id": "lan", "name": "Other", "url": format!("http://127.0.0.1:{port}")}
            ]}),
        );
        let board = Board::default();
        board.check(&reqwest::Client::new(), &fx.registry, &format!("http://127.0.0.1:{port}")).await;
        // Both entries point at the same address as the console here, so both are excluded.
        assert!(board.runners().is_empty());
        board.check(&reqwest::Client::new(), &fx.registry, "http://127.0.0.1:1").await;
        assert_eq!(board.runners().len(), 2);
    }

    fn hub_app(online: bool, published: bool) -> Router {
        hub_app_with(online, published, true)
    }

    fn hub_app_with(online: bool, published: bool, console_up: bool) -> Router {
        Router::new()
            .route("/hub/api/runners", get(move || async move { Json(json!([{"id": "renderbox", "online": online, "agent_version": "0.5.2"}, {"id": "ghost", "online": true, "agent_version": "0.5.0"}])) }))
            .route(
                "/hub/updates/latest.json",
                get(move || async move {
                    if published {
                        Ok(Json(json!({"version": "0.5.3", "file": "a.exe", "sha256": "00", "package_revision": "abc1234def"})))
                    } else {
                        Err(StatusCode::NOT_FOUND)
                    }
                }),
            )
            .route(
                "/hub/r/renderbox/api/queue",
                get(move || async move { if console_up { Ok(Json(queue(0, 1))) } else { Err(StatusCode::BAD_GATEWAY) } }),
            )
            .route("/hub/r/renderbox/api/health", get(|| async { Json(json!({"code": {"state": "fresh"}})) }))
    }

    /// A hub runner joins the hub's list by id (agent version, online); a hub runner the registry does not list still
    /// gets a block; the hub's published versions are read.
    #[tokio::test]
    async fn hub_runners_join_by_id_and_unlisted_ones_get_a_block() {
        let port = serve(hub_app(true, true)).await;
        let fx = write_registry("hub", json!({"active_id": "a", "runners": [{"id": "a", "name": "Renderbox", "url": format!("http://127.0.0.1:{port}/hub/r/renderbox"), "token": "op"}]}));
        let board = Board::default();
        board.check(&reqwest::Client::new(), &fx.registry, "http://127.0.0.1:1").await;
        let r = board.runners();
        assert_eq!(r.len(), 2);
        assert_eq!((r[0].route, r[0].health.clone(), r[0].agent_version.as_deref(), r[0].pending), (Route::Hub, Health::Online, Some("0.5.2"), 1));
        assert_eq!(r[0].code.as_ref().map(|c| c.state.as_str()), Some("fresh"));
        assert!(!r[1].registered && r[1].id == "ghost" && r[1].health == Health::Online);
        let hub = board.hub().unwrap();
        assert_eq!(hub.ok, Some(true));
        assert_eq!(hub.published, Some(Published { version: "0.5.3".into(), package_revision: Some("abc1234def".into()) }));
    }

    /// A hub that lists the runner offline is not asked for its queue; the runner is offline and says since when.
    #[tokio::test]
    async fn a_runner_the_hub_lists_offline_is_offline() {
        let port = serve(hub_app(false, false)).await;
        let fx = write_registry("hub-offline", json!({"runners": [{"id": "a", "name": "Renderbox", "url": format!("http://127.0.0.1:{port}/hub/r/renderbox"), "token": "op"}]}));
        let board = Board::default();
        board.check(&reqwest::Client::new(), &fx.registry, "http://127.0.0.1:1").await;
        let r = board.runners();
        assert_eq!((r[0].health.clone(), r[0].reachable), (Health::HubOffline, Some(false)));
        assert!(r[0].offline_for.is_some());
        assert!(board.hub().unwrap().published.is_none());
    }

    /// With the hub itself down, every hub runner says so in one state instead of repeating a transport error.
    #[tokio::test]
    async fn a_dead_hub_collapses_into_one_state() {
        let reserved = refused_socket();
        let dead = reserved.local_addr().unwrap().port();
        let fx = write_registry(
            "hub-down",
            json!({"runners": [
                {"id": "a", "name": "A", "url": format!("http://127.0.0.1:{dead}/hub/r/a"), "token": "op"},
                {"id": "b", "name": "B", "url": format!("http://127.0.0.1:{dead}/hub/r/b"), "token": "op"}
            ]}),
        );
        let board = Board::default();
        board.check(&reqwest::Client::new(), &fx.registry, "http://127.0.0.1:1").await;
        assert!(board.runners().iter().all(|r| r.health == Health::HubDown));
        let hub = board.hub().unwrap();
        assert_eq!(hub.ok, Some(false));
        assert_eq!(hub.error.as_deref(), Some("connection refused"));
    }

    /// 502 or 504 from the relay means the agent is connected but its console is not answering.
    #[tokio::test]
    async fn a_relay_that_cannot_reach_the_console_is_its_own_state() {
        let port = serve(hub_app_with(true, true, false)).await;
        let fx = write_registry("relay", json!({"runners": [{"id": "a", "name": "A", "url": format!("http://127.0.0.1:{port}/hub/r/renderbox"), "token": "op"}]}));
        let board = Board::default();
        board.check(&reqwest::Client::new(), &fx.registry, "http://127.0.0.1:1").await;
        assert_eq!(board.runners()[0].health, Health::RelayDown);
    }

    /// A rejected token is its own state, and no token appears in any error or Debug text the board holds.
    #[tokio::test]
    async fn tokens_never_reach_the_status_the_window_shows() {
        let app = Router::new().route("/api/queue", get(|| async { StatusCode::FORBIDDEN }));
        let port = serve(app).await;
        let reserved = refused_socket();
        let dead = reserved.local_addr().unwrap().port();
        let fx = write_registry(
            "tokens",
            json!({"runners": [
                {"id": "a", "name": "A", "url": format!("http://127.0.0.1:{port}"), "token": "tok-SECRET-1"},
                {"id": "b", "name": "B", "url": format!("http://127.0.0.1:{dead}/hub/r/b"), "token": "tok-SECRET-2"}
            ]}),
        );
        let board = Board::default();
        board.check(&reqwest::Client::new(), &fx.registry, "http://127.0.0.1:1").await;
        assert_eq!(board.runners()[0].health, Health::TokenRejected);
        let shown = format!("{:?} {:?} {:?}", board.runners(), board.hub(), board.registry_error());
        assert!(!shown.contains("SECRET"), "{shown}");
    }

    /// The ages are measured when the window reads them, not when the check ran: a board whose checks stopped shows
    /// its last good answer growing old.
    #[tokio::test]
    async fn ages_grow_between_checks() {
        let port = serve(Router::new().route("/api/queue", get(|| async { Json(queue(0, 0)) }))).await;
        let fx = write_registry("ages", json!({"runners": [{"id": "a", "name": "A", "url": format!("http://127.0.0.1:{port}")}]}));
        let board = Board::default();
        board.check(&reqwest::Client::new(), &fx.registry, "http://127.0.0.1:1").await;
        let first = board.runners();
        assert!(first[0].last_ok_ago.unwrap() < Duration::from_secs(5) && !first[0].data_is_old());
        board.memory.lock().unwrap().get_mut("a").unwrap().last_ok = Instant::now().checked_sub(CHECK_EVERY * 5);
        let later = board.runners();
        assert!(later[0].last_ok_ago.unwrap() >= CHECK_EVERY * 5);
        assert!(later[0].data_is_old(), "an Online answer five checks old is flagged");
    }

    /// Data from the last good answer is flagged once it is older than three checks.
    #[test]
    fn old_answers_are_flagged() {
        let mut s = RunnerStatus::blank("a", "A", "http://x", false, true, Route::Lan);
        s.health = Health::Online;
        s.last_ok_ago = Some(Duration::from_secs(5));
        assert!(!s.data_is_old());
        s.last_ok_ago = Some(CHECK_EVERY * STALE_AFTER_CHECKS + Duration::from_secs(1));
        assert!(s.data_is_old());
    }
}
