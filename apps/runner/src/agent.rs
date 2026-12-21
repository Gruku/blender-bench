// User intent: runner-machine side — keep the existing console running, stay connected to the hub, and pass Eval Lab's calls to the console.
use crate::progress::{self, JobRow, Thumb};
use crate::station::backfill::{self, Backfill};
use crate::station::console_code::ConsoleCode;
use crate::proto::{self, RelayRequest, RelayResponse, REQUEST_HEADERS, RESPONSE_HEADERS, TOKEN_HEADER};
use crate::update::{self, Decision, Update};
use anyhow::{Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, watch, Notify};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Message};

const MAX_MESSAGE: usize = 2 << 30;
/// Fallback poll; the hub's update nudge is the fast path.
const UPDATE_EVERY: Duration = Duration::from_secs(3600);
/// How often a pending (deferred while busy) update is retried.
const UPDATE_RETRY: Duration = Duration::from_secs(15);
/// A job's preview picture is refetched about this often when it changed.
const PREVIEW_EVERY: Duration = Duration::from_secs(10);
const LOG_LINES: usize = 500;
const LOG_FILE: &str = "bench-runner.log";
const LOG_MAX_BYTES: u64 = 1 << 20;
/// Bound on waiting for the console port to free after killing whatever held it.
const PORT_FREE_WAIT: Duration = Duration::from_secs(20);
/// The console's own output file in `<runner_dir>/.runner/`. The console writes there itself (never to a pipe the
/// agent holds), so neither side depends on the other staying alive; the agent tails it into its log.
pub const CONSOLE_LOG: &str = "console.log";
/// Tells the console (and the setup script) which file to write to; see apps/console/console/stdio_guard.py.
pub const CONSOLE_LOG_ENV: &str = "BENCH_CONSOLE_LOG";
/// Past this the tailer copies the console log to `console.log.1` and truncates it.
const CONSOLE_LOG_MAX: u64 = 8 << 20;
const CONSOLE_TAIL_EVERY: Duration = Duration::from_millis(500);
/// The console's LAN TLS listener (setup script default); a leftover console holding it blocks the next one's bind.
pub const LAN_TLS_PORT: u16 = 8767;
/// `service` in a console's `/api/health`.
pub const CONSOLE_SERVICE: &str = "blender-bench-runner";
/// An adopted console is checked this often. How many failed checks in a row it takes to give it up depends on how
/// it fails (see `adopt_verdict`): a busy console is slow, not dead, and an eval must never be killed for that.
const ADOPT_POLL: Duration = Duration::from_secs(5);
/// Health answered with an error (or a foreign service) while nothing runs.
const ADOPT_MAX_FAILS: u32 = 3;
/// Health timed out every time while nothing runs: about 3 minutes at ADOPT_POLL plus the 10 s health timeout.
const ADOPT_SLOW_FAILS: u32 = 12;
/// Nothing listens on the console port any more: the process is gone.
const ADOPT_GONE_FAILS: u32 = 2;
/// The queue said a job runs but no Blender is up: wait this long before treating the console as wedged.
const ADOPT_BUSY_MAX: Duration = Duration::from_secs(30 * 60);
/// A console that keeps failing while busy is mentioned in the log this often (in failed checks).
const ADOPT_LOG_EVERY: u32 = 12;
/// Blender's process name; while one runs an eval is in flight, so the console is never restarted under it.
pub const BLENDER_IMAGE: &str = "blender.exe";
/// Health checks of a console port holder before it is treated as stale.
const HEALTH_ATTEMPTS: u32 = 3;
const HEALTH_RETRY: Duration = Duration::from_secs(2);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentConfig {
    /// e.g. https://runner.example.invalid/hub
    pub hub_url: String,
    pub runner_token: String,
    #[serde(default = "default_console_url")]
    pub console_url: String,
    /// The console's X-Blender-Bench-Token. If unset, read from <runner_dir>/.runner/settings.json.
    #[serde(default)]
    pub console_token: Option<String>,
    /// Extracted runner package; when set, the agent runs and restarts its setup-and-start-runner.ps1.
    #[serde(default)]
    pub runner_dir: Option<PathBuf>,
    #[serde(default = "yes")]
    pub auto_update: bool,
}

pub fn default_console_url() -> String {
    "http://127.0.0.1:8765".into()
}
fn yes() -> bool {
    true
}

impl AgentConfig {
    fn console_token(&self) -> Option<String> {
        if let Some(t) = &self.console_token {
            return Some(t.clone());
        }
        Some(self.saved_settings()?.get("runner_token")?.as_str()?.trim().to_owned())
    }

    /// The LAN TLS port the setup script saved (`tls_port`), else its default.
    fn lan_tls_port(&self) -> u16 {
        self.saved_settings()
            .and_then(|s| s.get("tls_port")?.as_u64())
            .and_then(|p| u16::try_from(p).ok())
            .filter(|p| *p != 0)
            .unwrap_or(LAN_TLS_PORT)
    }

    fn saved_settings(&self) -> Option<serde_json::Value> {
        let path = self.runner_dir.as_ref()?.join(".runner").join("settings.json");
        serde_json::from_slice(&std::fs::read(path).ok()?).ok()
    }
}

/// Live state the window reads, and the start/stop switch it flips.
pub struct Shared {
    pub hub_online: AtomicBool,
    pub console_up: AtomicBool,
    pub evals_running: AtomicU64,
    pub evals_pending: AtomicU64,
    /// `code` from the console's last /api/health: which code it loaded and whether the checkout moved on.
    console_code: Mutex<Option<ConsoleCode>>,
    /// The console's passive-splatting status (None until read, or for a console that has none).
    backfill: Mutex<Option<Backfill>>,
    /// Why the last switch of passive splatting failed.
    backfill_error: Mutex<Option<String>>,
    pub enabled: watch::Sender<bool>,
    /// Woken by the hub's update nudge.
    pub update_nudge: Notify,
    /// An update is due but waits for the queue to go idle.
    pub update_pending: AtomicBool,
    /// Running and queued jobs from the console's queue, for the window's "Now running" panel.
    jobs: Mutex<Vec<JobRow>>,
    /// Newest decoded preview picture per running job id.
    thumbs: Mutex<HashMap<String, Arc<Thumb>>>,
    /// The job the window shows full screen, and its large picture once fetched (kept after the job ends).
    full_view: Mutex<Option<String>>,
    full: Mutex<Option<(String, Arc<Thumb>)>>,
    console_pid: Mutex<Option<u32>>,
    /// Process name the busy check looks for (tests point it elsewhere).
    blender_image: Mutex<String>,
    logs: Mutex<VecDeque<String>>,
    log_file: Mutex<Option<LogFile>>,
    on_change: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Shared {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            hub_online: AtomicBool::new(false),
            console_up: AtomicBool::new(false),
            evals_running: AtomicU64::new(0),
            evals_pending: AtomicU64::new(0),
            console_code: Mutex::new(None),
            backfill: Mutex::new(None),
            backfill_error: Mutex::new(None),
            enabled: watch::channel(true).0,
            update_nudge: Notify::new(),
            update_pending: AtomicBool::new(false),
            jobs: Mutex::new(Vec::new()),
            thumbs: Mutex::new(HashMap::new()),
            full_view: Mutex::new(None),
            full: Mutex::new(None),
            console_pid: Mutex::new(None),
            blender_image: Mutex::new(BLENDER_IMAGE.into()),
            logs: Mutex::new(VecDeque::new()),
            log_file: Mutex::new(None),
            on_change: Mutex::new(None),
        })
    }

    pub fn console_code(&self) -> Option<ConsoleCode> {
        self.console_code.lock().unwrap().clone()
    }

    pub fn backfill(&self) -> Option<Backfill> {
        self.backfill.lock().unwrap().clone()
    }

    pub fn backfill_error(&self) -> Option<String> {
        self.backfill_error.lock().unwrap().clone()
    }

    pub fn jobs(&self) -> Vec<JobRow> {
        self.jobs.lock().unwrap().clone()
    }

    pub fn thumb(&self, job_id: &str) -> Option<Arc<Thumb>> {
        self.thumbs.lock().unwrap().get(job_id).cloned()
    }

    /// The window opened (Some) or closed (None) a job's picture full screen; the poller fetches it large.
    pub fn set_full_view(&self, job_id: Option<String>) {
        let mut full = self.full.lock().unwrap();
        if full.as_ref().is_some_and(|(id, _)| Some(id) != job_id.as_ref()) {
            *full = None;
        }
        *self.full_view.lock().unwrap() = job_id;
    }

    pub fn full_picture(&self, job_id: &str) -> Option<Arc<Thumb>> {
        self.full.lock().unwrap().as_ref().filter(|(id, _)| id == job_id).map(|(_, t)| t.clone())
    }

    fn set_jobs(&self, rows: Vec<JobRow>) {
        // A picture belongs to a running job: drop those of jobs that are gone.
        self.thumbs.lock().unwrap().retain(|id, _| rows.iter().any(|r| &r.id == id && !r.queued));
        *self.jobs.lock().unwrap() = rows;
    }

    /// Also append every log line to `path` (timestamped, rotated to `.1` at about 1 MB).
    pub fn set_log_file(&self, path: PathBuf) {
        *self.log_file.lock().unwrap() = Some(LogFile::new(path));
    }

    /// Which process counts as "Blender is running" for the console-restart guard.
    pub fn set_blender_image(&self, image: impl Into<String>) {
        *self.blender_image.lock().unwrap() = image.into();
    }

    fn blender_running(&self) -> bool {
        let image = self.blender_image.lock().unwrap().clone();
        process_running(&image)
    }

    pub fn idle(&self) -> bool {
        self.evals_running.load(Ordering::Relaxed) == 0 && self.evals_pending.load(Ordering::Relaxed) == 0
    }

    /// Called after every state change (the window uses it to repaint).
    pub fn set_on_change(&self, f: impl Fn() + Send + Sync + 'static) {
        *self.on_change.lock().unwrap() = Some(Box::new(f));
    }

    fn changed(&self) {
        if let Some(f) = &*self.on_change.lock().unwrap() {
            f();
        }
    }

    pub fn log(&self, line: impl Into<String>) {
        let line = line.into();
        // Never `eprintln!`: it panics when stderr is a broken pipe. In the window app stderr is the crash file.
        if !crate::crash::stderr_redirected() {
            let _ = writeln!(std::io::stderr(), "{line}");
        }
        let mut logs = self.logs.lock().unwrap();
        if logs.len() == LOG_LINES {
            logs.pop_front();
        }
        logs.push_back(line.clone());
        drop(logs);
        if let Some(file) = self.log_file.lock().unwrap().as_mut() {
            file.append(&line);
        }
        self.changed();
    }

    pub fn log_lines(&self) -> Vec<String> {
        self.logs.lock().unwrap().iter().cloned().collect()
    }

    pub fn is_enabled(&self) -> bool {
        *self.enabled.borrow()
    }

    pub fn set_enabled(&self, on: bool) {
        self.enabled.send_replace(on);
        self.log(if on { "starting runner" } else { "stopping runner" });
    }

    /// Kills the console process tree (setup script, uv, uvicorn) if it is running.
    pub fn kill_console(&self) {
        if let Some(pid) = self.console_pid.lock().unwrap().take() {
            kill_tree(pid);
        }
    }

    /// Kills whatever listens on the console port or its LAN TLS port, even a console this process didn't start
    /// (one left behind by a killed agent), then waits a bounded time for them to free. Call before extracting a
    /// package.
    pub async fn stop_console_port(&self, cfg: &AgentConfig) {
        let Some(port) = console_port(&cfg.console_url) else {
            return;
        };
        let tls_port = cfg.lan_tls_port();
        let ports = [port, tls_port];
        let holders = |table: &str| ports.iter().flat_map(|p| listening_pids(table, *p)).collect::<Vec<_>>();
        let pids = holders(&netstat());
        if pids.is_empty() {
            return;
        }
        for pid in &pids {
            self.log(format!("stopping process {pid} holding console port {port} or {tls_port}"));
            kill_tree(*pid);
        }
        let deadline = Instant::now() + PORT_FREE_WAIT;
        while !holders(&netstat()).is_empty() {
            if Instant::now() >= deadline {
                self.log(format!("console ports still in use after {}s", PORT_FREE_WAIT.as_secs()));
                return;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
}

fn console_port(console_url: &str) -> Option<u16> {
    reqwest::Url::parse(console_url).ok().and_then(|u| u.port_or_known_default())
}

/// How a console answered `/api/health`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Health {
    /// A Blender-Bench console that accepts our token.
    Ok,
    /// No answer in time: a console busy with an eval (its event loop blocked) looks like this.
    Slow,
    /// Connection refused: nothing listens there.
    Refused,
    /// It answered, but with an error status or as something else.
    Bad,
}

pub async fn console_health(http: &reqwest::Client, cfg: &AgentConfig) -> Health {
    let mut req = http.get(format!("{}/api/health", cfg.console_url)).timeout(Duration::from_secs(10));
    if let Some(t) = cfg.console_token() {
        req = req.header(TOKEN_HEADER, t);
    }
    match req.send().await {
        Ok(r) if r.status().is_success() => match r.json::<serde_json::Value>().await {
            Ok(v) if v["service"] == CONSOLE_SERVICE => Health::Ok,
            Err(e) if e.is_timeout() => Health::Slow,
            _ => Health::Bad,
        },
        Ok(_) => Health::Bad,
        Err(e) if e.is_timeout() => Health::Slow,
        Err(e) if e.is_connect() => Health::Refused,
        // Reset or closed mid-request: something is there but didn't answer.
        Err(_) => Health::Slow,
    }
}

/// True when the console URL answers `/api/health` as a Blender-Bench console that accepts our token. Such a
/// console is adopted, never killed: it may be mid-eval.
pub async fn console_healthy(http: &reqwest::Client, cfg: &AgentConfig) -> bool {
    console_health(http, cfg).await == Health::Ok
}

/// What the agent knows about an adopted console that stopped answering health.
#[derive(Debug, Clone, Copy)]
pub(crate) struct AdoptEvidence {
    /// Failed checks in a row.
    pub fails: u32,
    /// Every one of them timed out (busy) rather than refused or answered with an error.
    pub all_slow: bool,
    /// Something still listens on the console port (the process is not gone).
    pub port_held: bool,
    /// A Blender process is running.
    pub blender: bool,
    /// The queue had a running or pending job at the last check that could read it.
    pub queue_busy: bool,
    /// Since the first failed check of this run.
    pub failing_for: Duration,
}

/// Why an adopted console should be given up (and the setup script, which kills port holders, run), or None to
/// keep watching it. A console whose process is gone is replaced quickly. One that still runs is never replaced
/// while Blender runs, nor for ADOPT_BUSY_MAX while its queue last said a job runs; an idle one is given up after
/// ADOPT_MAX_FAILS errors, or ADOPT_SLOW_FAILS timeouts in a row.
pub(crate) fn adopt_verdict(e: &AdoptEvidence) -> Option<String> {
    if !e.port_held {
        return (e.fails >= ADOPT_GONE_FAILS).then(|| "nothing listens on the console port any more".to_owned());
    }
    if e.blender || (e.queue_busy && e.failing_for < ADOPT_BUSY_MAX) {
        return None;
    }
    let limit = if e.all_slow { ADOPT_SLOW_FAILS } else { ADOPT_MAX_FAILS };
    (e.fails >= limit).then(|| {
        let how = if e.all_slow { "timed out" } else { "failed" };
        let busy = if e.queue_busy { format!(" (its queue last showed a job, {} min ago)", e.failing_for.as_secs() / 60) } else { String::new() };
        format!("its health check {how} {} times in a row with no Blender running{busy}", e.fails)
    })
}

/// True when a process with this image name runs (`tasklist` CSV rows quote the name; the "no tasks" notice is
/// localized but never quotes it).
#[cfg(windows)]
pub(crate) fn process_running(image: &str) -> bool {
    let mut cmd = std::process::Command::new("tasklist");
    cmd.args(["/FI", &format!("IMAGENAME eq {image}"), "/FO", "CSV", "/NH"]);
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
    cmd.output().is_ok_and(|o| tasklist_has(&String::from_utf8_lossy(&o.stdout), image))
}

#[cfg(not(windows))]
pub(crate) fn process_running(_image: &str) -> bool {
    false
}

fn tasklist_has(csv: &str, image: &str) -> bool {
    let quoted = format!("\"{}\"", image.to_ascii_lowercase());
    csv.lines().any(|l| l.trim_start().to_ascii_lowercase().starts_with(&quoted))
}

pub(crate) fn kill_tree(pid: u32) {
    if pid == std::process::id() {
        // A port holder can be this very process (tests, or an in-process console); never kill ourselves.
        return;
    }
    let mut cmd = std::process::Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"]);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
    let _ = cmd.output();
}

#[cfg(windows)]
pub(crate) fn netstat() -> String {
    let mut cmd = std::process::Command::new("netstat");
    cmd.arg("-ano");
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
    cmd.output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default()
}

#[cfg(not(windows))]
pub(crate) fn netstat() -> String {
    String::new()
}

/// PIDs listening on `port` in `netstat -ano` output. A listener is a TCP row whose foreign address is the
/// wildcard (0.0.0.0:0 / [::]:0), which avoids the localized state column ("LISTENING", "ABHOEREN", ...).
pub(crate) fn listening_pids(netstat: &str, port: u16) -> Vec<u32> {
    let suffix = format!(":{port}");
    let mut pids: Vec<u32> = netstat
        .lines()
        .filter_map(|line| {
            let cols: Vec<&str> = line.split_whitespace().collect();
            let (proto, local, foreign, pid) = (cols.first()?, cols.get(1)?, cols.get(2)?, cols.last()?);
            let listening = matches!(*foreign, "0.0.0.0:0" | "[::]:0" | "*:*");
            (proto.eq_ignore_ascii_case("TCP") && local.ends_with(&suffix) && listening)
                .then(|| pid.parse().ok())
                .flatten()
        })
        .filter(|pid| *pid != 0)
        .collect();
    pids.sort_unstable();
    pids.dedup();
    pids
}

/// The agent log, kept open between lines: a console line flood is thousands of lines a second, and opening and
/// closing the file for each (with antivirus scanning every close) made the log the slowest part of the agent.
/// Timestamped, redacted, rotated to `<file>.1` past LOG_MAX_BYTES. Any failure is ignored: the log file must
/// never take the agent down.
struct LogFile {
    path: PathBuf,
    file: Option<std::fs::File>,
    /// After a failed rotation (something holds the file without delete sharing), wait before trying again
    /// instead of retrying on every line.
    rotate_after: Option<Instant>,
}

/// How long a failed rotation waits before the next attempt.
const ROTATE_RETRY: Duration = Duration::from_secs(30);

impl LogFile {
    fn new(path: PathBuf) -> Self {
        Self { path, file: None, rotate_after: None }
    }

    fn append(&mut self, line: &str) {
        // The handle's own length also sees what other writers (the panic hook) appended.
        let len = match &self.file {
            Some(f) => f.metadata().map_or(0, |m| m.len()),
            None => std::fs::metadata(&self.path).map_or(0, |m| m.len()),
        };
        if len > LOG_MAX_BYTES && self.rotate_after.is_none_or(|t| Instant::now() >= t) {
            self.file = None;
            self.rotate_after = (!rotate_log(&self.path)).then(|| Instant::now() + ROTATE_RETRY);
        }
        if self.file.is_none() {
            self.file = std::fs::OpenOptions::new().create(true).append(true).open(&self.path).ok();
        }
        if let Some(f) = &mut self.file {
            if writeln!(f, "{} {}", utc_timestamp(), redact(line)).is_err() {
                self.file = None;
            }
        }
    }
}

/// True when the file was moved to `<file>.1`.
fn rotate_log(path: &Path) -> bool {
    let rotated = path.with_extension("log.1");
    let _ = std::fs::remove_file(&rotated);
    std::fs::rename(path, &rotated).is_ok()
}

/// One line, opening the file just for it (the panic hook: it can't rely on `Shared`).
pub(crate) fn append_log_file(path: &Path, line: &str) {
    if std::fs::metadata(path).is_ok_and(|m| m.len() > LOG_MAX_BYTES) {
        let _ = rotate_log(path);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{} {}", utc_timestamp(), redact(line));
    }
}

/// The setup script prints the console token at startup; keep it out of the file on disk.
fn redact(line: &str) -> std::borrow::Cow<'_, str> {
    match line.find("Token :") {
        Some(i) => format!("{}Token : <redacted>", &line[..i]).into(),
        None => line.into(),
    }
}

/// `YYYY-MM-DDTHH:MM:SSZ` without a date crate (civil-from-days, H. Hinnant).
fn utc_timestamp() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs()) as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// Where the agent keeps its log: `<runner_dir>/.runner/`, else next to the exe.
fn state_dir(cfg: &AgentConfig) -> Option<PathBuf> {
    match &cfg.runner_dir {
        Some(dir) => Some(dir.join(".runner")),
        None => std::env::current_exe().ok()?.parent().map(Path::to_path_buf),
    }
}

#[cfg(windows)]
pub(crate) fn log_file(cfg: &AgentConfig) -> Option<PathBuf> {
    state_dir(cfg).map(|dir| dir.join(LOG_FILE))
}

/// Runs forever: update check, console supervisor, status poller, hub relay.
pub async fn run(cfg: AgentConfig, shared: Arc<Shared>) -> Result<()> {
    let cfg = Arc::new(cfg);
    let http = reqwest::Client::new();
    update::cleanup_old();
    let mut previous_stderr = None;
    if let Some(dir) = state_dir(&cfg) {
        if std::fs::create_dir_all(&dir).is_ok() {
            shared.set_log_file(dir.join(LOG_FILE));
            previous_stderr = crate::crash::install(&dir, dir.join(LOG_FILE), crate::crash::is_window_app());
        }
    }
    shared.log(format!("bench-runner {} starting", update::VERSION));
    if let Some(text) = previous_stderr {
        shared.log(format!("the previous agent left this in {}:", crate::crash::STDERR_LOG));
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            shared.log(format!("  {line}"));
        }
    }

    if cfg.auto_update {
        // A console left running by a previous agent may be mid-eval; read its queue before deciding.
        poll_once(&http, &cfg, &shared).await;
        if try_update(&http, &cfg, &shared).await == UpdateResult::Exit {
            std::process::exit(0);
        }
    }
    if let Some(dir) = cfg.runner_dir.clone() {
        tokio::spawn(supervise(dir, cfg.clone(), http.clone(), shared.clone()));
    }
    tokio::spawn(poll_console(http.clone(), cfg.clone(), shared.clone()));
    tokio::spawn(poll_console_code(http.clone(), cfg.clone(), shared.clone()));
    tokio::spawn(poll_previews(http.clone(), cfg.clone(), shared.clone()));
    if cfg.auto_update {
        tokio::spawn(update_loop(http.clone(), cfg.clone(), shared.clone()));
    }

    let mut enabled = shared.enabled.subscribe();
    let mut backoff = Duration::from_secs(1);
    loop {
        let _ = enabled.wait_for(|on| *on).await;
        let started = std::time::Instant::now();
        tokio::select! {
            result = relay_session(&http, &cfg, &shared) => match result {
                Ok(()) => shared.log("hub connection closed"),
                Err(e) => shared.log(format!("hub connection failed: {e:#}")),
            },
            _ = async { let _ = enabled.wait_for(|on| !*on).await; } => {}
        }
        shared.hub_online.store(false, Ordering::Relaxed);
        shared.changed();
        if !shared.is_enabled() {
            continue;
        }
        if started.elapsed() > Duration::from_secs(60) {
            backoff = Duration::from_secs(1);
        }
        let jitter = Duration::from_millis(rand::random::<u64>() % 1000);
        tokio::time::sleep(backoff + jitter).await;
        backoff = (backoff * 2).min(Duration::from_secs(60));
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateResult {
    /// A new exe is installed and relaunched; this process should exit now.
    Exit,
    /// An update is due but the queue is busy; `update_pending` is set and the update loop retries when idle.
    Deferred,
    /// Up to date, package-only update applied, or the check/update failed (logged; the next check retries).
    Done,
}

/// Checks the hub and applies what `update::decide` says: a newer exe (install + relaunch), a new package
/// revision (extract it with the console stopped, no relaunch), or nothing. Never while evals run or queue.
pub async fn try_update(http: &reqwest::Client, cfg: &AgentConfig, shared: &Shared) -> UpdateResult {
    let manifest = match update::latest(http, &cfg.hub_url, &cfg.runner_token).await {
        Ok(Some(m)) => m,
        Ok(None) => {
            shared.log("hub publishes no update");
            return UpdateResult::Done;
        }
        Err(e) => {
            shared.log(format!("update check failed: {e:#}"));
            return UpdateResult::Done;
        }
    };
    let installed = cfg.runner_dir.as_deref().and_then(update::installed_revision);
    let decision = update::decide(&manifest, update::VERSION, installed.as_deref(), cfg.runner_dir.is_some(), shared.idle());
    let short = |r: Option<&str>| r.unwrap_or("none").chars().take(12).collect::<String>();
    shared.update_pending.store(matches!(decision, Decision::WaitForIdle(_)), Ordering::Relaxed);
    match decision {
        Decision::None => {
            shared.log(format!("bench-runner {} is up to date (package {})", update::VERSION, short(installed.as_deref())));
            UpdateResult::Done
        }
        Decision::WaitForIdle(kind) => {
            shared.log(format!("{kind:?} update available; waiting for the queue to go idle"));
            UpdateResult::Deferred
        }
        Decision::Apply(Update::PackageOnly) => {
            let Some(dir) = cfg.runner_dir.as_deref() else { return UpdateResult::Done };
            shared.log(format!(
                "updating runner package {} -> {}",
                short(installed.as_deref()),
                short(manifest.package_revision.as_deref())
            ));
            let was_enabled = shared.is_enabled();
            stop_console(cfg, shared).await;
            match update::apply_package(http, &cfg.hub_url, &cfg.runner_token, &manifest, dir).await {
                Ok(()) => shared.log("runner package updated"),
                Err(e) => shared.log(format!("package update failed (retrying on the next check): {e:#}")),
            }
            shared.set_enabled(was_enabled);
            UpdateResult::Done
        }
        Decision::Apply(Update::Full) => {
            shared.log(format!("updating {} -> {}", update::VERSION, manifest.version));
            // Stop the console first: the package may replace files it is using.
            let was_enabled = shared.is_enabled();
            if manifest.package.is_some() && cfg.runner_dir.is_some() {
                stop_console(cfg, shared).await;
            }
            if let Err(e) = update::apply(http, &cfg.hub_url, &cfg.runner_token, &manifest, cfg.runner_dir.as_deref()).await {
                shared.log(format!("update failed: {e:#}"));
                shared.set_enabled(was_enabled);
                return UpdateResult::Done;
            }
            shared.kill_console();
            match update::relaunch() {
                Ok(()) => UpdateResult::Exit,
                Err(e) => {
                    shared.log(format!("installed {} but relaunch failed: {e:#}; restart me", manifest.version));
                    UpdateResult::Done
                }
            }
        }
    }
}

/// Disables the supervisor (which kills the console it started), then kills any console it didn't start.
async fn stop_console(cfg: &AgentConfig, shared: &Shared) {
    shared.set_enabled(false);
    tokio::time::sleep(Duration::from_secs(2)).await;
    shared.kill_console();
    shared.stop_console_port(cfg).await;
}

/// Checks hourly, right away on a hub nudge, and every UPDATE_RETRY while an update waits for the queue to idle.
async fn update_loop(http: reqwest::Client, cfg: Arc<AgentConfig>, shared: Arc<Shared>) {
    let mut due = Instant::now() + UPDATE_EVERY;
    let mut wanted = false;
    loop {
        tokio::select! {
            _ = shared.update_nudge.notified() => wanted = true,
            _ = tokio::time::sleep(UPDATE_RETRY) => {}
        }
        if Instant::now() >= due {
            wanted = true;
            due = Instant::now() + UPDATE_EVERY;
        }
        wanted |= shared.update_pending.load(Ordering::Relaxed);
        if !wanted || !shared.idle() {
            continue;
        }
        match try_update(&http, &cfg, &shared).await {
            UpdateResult::Exit => std::process::exit(0),
            UpdateResult::Deferred => {}
            UpdateResult::Done => wanted = false,
        }
    }
}

/// One read of the console's queue counts into `shared`.
async fn poll_once(http: &reqwest::Client, cfg: &AgentConfig, shared: &Shared) {
    let mut req = http.get(format!("{}/api/queue", cfg.console_url)).timeout(Duration::from_secs(5));
    if let Some(t) = cfg.console_token() {
        req = req.header(TOKEN_HEADER, t);
    }
    let queue = match req.send().await {
        Ok(r) if r.status().is_success() => r.json::<serde_json::Value>().await.ok(),
        _ => None,
    };
    shared.console_up.store(queue.is_some(), Ordering::Relaxed);
    shared.set_jobs(queue.as_ref().map(progress::parse_jobs).unwrap_or_default());
    let count = |k: &str| queue.as_ref().and_then(|q| q["counts"][k].as_u64()).unwrap_or(0);
    shared.evals_running.store(count("running"), Ordering::Relaxed);
    shared.evals_pending.store(count("pending"), Ordering::Relaxed);
    shared.changed();
}

/// Picture refresh: for each running job whose console preview changed, fetch it at most every PREVIEW_EVERY and
/// decode it. Short timeouts, and every failure (console down or restarting, 404, a torn body) just keeps the
/// previous picture; nothing here can block the window or stop the agent.
async fn poll_previews(http: reqwest::Client, cfg: Arc<AgentConfig>, shared: Arc<Shared>) {
    let mut last_fetch: HashMap<String, Instant> = HashMap::new();
    let mut last_full: Option<(String, Instant)> = None;
    let mut gen = 0u64;
    loop {
        // Short, so a picture opened full screen sharpens at once; the fetches themselves are throttled below.
        tokio::time::sleep(Duration::from_millis(500)).await;
        let full_view = shared.full_view.lock().unwrap().clone();
        match &full_view {
            Some(id) => {
                let row = shared.jobs().into_iter().find(|r| &r.id == id && !r.queued);
                let stamp = row.and_then(|r| r.preview_stamp);
                let due = last_full.as_ref().is_none_or(|(last, at)| last != id || at.elapsed() >= PREVIEW_EVERY);
                if let Some(stamp) = stamp.filter(|s| due && shared.full_picture(id).is_none_or(|t| &t.stamp != s)) {
                    last_full = Some((id.clone(), Instant::now()));
                    gen += 1;
                    let bytes = fetch_preview(&http, &cfg, id, "?full=1", progress::MAX_FULL_BYTES).await;
                    if let Some(picture) = bytes.and_then(|b| progress::decode_full(&b, &stamp, gen)) {
                        // The window may have moved on while this was fetched.
                        let mut full = shared.full.lock().unwrap();
                        if shared.full_view.lock().unwrap().as_ref() == Some(id) {
                            *full = Some((id.clone(), Arc::new(picture)));
                            drop(full);
                            shared.changed();
                        }
                    }
                }
            }
            None => last_full = None,
        }
        last_fetch.retain(|id, _| shared.thumb(id).is_some() || shared.jobs().iter().any(|r| &r.id == id));
        for row in shared.jobs().into_iter().filter(|r| !r.queued) {
            let Some(stamp) = row.preview_stamp.clone() else { continue };
            if shared.thumb(&row.id).is_some_and(|t| t.stamp == stamp) {
                continue;
            }
            if last_fetch.get(&row.id).is_some_and(|t| t.elapsed() < PREVIEW_EVERY) {
                continue;
            }
            last_fetch.insert(row.id.clone(), Instant::now());
            let bytes = fetch_preview(&http, &cfg, &row.id, "", progress::MAX_THUMB_BYTES).await;
            gen += 1;
            if let Some(thumb) = bytes.and_then(|b| progress::decode_thumb(&b, &stamp, gen)) {
                shared.thumbs.lock().unwrap().insert(row.id.clone(), Arc::new(thumb));
                shared.changed();
            }
        }
    }
}

/// One job's preview JPEG from the console; None for any failure.
async fn fetch_preview(http: &reqwest::Client, cfg: &AgentConfig, job_id: &str, query: &str, cap: usize) -> Option<Vec<u8>> {
    let mut req = http.get(format!("{}/api/jobs/{job_id}/preview{query}", cfg.console_url)).timeout(Duration::from_secs(6));
    if let Some(t) = cfg.console_token() {
        req = req.header(TOKEN_HEADER, t);
    }
    match req.send().await {
        Ok(r) if r.status().is_success() => read_capped(r, cap).await,
        _ => None,
    }
}

/// The body of a response, or None past `cap` bytes (checked on Content-Length first, then chunk by chunk, so a
/// huge or endless answer is never held in memory).
async fn read_capped(mut resp: reqwest::Response, cap: usize) -> Option<Vec<u8>> {
    if resp.content_length().is_some_and(|n| n > cap as u64) {
        return None;
    }
    let mut out = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        if out.len() + chunk.len() > cap {
            return None;
        }
        out.extend_from_slice(&chunk);
    }
    Some(out)
}

/// Reads the console's own account of which code it runs, now and then (health is heavier than the queue read, and
/// a slow answer must not delay the queue poll). A busy console that answers late keeps its last verdict; a console
/// that is down has none.
pub(crate) async fn poll_console_code(http: reqwest::Client, cfg: Arc<AgentConfig>, shared: Arc<Shared>) {
    loop {
        if shared.console_up.load(Ordering::Relaxed) {
            let mut req = http.get(format!("{}/api/health", cfg.console_url)).timeout(Duration::from_secs(10));
            if let Some(t) = cfg.console_token() {
                req = req.header(TOKEN_HEADER, t);
            }
            if let Ok(r) = req.send().await {
                if r.status().is_success() {
                    if let Ok(body) = r.json::<serde_json::Value>().await {
                        if body["service"] == CONSOLE_SERVICE {
                            *shared.console_code.lock().unwrap() = crate::station::console_code::parse_health(&body);
                            shared.changed();
                        }
                    }
                }
            }
        } else if shared.console_code.lock().unwrap().take().is_some() {
            shared.changed();
        }
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
}

/// Reads the console's passive-splatting status every few seconds (a light read: the console answers from its cache).
pub(crate) async fn poll_backfill(http: reqwest::Client, cfg: Arc<AgentConfig>, shared: Arc<Shared>) {
    loop {
        if shared.console_up.load(Ordering::Relaxed) {
            let mut req = http.get(format!("{}/api/splat-backfill?refresh=false", cfg.console_url)).timeout(Duration::from_secs(10));
            if let Some(t) = cfg.console_token() {
                req = req.header(TOKEN_HEADER, t);
            }
            let read = match req.send().await {
                Ok(r) if r.status().is_success() => r.json::<serde_json::Value>().await.ok().and_then(|b| backfill::parse(&b)),
                _ => None,
            };
            let mut slot = shared.backfill.lock().unwrap();
            if *slot != read {
                *slot = read;
                drop(slot);
                shared.changed();
            }
        } else if shared.backfill.lock().unwrap().take().is_some() {
            shared.changed();
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

/// Switches the console's passive splatting on or off; the answer is its new status (or the reason it failed).
pub(crate) async fn post_backfill(http: &reqwest::Client, cfg: &AgentConfig, shared: &Shared, enabled: bool) {
    let mut req = http.post(format!("{}/api/splat-backfill", cfg.console_url)).timeout(Duration::from_secs(30)).json(&serde_json::json!({ "enabled": enabled }));
    if let Some(t) = cfg.console_token() {
        req = req.header(TOKEN_HEADER, t);
    }
    let outcome = match req.send().await {
        Ok(r) if r.status().is_success() => match r.json::<serde_json::Value>().await.ok().and_then(|b| backfill::parse(&b)) {
            Some(status) => Ok(status),
            None => Err("the console answered, but not with a splat status".to_owned()),
        },
        Ok(r) if r.status().as_u16() == 404 => Err("this console does not have passive splatting (restart it on newer code)".to_owned()),
        Ok(r) => Err(format!("the console answered {}", r.status())),
        Err(e) => Err(format!("the console did not answer: {e}")),
    };
    match outcome {
        Ok(status) => {
            *shared.backfill.lock().unwrap() = Some(status);
            *shared.backfill_error.lock().unwrap() = None;
        }
        Err(why) => *shared.backfill_error.lock().unwrap() = Some(why),
    }
    shared.changed();
}

pub(crate) async fn poll_console(http: reqwest::Client, cfg: Arc<AgentConfig>, shared: Arc<Shared>) {
    loop {
        poll_once(&http, &cfg, &shared).await;
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

/// Keeps a console running while enabled: adopts a healthy one already on the console URL (an agent restart must
/// never kill an eval), else runs the runner package's setup script, which ends by serving the console. The
/// console's output goes to `.runner/console.log`, never through a pipe. The 0.3.0 agent read the console's
/// stdout/stderr through `tokio::process` pipes; on Windows tokio reads those with `std::fs::File::read` on std's
/// overlapped pipe handle, and std's `Handle::synchronous_read` aborts the process ("I/O error: operation failed
/// to complete synchronously", fast-fail 7) when such a read is still pending after its wait. The 2026-11-16 WER
/// crash offset is that abort (runner-agent-015), and the dead agent then left the console writing into dead pipes.
pub async fn supervise(dir: PathBuf, cfg: Arc<AgentConfig>, http: reqwest::Client, shared: Arc<Shared>) {
    let log_path = dir.join(".runner").join(CONSOLE_LOG);
    supervise_launch(ConsoleLaunch::SetupScript(dir), log_path, cfg, http, shared).await
}

/// How the supervisor starts a console when none is there to adopt.
#[derive(Debug, Clone)]
pub enum ConsoleLaunch {
    /// A runner package: its `setup-and-start-runner.ps1 -SkipFirewall`, which ends by serving the console.
    SetupScript(PathBuf),
    /// A plain command (the dev PC's station: `uv run uvicorn ...` in the checkout's apps/console).
    Command { program: PathBuf, args: Vec<String>, cwd: PathBuf, env: Vec<(String, String)> },
}

impl ConsoleLaunch {
    fn describe(&self) -> String {
        match self {
            Self::SetupScript(dir) => dir.join("setup-and-start-runner.ps1").display().to_string(),
            Self::Command { program, args, .. } => format!("{} {}", program.display(), args.join(" ")),
        }
    }

    fn command(&self, log_path: &Path) -> tokio::process::Command {
        match self {
            Self::SetupScript(dir) => {
                let mut cmd = tokio::process::Command::new("powershell");
                crate::env_path::apply_tokio(&mut cmd);
                cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
                    .arg(dir.join("setup-and-start-runner.ps1"))
                    .arg("-SkipFirewall")
                    .current_dir(dir)
                    .env(CONSOLE_LOG_ENV, log_path);
                cmd
            }
            Self::Command { program, args, cwd, env } => {
                let mut cmd = tokio::process::Command::new(program);
                // Fresh PATH first: an explicit PATH in `env` is applied after it and wins.
                crate::env_path::apply_tokio(&mut cmd);
                cmd.args(args).current_dir(cwd).envs(env.iter().map(|(k, v)| (k, v)));
                cmd
            }
        }
    }
}

/// `supervise` for any launch: adopts a console already on the console URL, else starts one with `launch`,
/// its output appended to `log_path` (a file, never a pipe; see `supervise`) and followed into the log.
pub async fn supervise_launch(launch: ConsoleLaunch, log_path: PathBuf, cfg: Arc<AgentConfig>, http: reqwest::Client, shared: Arc<Shared>) {
    if let Some(parent) = log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    spawn_console_tail(log_path.clone(), shared.clone());
    let mut enabled = shared.enabled.subscribe();
    loop {
        let _ = enabled.wait_for(|on| *on).await;
        if let Some(found) = existing_console(&http, &cfg, &shared).await {
            adopt(&http, &cfg, &shared, &mut enabled, found).await;
            continue;
        }
        shared.log(format!("starting console via {}", launch.describe()));
        let files = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .and_then(|out| Ok((out.try_clone()?, out)));
        let (out, err) = match files {
            Ok(f) => f,
            Err(e) => {
                shared.log(format!("could not open {}: {e}", log_path.display()));
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            }
        };
        let mut cmd = launch.command(&log_path);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::from(out))
            .stderr(std::process::Stdio::from(err));
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                shared.log(format!("could not start console: {e}"));
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            }
        };
        *shared.console_pid.lock().unwrap() = child.id();
        tokio::select! {
            status = child.wait() => {
                shared.console_pid.lock().unwrap().take();
                shared.log(format!("console exited ({})", status.map(|s| s.to_string()).unwrap_or_else(|e| e.to_string())));
            }
            _ = async { let _ = enabled.wait_for(|on| !*on).await; } => {
                shared.kill_console();
                let _ = child.wait().await;
                shared.log("console stopped");
            }
        }
        if shared.is_enabled() {
            shared.log("restarting console in 10 s");
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    }
}

/// A console already on the console URL that the agent watches instead of starting its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Found {
    /// It answers health.
    Healthy,
    /// It holds the port without answering while Blender runs: busy mid-eval, never killed for that.
    Busy,
}

fn console_port_held(cfg: &AgentConfig) -> bool {
    // An unparseable URL can't be checked; assume the process is still there (the cautious answer).
    console_port(&cfg.console_url).is_none_or(|p| !listening_pids(&netstat(), p).is_empty())
}

/// Watches a console this agent didn't start until `adopt_verdict` gives it up (then the caller starts a new one,
/// and the setup script clears the ports it holds) or the runner is stopped (then it is killed like our own).
async fn adopt(http: &reqwest::Client, cfg: &AgentConfig, shared: &Shared, enabled: &mut watch::Receiver<bool>, found: Found) {
    let holder = console_port(&cfg.console_url).and_then(|p| listening_pids(&netstat(), p).into_iter().next());
    let pid = holder.map(|p| format!(" (pid {p})")).unwrap_or_default();
    shared.log(match found {
        Found::Healthy => format!("adopting the healthy console already serving {}{pid} instead of restarting it", cfg.console_url),
        Found::Busy => format!(
            "adopting the console holding {}{pid}: it does not answer health but Blender is running, so it is busy, not dead",
            cfg.console_url
        ),
    });
    *shared.console_pid.lock().unwrap() = holder;
    let mut fails = 0u32;
    let mut all_slow = true;
    let mut failing_since = Instant::now();
    // Counts are only trusted from a poll that read the queue; a failing console reads as "idle".
    let mut queue_busy = found == Found::Busy || !shared.idle();
    loop {
        tokio::select! {
            _ = tokio::time::sleep(ADOPT_POLL) => {}
            _ = enabled.wait_for(|on| !*on) => {
                shared.kill_console();
                shared.log("console stopped");
                return;
            }
        }
        let health = console_health(http, cfg).await;
        if health == Health::Ok {
            if fails > 0 {
                shared.log(format!("the adopted console answers again after {fails} failed health checks"));
            }
            fails = 0;
            all_slow = true;
            queue_busy = !shared.idle();
            continue;
        }
        queue_busy |= !shared.idle();
        if fails == 0 {
            failing_since = Instant::now();
        }
        fails += 1;
        all_slow &= health == Health::Slow;
        let evidence = AdoptEvidence {
            fails,
            all_slow,
            port_held: console_port_held(cfg),
            blender: shared.blender_running(),
            queue_busy,
            failing_for: failing_since.elapsed(),
        };
        if let Some(why) = adopt_verdict(&evidence) {
            shared.console_pid.lock().unwrap().take();
            shared.log(format!("giving up the adopted console ({why}, last answer {health:?}); starting a new one"));
            return;
        }
        if fails == 1 || fails % ADOPT_LOG_EVERY == 0 {
            let why = if !evidence.port_held {
                "checking again".to_owned()
            } else if evidence.blender {
                "Blender is running, so it is not restarted".to_owned()
            } else if evidence.queue_busy {
                "its queue last showed a job, so it is not restarted yet".to_owned()
            } else {
                "watching it".to_owned()
            };
            shared.log(format!("the adopted console did not answer health ({health:?}, {fails} in a row); {why}"));
        }
    }
}

/// A console already on the console URL worth adopting. One that answers health is adopted at once. When
/// something listens on the port but doesn't answer, it is asked a few more times, and adopted as busy if Blender
/// is running; only then may the setup script (which kills port holders) run.
async fn existing_console(http: &reqwest::Client, cfg: &AgentConfig, shared: &Shared) -> Option<Found> {
    for attempt in 0..HEALTH_ATTEMPTS {
        if console_healthy(http, cfg).await {
            return Some(Found::Healthy);
        }
        if !console_port_held(cfg) {
            return None;
        }
        if shared.blender_running() {
            return Some(Found::Busy);
        }
        if attempt + 1 < HEALTH_ATTEMPTS {
            tokio::time::sleep(HEALTH_RETRY).await;
        }
    }
    None
}

/// Follows `.runner/console.log` into the agent log on its own thread. Plain file reads only: nothing here touches
/// a pipe, and nothing here can stall the runtime that serves the hub.
fn spawn_console_tail(path: PathBuf, shared: Arc<Shared>) {
    let tail_shared = shared.clone();
    let started = std::thread::Builder::new().name("console-log-tail".into()).spawn(move || {
        let mut tail = ConsoleTail::from_end(path, CONSOLE_LOG_MAX);
        loop {
            std::thread::sleep(CONSOLE_TAIL_EVERY);
            tail.poll(|line| tail_shared.log(format!("[console] {line}")));
        }
    });
    if let Err(e) = started {
        shared.log(format!("could not start the console log tail: {e}"));
    }
}

/// Reads the lines appended to a log file other processes write to (with append semantics), and rotates it to
/// `<name>.1` once it passes `max` bytes by copy + truncate (writers keep their handles; their next append lands at
/// the new end). Only the appends that land between the copy and the truncate can miss the tail; they stay in `.1`.
pub(crate) struct ConsoleTail {
    path: PathBuf,
    pos: u64,
    max: u64,
    partial: Vec<u8>,
}

/// Bytes read into memory at a time.
const TAIL_READ_MAX: u64 = 8 << 20;
/// A "line" longer than this without a newline is emitted as is.
const TAIL_LINE_MAX: usize = 64 << 10;

impl ConsoleTail {
    /// Starts at the current end: what an earlier agent already logged isn't repeated.
    pub(crate) fn from_end(path: PathBuf, max: u64) -> Self {
        let pos = std::fs::metadata(&path).map_or(0, |m| m.len());
        Self { path, pos, max, partial: Vec::new() }
    }

    /// Emits every complete new line (trimmed, blanks skipped), then rotates if the file is past `max`.
    pub(crate) fn poll(&mut self, mut emit: impl FnMut(&str)) {
        let Ok(len) = std::fs::metadata(&self.path).map(|m| m.len()) else { return };
        if len < self.pos {
            // Truncated by someone else: start over.
            self.pos = 0;
            self.partial.clear();
        }
        self.read_from(&self.path.clone(), len, &mut emit);
        if self.pos < self.max {
            return;
        }
        // Open for the truncate first, so the only appends that can go missing are the ones landing in the
        // instant between the end of the copy and the truncate.
        let Ok(live) = std::fs::OpenOptions::new().write(true).open(&self.path) else { return };
        let rotated = self.path.with_extension("log.1");
        if copy_shared(&self.path, &rotated).is_err() {
            return;
        }
        let _ = live.set_len(0);
        // Appends since our read are in the copy: take them from there.
        let copied = std::fs::metadata(&rotated).map_or(self.pos, |m| m.len());
        self.read_from(&rotated, copied, &mut emit);
        self.pos = 0;
        self.flush_partial(&mut emit);
    }

    fn read_from(&mut self, path: &Path, len: u64, emit: &mut impl FnMut(&str)) {
        use std::io::{Read, Seek};
        if len <= self.pos {
            return;
        }
        let Ok(mut f) = std::fs::File::open(path) else { return };
        if f.seek(std::io::SeekFrom::Start(self.pos)).is_err() {
            return;
        }
        while self.pos < len {
            let mut buf = Vec::new();
            match (&mut f).take((len - self.pos).min(TAIL_READ_MAX)).read_to_end(&mut buf) {
                Ok(0) | Err(_) => return,
                Ok(n) => self.pos += n as u64,
            }
            self.partial.extend_from_slice(&buf);
            let mut start = 0;
            while let Some(i) = self.partial[start..].iter().position(|b| *b == b'\n') {
                emit_line(&self.partial[start..start + i], emit);
                start += i + 1;
            }
            self.partial.drain(..start);
            // A runaway "line" (or a hole of NULs) goes out in bounded pieces, never as one huge entry.
            while self.partial.len() >= TAIL_LINE_MAX {
                emit_line(&self.partial[..TAIL_LINE_MAX], emit);
                self.partial.drain(..TAIL_LINE_MAX);
            }
        }
    }

    fn flush_partial(&mut self, emit: &mut impl FnMut(&str)) {
        let rest = std::mem::take(&mut self.partial);
        for piece in rest.chunks(TAIL_LINE_MAX) {
            emit_line(piece, emit);
        }
    }
}

/// `std::fs::copy` (CopyFileEx) refuses a source another process has open for writing, which the console log
/// always is; std's own open shares read, write and delete.
fn copy_shared(from: &Path, to: &Path) -> std::io::Result<u64> {
    let mut src = std::fs::File::open(from)?;
    let mut dst = std::fs::File::create(to)?;
    std::io::copy(&mut src, &mut dst)
}

fn emit_line(bytes: &[u8], emit: &mut impl FnMut(&str)) {
    let mut line = String::from_utf8_lossy(bytes);
    if line.contains('\0') {
        // A hole of NULs (a writer behind the end after a rotation) carries nothing worth logging.
        line = line.replace('\0', "").into();
    }
    let line = line.trim_end();
    if !line.trim().is_empty() {
        emit(line);
    }
}

async fn relay_session(http: &reqwest::Client, cfg: &Arc<AgentConfig>, shared: &Arc<Shared>) -> Result<()> {
    let ws_url = format!(
        "{}/connect",
        cfg.hub_url.trim_end_matches('/').replacen("https://", "wss://", 1).replacen("http://", "ws://", 1)
    );
    let mut request = ws_url.into_client_request()?;
    request
        .headers_mut()
        .insert("authorization", format!("Bearer {}", cfg.runner_token).parse()?);
    request.headers_mut().insert(proto::VERSION_HEADER, update::VERSION.parse()?);
    request.headers_mut().insert(proto::CAPS_HEADER, proto::STREAM_UPLOAD.parse()?);
    let ws_cfg = WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE)).max_frame_size(Some(MAX_MESSAGE));
    let (socket, _) = tokio_tungstenite::connect_async_with_config(request, Some(ws_cfg), false)
        .await
        .context("connecting to hub")?;
    shared.hub_online.store(true, Ordering::Relaxed);
    shared.log(format!("connected to hub {}", cfg.hub_url));

    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let mut ping = tokio::time::interval(Duration::from_secs(30));
    // Set by the hub's caps frame (its first frame); an old hub never sends one, so everything stays inline.
    let mut stream_upload = false;
    loop {
        tokio::select! {
            Some(text) = rx.recv() => sink.send(Message::Text(text.into())).await?,
            _ = ping.tick() => sink.send(Message::Ping(Default::default())).await?,
            msg = stream.next() => match msg {
                Some(Ok(Message::Text(text))) => {
                    match proto::control_type(&text).as_deref() {
                        Some(proto::UPDATE_AVAILABLE) => {
                            if cfg.auto_update {
                                shared.log("hub: update available, checking");
                                shared.update_nudge.notify_one();
                            } else {
                                shared.log("hub: update available (auto_update is off)");
                            }
                            continue;
                        }
                        Some(proto::CAPS) => {
                            let caps: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
                            stream_upload = caps[proto::STREAM_UPLOAD] == true;
                            continue;
                        }
                        Some(other) => { shared.log(format!("ignoring unknown hub frame {other:?}")); continue }
                        None => {}
                    }
                    let req: RelayRequest = match serde_json::from_str(&text) {
                        Ok(r) => r,
                        Err(e) => { shared.log(format!("bad frame from hub: {e}")); continue }
                    };
                    let (http, cfg, tx, shared) = (http.clone(), cfg.clone(), tx.clone(), shared.clone());
                    tokio::spawn(async move {
                        match forward(&http, &cfg, req, stream_upload).await {
                            Forwarded::Inline(resp) => {
                                let _ = tx.send(serde_json::to_string(&resp).expect("frame serializes"));
                            }
                            Forwarded::Stream(head, body) => {
                                let id = head.id;
                                let _ = tx.send(serde_json::to_string(&head).expect("frame serializes"));
                                if let Err(e) = upload_body(&http, &cfg, id, body).await {
                                    shared.log(format!("streamed response {id} not delivered: {e:#}"));
                                }
                            }
                        }
                    });
                }
                Some(Ok(Message::Close(_))) | None => return Ok(()),
                Some(Err(e)) => return Err(e.into()),
                Some(Ok(_)) => {}
            },
        }
    }
}

enum Forwarded {
    /// v1: the whole body, base64, in the WebSocket frame.
    Inline(RelayResponse),
    /// A `stream: true` head frame; the console's body follows via `POST {hub}/resp/{id}`.
    Stream(RelayResponse, reqwest::Response),
}

/// Large (or unknown-length) bodies are streamed when the hub offered it, so they never queue up the WebSocket.
fn should_stream(hub_streams: bool, method: &reqwest::Method, content_length: Option<u64>) -> bool {
    hub_streams && method != reqwest::Method::HEAD && content_length.is_none_or(|n| n > proto::STREAM_THRESHOLD)
}

async fn forward(http: &reqwest::Client, cfg: &AgentConfig, req: RelayRequest, hub_streams: bool) -> Forwarded {
    let fail = |status: u16, msg: String| {
        Forwarded::Inline(RelayResponse {
            id: req.id,
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: proto::encode(serde_json::json!({ "error": msg }).to_string().as_bytes()),
            stream: false,
        })
    };
    let Ok(method) = req.method.parse::<reqwest::Method>() else {
        return fail(400, format!("bad method {}", req.method));
    };
    let streams = |len: Option<u64>| should_stream(hub_streams, &method, len);
    let mut builder = http.request(method.clone(), format!("{}{}", cfg.console_url, req.path));
    for (name, value) in &req.headers {
        if REQUEST_HEADERS.contains(&name.as_str()) {
            builder = builder.header(name, value);
        }
    }
    if let Some(token) = cfg.console_token() {
        builder = builder.header(TOKEN_HEADER, token);
    }
    let resp = match builder.body(proto::decode(&req.body)).send().await {
        Ok(r) => r,
        Err(e) => return fail(502, format!("console unreachable: {e}")),
    };
    let status = resp.status().as_u16();
    let mut headers: Vec<(String, String)> = resp
        .headers()
        .iter()
        .filter(|(n, _)| RESPONSE_HEADERS.contains(&n.as_str()))
        .filter_map(|(n, v)| Some((n.to_string(), v.to_str().ok()?.to_owned())))
        .collect();
    let length = resp.content_length();
    if streams(length) {
        if let Some(n) = length {
            headers.push(("content-length".into(), n.to_string()));
        }
        return Forwarded::Stream(RelayResponse { id: req.id, status, headers, body: String::new(), stream: true }, resp);
    }
    match resp.bytes().await {
        Ok(body) => Forwarded::Inline(RelayResponse { id: req.id, status, headers, body: proto::encode(&body), stream: false }),
        Err(e) => fail(502, format!("console body read failed: {e}")),
    }
}

/// Streams the console's body to the hub chunk by chunk (never buffered). If the hub's client goes away the hub
/// ends this upload, the POST fails, and dropping `body` closes the console response.
async fn upload_body(http: &reqwest::Client, cfg: &AgentConfig, id: u64, body: reqwest::Response) -> Result<()> {
    http.post(format!("{}/resp/{id}", cfg.hub_url.trim_end_matches('/')))
        .bearer_auth(&cfg.runner_token)
        .body(reqwest::Body::wrap_stream(body.bytes_stream()))
        .send()
        .await
        .context("uploading to hub")?
        .error_for_status()
        .context("hub refused the upload")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_listeners_on_port_any_locale() {
        let out = "\
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1100
  TCP    0.0.0.0:8765           0.0.0.0:0              ABHOEREN        4242
  TCP    127.0.0.1:8765         127.0.0.1:51000        ESTABLISHED     4242
  TCP    127.0.0.1:51000        127.0.0.1:8765         ESTABLISHED     777
  TCP    0.0.0.0:18765          0.0.0.0:0              LISTENING       999
  TCP    [::]:8765              [::]:0                 LISTENING       4242
  TCP    [::]:8765              [::]:0                 LISTENING       4343
  UDP    0.0.0.0:8765           *:*                                    555
";
        assert_eq!(listening_pids(out, 8765), vec![4242, 4343]);
        assert!(listening_pids(out, 9999).is_empty());
        assert!(listening_pids("", 8765).is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn live_netstat_finds_our_listener() {
        let l = std::net::TcpListener::bind("0.0.0.0:0").unwrap();
        let port = l.local_addr().unwrap().port();
        assert_eq!(listening_pids(&netstat(), port), vec![std::process::id()]);
        drop(l);
    }

    #[test]
    fn streams_only_large_or_unknown_bodies_on_a_capable_hub() {
        let get = reqwest::Method::GET;
        assert!(should_stream(true, &get, None));
        assert!(should_stream(true, &get, Some(proto::STREAM_THRESHOLD + 1)));
        assert!(!should_stream(true, &get, Some(proto::STREAM_THRESHOLD)));
        assert!(!should_stream(false, &get, None));
        assert!(!should_stream(true, &reqwest::Method::HEAD, None));
    }

    #[test]
    fn log_file_timestamps_rotates_and_redacts() {
        let dir = std::env::temp_dir().join(format!("bench-runner-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(LOG_FILE);
        let shared = Shared::new();
        shared.set_log_file(path.clone());
        shared.log("[console]   Token : supersecret");
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("Token : <redacted>") && !text.contains("supersecret"));
        assert!(text.starts_with("20") && text.as_bytes()[10] == b'T' && text[..20].ends_with('Z'), "{text}");
        // In memory (the window) the line is unchanged.
        assert!(shared.log_lines()[0].contains("supersecret"));

        std::fs::write(&path, vec![b'x'; LOG_MAX_BYTES as usize + 1]).unwrap();
        shared.log("after rotation");
        assert!(std::fs::metadata(path.with_extension("log.1")).unwrap().len() > LOG_MAX_BYTES);
        assert!(std::fs::read_to_string(&path).unwrap().ends_with("after rotation\n"));

        // An unwritable log path never panics.
        shared.set_log_file(dir.join("missing-dir").join("x.log"));
        shared.log("still fine");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bench-runner-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn console_tail_starts_at_the_end_and_splits_lines() {
        let dir = temp_dir("tail-basic");
        let path = dir.join(CONSOLE_LOG);
        std::fs::write(&path, "from an earlier agent\n").unwrap();
        let mut tail = ConsoleTail::from_end(path.clone(), 1 << 20);
        let mut got = Vec::new();
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        write!(f, "one\r\n\n   \ntwo\nthr").unwrap();
        tail.poll(|l| got.push(l.to_owned()));
        assert_eq!(got, ["one", "two"]);
        write!(f, "ee\n").unwrap();
        tail.poll(|l| got.push(l.to_owned()));
        assert_eq!(got, ["one", "two", "three"]);
        // Truncated by someone else: read from the start again.
        drop(f);
        std::fs::write(&path, "after truncate\n").unwrap();
        tail.poll(|l| got.push(l.to_owned()));
        assert_eq!(got.last().unwrap(), "after truncate");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The 19:15 crash came during a flood of console lines right after a log rotation: a writer appending as fast
    /// as it can (like the console, through its own append handle) across many rotations of both the console log
    /// and the agent log must lose nothing the tail could see, keep order, and keep both files bounded.
    #[test]
    fn line_flood_across_rotations_keeps_order_and_bounds() {
        const LINES: u64 = 200_000;
        let dir = temp_dir("tail-flood");
        let path = dir.join(CONSOLE_LOG);
        let max = 256 << 10;
        let mut tail = ConsoleTail::from_end(path.clone(), max);
        let mut agent_log = LogFile::new(dir.join(LOG_FILE));
        // Keep the writer concurrent with each poll, but don't let a slow CI reader
        // see all 200k lines in one rotation. Require progress between flood phases.
        let (rotated, progress) = std::sync::mpsc::channel();
        let writer = {
            let path = path.clone();
            std::thread::spawn(move || {
                let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path).unwrap();
                for i in 0..LINES {
                    if i > 0 && i % 50_000 == 0 {
                        progress.recv_timeout(Duration::from_secs(30)).expect("console log did not rotate");
                    }
                    f.write_all(format!("INFO glTF export line {i:08} xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n").as_bytes()).unwrap();
                    if i % 100 == 0 {
                        // Bursts, so the flood spans many polls (and so many rotations) like a real export.
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
            })
        };
        let mut seen: Vec<u64> = Vec::new();
        let mut rotations = 0;
        loop {
            let done = writer.is_finished();
            let before = seen.len();
            tail.poll(|l| {
                // What Shared::log does with each tailed line, minus the echo to the test's stderr.
                agent_log.append(&format!("[console] {l}"));
                if let Some(n) = l.split_whitespace().nth(4).and_then(|n| n.parse().ok()) {
                    seen.push(n);
                }
            });
            // A poll that read lines and ended back at 0 rotated.
            if tail.pos == 0 && seen.len() > before {
                rotations += 1;
                let _ = rotated.send(());
            }
            if done && std::fs::metadata(&path).map_or(0, |m| m.len()) == tail.pos {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        writer.join().unwrap();
        assert!(rotations >= 3, "only {rotations} console log rotations");
        assert!(seen.windows(2).all(|w| w[0] < w[1]), "lines out of order or repeated");
        // Only appends that land between a rotation's copy and its truncate can be missed.
        let lost = LINES - seen.len() as u64;
        assert!(lost < LINES / 100, "lost {lost} of {LINES} lines");
        assert!(std::fs::metadata(&path).unwrap().len() <= max);
        assert!(std::fs::metadata(dir.join(LOG_FILE)).unwrap().len() <= LOG_MAX_BYTES + 4096);
        assert!(dir.join(LOG_FILE).with_extension("log.1").exists(), "agent log never rotated");
        println!("{} of {LINES} lines, {rotations} rotations", seen.len());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lan_tls_port_comes_from_saved_settings() {
        let dir = temp_dir("tls-port");
        let mut cfg = AgentConfig {
            hub_url: String::new(),
            runner_token: String::new(),
            console_url: default_console_url(),
            console_token: None,
            runner_dir: Some(dir.clone()),
            auto_update: false,
        };
        assert_eq!(cfg.lan_tls_port(), LAN_TLS_PORT);
        std::fs::create_dir_all(dir.join(".runner")).unwrap();
        std::fs::write(dir.join(".runner").join("settings.json"), r#"{"runner_token":" t ","tls_port":18767}"#).unwrap();
        assert_eq!(cfg.lan_tls_port(), 18767);
        assert_eq!(cfg.console_token().as_deref(), Some("t"));
        cfg.runner_dir = None;
        assert_eq!(cfg.lan_tls_port(), LAN_TLS_PORT);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn evidence(fails: u32) -> AdoptEvidence {
        AdoptEvidence { fails, all_slow: true, port_held: true, blender: false, queue_busy: false, failing_for: Duration::from_secs(u64::from(fails) * 15) }
    }

    /// 2026-11-29 j598: three slow health replies from a console mid-eval were enough to rerun the setup script,
    /// which reinstalled the MCP runtime under the live eval. A busy console is never given up for slowness.
    #[test]
    fn a_busy_console_is_never_given_up_while_its_process_lives() {
        let many = 10_000;
        assert!(adopt_verdict(&AdoptEvidence { blender: true, all_slow: false, ..evidence(many) }).is_none());
        assert!(adopt_verdict(&AdoptEvidence { queue_busy: true, failing_for: Duration::from_secs(20 * 60), ..evidence(many) }).is_none());
        // The queue-only grace ends; Blender keeps it forever.
        assert!(adopt_verdict(&AdoptEvidence { queue_busy: true, failing_for: ADOPT_BUSY_MAX, ..evidence(many) }).is_some());
        assert!(adopt_verdict(&AdoptEvidence { blender: true, failing_for: ADOPT_BUSY_MAX * 10, ..evidence(many) }).is_none());
    }

    #[test]
    fn an_idle_console_is_given_up_sooner_for_errors_than_for_timeouts() {
        assert!(adopt_verdict(&evidence(ADOPT_MAX_FAILS)).is_none(), "three timeouts while idle are not enough");
        assert!(adopt_verdict(&evidence(ADOPT_SLOW_FAILS - 1)).is_none());
        let why = adopt_verdict(&evidence(ADOPT_SLOW_FAILS)).unwrap();
        assert!(why.contains("timed out"), "{why}");
        assert!(adopt_verdict(&AdoptEvidence { all_slow: false, ..evidence(ADOPT_MAX_FAILS - 1) }).is_none());
        assert!(adopt_verdict(&AdoptEvidence { all_slow: false, ..evidence(ADOPT_MAX_FAILS) }).is_some());
    }

    #[test]
    fn a_console_whose_process_is_gone_is_replaced_even_mid_eval() {
        let gone = AdoptEvidence { port_held: false, blender: true, queue_busy: true, all_slow: false, ..evidence(1) };
        assert!(adopt_verdict(&gone).is_none(), "one refused check is not proof yet");
        let why = adopt_verdict(&AdoptEvidence { fails: ADOPT_GONE_FAILS, ..gone }).unwrap();
        assert!(why.contains("nothing listens"), "{why}");
    }

    #[test]
    fn tasklist_rows_match_by_quoted_image_name_only() {
        let rows = "\"Blender.exe\",\"4242\",\"Console\",\"1\",\"812.004 K\"\r\n";
        assert!(tasklist_has(rows, "blender.exe"));
        assert!(!tasklist_has(rows, "blender-launcher.exe"));
        assert!(!tasklist_has("INFO: Es werden keine Aufgaben mit den angegebenen Kriterien ausgeführt.\r\n", "blender.exe"));
        assert!(!tasklist_has("INFO: No tasks are running which match the specified criteria. blender.exe\r\n", "blender.exe"));
    }

    #[cfg(windows)]
    #[test]
    fn live_tasklist_sees_this_test_process() {
        let me = std::env::current_exe().unwrap();
        assert!(process_running(me.file_name().unwrap().to_str().unwrap()));
        assert!(!process_running("bench-runner-no-such-process.exe"));
    }

    #[test]
    fn never_kills_its_own_process() {
        kill_tree(std::process::id());
    }

    /// A child writing at a stale offset after a rotation leaves a hole of NULs; a writer can also emit a huge
    /// line with no newline. Neither may reach the log as one giant entry, and NULs never reach it at all.
    #[test]
    fn nul_holes_and_runaway_lines_come_out_bounded() {
        let dir = temp_dir("tail-hole");
        let path = dir.join(CONSOLE_LOG);
        std::fs::write(&path, "").unwrap();
        let mut tail = ConsoleTail::from_end(path.clone(), 64 << 20);
        let mut data = vec![0u8; 3 << 20];
        data.extend_from_slice(b"after the hole\n");
        data.extend(std::iter::repeat_n(b'y', 200 << 10));
        std::fs::write(&path, &data).unwrap();
        let mut got = Vec::new();
        tail.poll(|l| got.push(l.to_owned()));
        tail.flush_partial(&mut |l: &str| got.push(l.to_owned()));
        assert!(got.iter().all(|l| l.len() <= TAIL_LINE_MAX && !l.contains('\0')), "{:?}", got.iter().map(String::len).collect::<Vec<_>>());
        assert!(got.iter().any(|l| l == "after the hole"));
        assert_eq!(got.iter().filter(|l| l.starts_with('y')).map(String::len).sum::<usize>(), 200 << 10);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Something holding the log without delete sharing makes rotation fail; the writer then keeps logging and
    /// waits before trying again, instead of attempting a rename on every line.
    #[cfg(windows)]
    #[test]
    fn failed_log_rotation_backs_off() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("rotate-backoff");
        let path = dir.join(LOG_FILE);
        std::fs::write(&path, vec![b'x'; LOG_MAX_BYTES as usize + 1]).unwrap();
        // Read + write sharing only: renaming the file is refused while this is open.
        let blocker = std::fs::OpenOptions::new().read(true).share_mode(0x1 | 0x2).open(&path).unwrap();
        let mut log = LogFile::new(path.clone());
        log.append("one");
        let retry_at = log.rotate_after.expect("rotation should have failed and been deferred");
        log.append("two");
        assert_eq!(log.rotate_after, Some(retry_at), "retried before the back-off ran out");
        assert!(!path.with_extension("log.1").exists());
        drop(blocker);
        log.rotate_after = Some(Instant::now());
        log.append("three");
        assert!(log.rotate_after.is_none());
        assert!(path.with_extension("log.1").exists());
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.ends_with("three\n"), "{text}");
        let old = std::fs::read_to_string(path.with_extension("log.1")).unwrap();
        assert!(old.contains(" one\n") && old.contains(" two\n"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
