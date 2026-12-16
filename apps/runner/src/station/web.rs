// User intent: the dev PC's site on production builds that never goes down for a rebuild: build into the idle
// slot, start its server beside the live one, and switch the proxy only once it answers; a failed build or a
// server that won't start leaves the old one serving (station mode, 2026-11-29).
use super::proxy::Proxy;
use crate::agent::{kill_tree, listening_pids, netstat, Shared};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::mpsc;

/// Next reads its dist dir from this (apps/web/next.config.mjs), so two builds can sit side by side.
pub const DIST_ENV: &str = "BENCH_NEXT_DIST_DIR";
/// Written into a slot after a good build: the commit it was built from.
const BUILD_INFO: &str = "station-build.json";
const STATE_FILE: &str = "state.json";
pub const BUILD_LOG: &str = "build.log";
/// A server log past this is started afresh.
const SERVER_LOG_MAX: u64 = 4 << 20;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// Builds run below normal priority so the PC stays responsive while the user works.
#[cfg(windows)]
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Slot {
    A,
    B,
}

impl Slot {
    pub fn other(self) -> Self {
        match self {
            Self::A => Self::B,
            Self::B => Self::A,
        }
    }
    pub fn dist_dir(self) -> &'static str {
        match self {
            Self::A => ".next-station-a",
            Self::B => ".next-station-b",
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::A => "a",
            Self::B => "b",
        }
    }
}

/// How to build and serve the site. Production: node + next in apps/web; tests: fake processes.
#[derive(Debug, Clone)]
pub struct SiteSpec {
    /// apps/web: builds and servers run here, slots are its subfolders.
    pub cwd: PathBuf,
    pub build: (PathBuf, Vec<String>),
    /// "{port}" in the args becomes the server's loopback port.
    pub serve: (PathBuf, Vec<String>),
    pub env: Vec<(String, String)>,
    /// Any HTTP answer here means the server is up.
    pub ready_path: String,
    /// Fetched once before the swap so the first real request doesn't pay for module loading.
    pub warm_paths: Vec<String>,
    /// state.json, build.log, site-<slot>.log.
    pub state_dir: PathBuf,
    /// The git checkout whose HEAD the build is compared with.
    pub checkout: PathBuf,
    pub retire_grace: Duration,
    pub ready_timeout: Duration,
    pub tick: Duration,
    pub head_every: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Live {
    pub slot: Slot,
    pub port: u16,
    pub pid: u32,
    pub head: Option<String>,
    /// Unix seconds.
    pub built_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct State {
    live: Option<Live>,
    /// Servers starting or retiring (pid, port): a station that dies mid-swap leaves them to the next one to stop.
    #[serde(default)]
    others: Vec<(u32, u16)>,
}

/// How long a retiring server is kept for requests still streaming from it.
const INFLIGHT_WAIT: Duration = Duration::from_secs(120);
/// How long a retiring server is kept while a runner publish runs on it (publish-runner.ps1 times out before this).
const PUBLISH_WAIT: Duration = Duration::from_secs(90 * 60);
const PUBLISH_CHECK_EVERY: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BuildInfo {
    head: Option<String>,
    built_at: u64,
}

#[derive(Debug, Clone)]
pub struct BuildOutcome {
    pub ok: bool,
    pub slot: Slot,
    pub head: Option<String>,
    pub took: Duration,
    /// Unix seconds.
    pub finished: u64,
    pub message: String,
}

/// What the window shows. A snapshot; never blocks on the supervisor.
#[derive(Debug, Clone, Default)]
pub struct SiteView {
    pub enabled: bool,
    pub live: Option<Live>,
    /// "serving", "building", "starting the new build", "stopped", ...
    pub phase: String,
    pub building: Option<(Slot, Option<String>, Instant)>,
    pub last_build: Option<BuildOutcome>,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub builds_started: u32,
    /// A new server is starting (between a finished build or restart and the swap).
    pub starting: bool,
    /// Previous servers not stopped yet (grace, requests still streaming, or a runner publish running on them).
    pub retiring: usize,
    /// A runner publish runs on a retiring server; publish calls still go there.
    pub publish_held: bool,
}

impl SiteView {
    /// (live build's commit, checkout's commit) when the checkout moved since the live build and nothing builds.
    pub fn rebuild_suggested(&self) -> Option<(String, String)> {
        rebuild_suggested(self.live.as_ref().and_then(|l| l.head.as_deref()), self.head.as_deref(), self.building.is_some())
    }
}

pub(crate) fn rebuild_suggested(live: Option<&str>, head: Option<&str>, building: bool) -> Option<(String, String)> {
    match (live, head) {
        (Some(l), Some(h)) if l != h && !building => Some((l.to_owned(), h.to_owned())),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SiteCmd {
    Rebuild,
    /// Start a fresh server from the live build and swap to it (no downtime).
    Restart,
    Stop,
    Start,
}

pub struct Site {
    spec: SiteSpec,
    proxy: Arc<Proxy>,
    log: Arc<Shared>,
    view: Mutex<SiteView>,
    tx: mpsc::UnboundedSender<SiteCmd>,
    rx: Mutex<Option<mpsc::UnboundedReceiver<SiteCmd>>>,
    /// Every process this site started or adopted (live, starting, retiring, building), for Quit.
    pids: Arc<Mutex<Vec<u32>>>,
    /// Starting and retiring servers (pid, port), kept in state.json next to the live one.
    others: Mutex<Vec<(u32, u16)>>,
}

struct Server {
    live: Live,
    /// None for a server adopted from an earlier station process.
    child: Option<tokio::process::Child>,
    /// Ticks in a row an adopted server's pid was not on its port.
    missing: u32,
}

struct Retiring {
    slot: Slot,
    pid: u32,
    port: u16,
    child: Option<tokio::process::Child>,
    /// Not before this (the grace period).
    at: Instant,
    /// Requests still streaming from it are waited for until this.
    inflight_until: Instant,
    /// A runner publish runs in this server: it is kept (and gets the publish calls) until that ends.
    publish: bool,
    publish_until: Instant,
    next_check: Instant,
}

type BuildTask = tokio::task::JoinHandle<BuildOutcome>;

impl Site {
    pub fn new(spec: SiteSpec, proxy: Arc<Proxy>, log: Arc<Shared>) -> Arc<Self> {
        let (tx, rx) = mpsc::unbounded_channel();
        let view = SiteView { enabled: true, phase: "starting".into(), ..Default::default() };
        Arc::new(Self { spec, proxy, log, view: Mutex::new(view), tx, rx: Mutex::new(Some(rx)), pids: Arc::default(), others: Mutex::default() })
    }

    pub fn send(&self, cmd: SiteCmd) {
        let _ = self.tx.send(cmd);
    }

    pub fn view(&self) -> SiteView {
        self.view.lock().unwrap().clone()
    }

    pub fn building(&self) -> bool {
        self.view.lock().unwrap().building.is_some()
    }

    /// Nothing in flight that a restart of the station would lose or orphan: no build, no server starting, no
    /// previous server still waiting to be stopped.
    pub fn idle(&self) -> bool {
        let v = self.view.lock().unwrap();
        v.building.is_none() && !v.starting && v.retiring == 0
    }

    pub fn spec(&self) -> &SiteSpec {
        &self.spec
    }

    /// Kills every site process (the station is quitting).
    pub fn kill_all(&self) {
        for pid in self.pids.lock().unwrap().drain(..) {
            kill_tree(pid);
        }
        self.proxy.set_down("the station stopped");
    }

    fn track(&self, pid: u32) {
        self.pids.lock().unwrap().push(pid);
    }

    fn untrack(&self, pid: u32) {
        self.pids.lock().unwrap().retain(|p| *p != pid);
    }

    fn phase(&self, phase: impl Into<String>) {
        self.view.lock().unwrap().phase = phase.into();
    }

    fn set_live(&self, live: Option<&Server>) {
        self.view.lock().unwrap().live = live.map(|s| s.live.clone());
        self.save_state();
    }

    fn save_state(&self) {
        let live = self.view.lock().unwrap().live.clone();
        let others = self.others.lock().unwrap().clone();
        let text = serde_json::to_string_pretty(&State { live, others }).unwrap_or_default();
        let _ = std::fs::create_dir_all(&self.spec.state_dir);
        let _ = std::fs::write(self.spec.state_dir.join(STATE_FILE), text);
    }

    fn add_other(&self, pid: u32, port: u16) {
        self.others.lock().unwrap().push((pid, port));
        self.save_state();
    }

    fn remove_other(&self, pid: u32) {
        self.others.lock().unwrap().retain(|(p, _)| *p != pid);
        self.save_state();
    }

    pub fn server_log(&self, slot: Slot) -> PathBuf {
        self.spec.state_dir.join(format!("site-{}.log", slot.name()))
    }

    fn slot_info(&self, slot: Slot) -> Option<BuildInfo> {
        let dir = self.spec.cwd.join(slot.dist_dir());
        if !dir.join("BUILD_ID").exists() {
            return None;
        }
        let info = std::fs::read(dir.join(BUILD_INFO)).ok().and_then(|b| serde_json::from_slice(&b).ok());
        Some(info.unwrap_or(BuildInfo { head: None, built_at: 0 }))
    }

    /// Runs forever: adopt or start the site, then follow commands, builds and the live server's health.
    pub async fn run(self: Arc<Self>) {
        let Some(mut rx) = self.rx.lock().unwrap().take() else { return };
        let _ = std::fs::create_dir_all(&self.spec.state_dir);
        tokio::spawn(self.clone().watch_head());
        let mut live = self.adopt_recorded().await;
        if let Some(server) = &live {
            self.proxy.set_upstream(server.live.port);
            self.phase("serving");
        }
        let mut retiring: Vec<Retiring> = Vec::new();
        let mut build: Option<BuildTask> = None;
        let mut retry_at: Option<Instant> = None;
        let mut tick = tokio::time::interval(self.spec.tick);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut ticks = 0u64;
        loop {
            let finished = tokio::select! {
                cmd = rx.recv() => {
                    let Some(cmd) = cmd else { return };
                    if cmd == SiteCmd::Start {
                        retry_at = None;
                    }
                    self.command(cmd, &mut live, &mut retiring, &mut build).await;
                    None
                }
                outcome = async { match build.as_mut() { Some(b) => b.await.ok(), None => std::future::pending().await } } => {
                    build = None;
                    Some(outcome)
                }
                _ = tick.tick() => None,
            };
            if let Some(outcome) = finished {
                self.build_finished(outcome, &mut live, &mut retiring).await;
                if live.is_none() {
                    // Nothing serves and the build didn't help: don't build in a loop; wait, or for Rebuild.
                    retry_at = Some(Instant::now() + Duration::from_secs(300));
                }
            }
            ticks += 1;
            self.retire_due(&mut retiring, false).await;
            if let Some(server) = live.as_mut() {
                if let Some(why) = self.gone(server, ticks).await {
                    self.log.log(format!("site server on :{} (slot {}) {why}; starting it again", server.live.port, server.live.slot.name()));
                    let old = live.take().unwrap();
                    self.untrack(old.live.pid);
                    self.proxy.set_down("restarting after the site server stopped");
                    self.set_live(None);
                    match self.bring_up(old.live.slot).await {
                        Ok(server) => live = Some(self.swap(server, None, &mut retiring).await),
                        Err(e) => {
                            self.log.log(format!("could not restart the site server: {e}"));
                            retry_at = Some(Instant::now() + Duration::from_secs(30));
                        }
                    }
                }
            }
            let enabled = self.view.lock().unwrap().enabled;
            if enabled && live.is_none() && build.is_none() && retry_at.is_none_or(|t| Instant::now() >= t) {
                retry_at = None;
                // No server: start the newest slot that has a build, else build one.
                let mut slots: Vec<(Slot, BuildInfo)> = [Slot::A, Slot::B].into_iter().filter_map(|s| Some((s, self.slot_info(s)?))).collect();
                slots.sort_by_key(|(_, info)| std::cmp::Reverse(info.built_at));
                match slots.first() {
                    Some((slot, _)) => match self.bring_up(*slot).await {
                        Ok(server) => live = Some(self.swap(server, None, &mut retiring).await),
                        Err(e) => {
                            self.log.log(format!("the build in slot {} did not start ({e}); building again", slot.name()));
                            self.retire_due(&mut retiring, true).await;
                            build = Some(self.start_build(slot.other()));
                        }
                    },
                    None => build = Some(self.start_build(Slot::A)),
                }
            }
        }
    }

    async fn command(&self, cmd: SiteCmd, live: &mut Option<Server>, retiring: &mut Vec<Retiring>, build: &mut Option<BuildTask>) {
        match cmd {
            SiteCmd::Rebuild if build.is_some() => self.log.log("a build is already running"),
            SiteCmd::Rebuild if !self.view.lock().unwrap().enabled => self.log.log("the site is stopped; start it before rebuilding"),
            SiteCmd::Rebuild => {
                let slot = live.as_ref().map_or(Slot::A, |s| s.live.slot.other());
                if retiring.iter().any(|r| r.slot == slot && r.publish) {
                    self.log.log(format!("a runner publish still runs in the previous server (slot {}); rebuild once it has finished", slot.name()));
                    return;
                }
                // Nothing may still run from the slot that is about to be rebuilt.
                self.retire(retiring, |r| r.slot == slot).await;
                *build = Some(self.start_build(slot));
            }
            SiteCmd::Restart => {
                let Some(slot) = live.as_ref().map(|s| s.live.slot) else {
                    self.log.log("no site server to restart");
                    return;
                };
                self.log.log("restarting the site server");
                match self.bring_up(slot).await {
                    Ok(server) => {
                        let old = live.take();
                        *live = Some(self.swap(server, old, retiring).await);
                    }
                    Err(e) => self.log.log(format!("restart failed ({e}); the old server keeps serving")),
                }
            }
            SiteCmd::Stop => {
                self.view.lock().unwrap().enabled = false;
                if let Some(b) = build.take() {
                    b.abort();
                }
                self.kill_all();
                self.proxy.set_down("stopped from the station window");
                if let Some(server) = live.take() {
                    if let Some(mut c) = server.child {
                        let _ = c.wait().await;
                    }
                }
                for r in retiring.drain(..) {
                    self.proxy.unpin_publish(r.port);
                    if let Some(mut c) = r.child {
                        let _ = c.wait().await;
                    }
                }
                self.others.lock().unwrap().clear();
                self.set_live(None);
                let mut v = self.view.lock().unwrap();
                v.building = None;
                v.retiring = 0;
                v.publish_held = false;
                v.phase = "stopped".into();
                drop(v);
                self.log.log("site stopped");
            }
            SiteCmd::Start => {
                self.view.lock().unwrap().enabled = true;
                self.log.log("site starting");
            }
        }
    }

    /// A server from state.json that still listens on its port and answers is adopted; one that holds its port
    /// without answering is ours and stuck, so it is stopped.
    async fn adopt_recorded(&self) -> Option<Server> {
        let text = std::fs::read(self.spec.state_dir.join(STATE_FILE)).ok()?;
        let state = serde_json::from_slice::<State>(&text).ok()?;
        // A station that died mid-swap leaves a starting or retiring server: stop it, but only if that pid is still the
        // one on its port (a pid alone may have been reused).
        let table = netstat();
        for (pid, port) in &state.others {
            if listening_pids(&table, *port).contains(pid) {
                self.log.log(format!("stopping the site server an earlier station left starting or retiring (pid {pid} on :{port})"));
                kill_tree(*pid);
            }
        }
        self.save_state();
        let live = state.live?;
        if !listening_pids(&table, live.port).contains(&live.pid) {
            return None;
        }
        if answers_patiently(live.port, &self.spec.ready_path).await {
            self.log.log(format!("adopting the site server already serving slot {} on :{} (pid {})", live.slot.name(), live.port, live.pid));
            self.track(live.pid);
            self.view.lock().unwrap().live = Some(live.clone());
            // The cleanup above saved state.json without a live server; record the adopted one again, or a third
            // station would find nothing to adopt and orphan it.
            self.save_state();
            return Some(Server { live, child: None, missing: 0 });
        }
        self.log.log(format!("the recorded site server (pid {}) holds :{} without answering; stopping it", live.pid, live.port));
        kill_tree(live.pid);
        None
    }

    /// Why the live server is gone, or None while it runs.
    async fn gone(&self, server: &mut Server, ticks: u64) -> Option<String> {
        match server.child.as_mut() {
            Some(child) => match child.try_wait() {
                Ok(Some(status)) => Some(format!("exited ({status})")),
                Ok(None) => None,
                Err(e) => Some(format!("could not be checked ({e})")),
            },
            None => {
                // An adopted server isn't our child: check it holds its port (netstat is a process, so not every tick).
                if ticks % 5 != 0 {
                    return None;
                }
                if listening_pids(&netstat(), server.live.port).contains(&server.live.pid) {
                    server.missing = 0;
                    return None;
                }
                server.missing += 1;
                (server.missing >= 2).then(|| "is no longer on its port".to_owned())
            }
        }
    }

    /// Points the proxy at `new` and retires the previous server: stopped after the grace period, once no request
    /// to it is still streaming, and never while a runner publish runs in it (publish calls keep going there).
    async fn swap(&self, new: Server, old: Option<Server>, retiring: &mut Vec<Retiring>) -> Server {
        self.proxy.set_upstream(new.live.port);
        if let Some(old) = old {
            let now = Instant::now();
            let publish = publish_running(old.live.port).await == Some(true);
            if publish {
                self.proxy.pin_publish(old.live.port);
                self.log.log(format!("a runner publish runs in the previous server (pid {}); it keeps that server until it ends", old.live.pid));
            }
            self.others.lock().unwrap().push((old.live.pid, old.live.port));
            retiring.push(Retiring {
                slot: old.live.slot,
                pid: old.live.pid,
                port: old.live.port,
                child: old.child,
                at: now + self.spec.retire_grace,
                inflight_until: now + self.spec.retire_grace + INFLIGHT_WAIT,
                publish,
                publish_until: now + PUBLISH_WAIT,
                next_check: now + PUBLISH_CHECK_EVERY,
            });
            self.note_retiring(retiring);
        }
        self.set_live(Some(&new));
        self.phase("serving");
        self.log.log(format!(
            "site serving slot {} on :{} (pid {}, build {})",
            new.live.slot.name(),
            new.live.port,
            new.live.pid,
            short(new.live.head.as_deref())
        ));
        new
    }

    /// Stops the retiring servers that are done: past the grace period, nothing streaming from them (or waited
    /// long enough), and no runner publish running in them. `all` skips the waits, but never kills a publish.
    async fn retire_due(&self, retiring: &mut Vec<Retiring>, all: bool) {
        let now = Instant::now();
        for r in retiring.iter_mut().filter(|r| r.publish && now >= r.next_check) {
            r.next_check = now + PUBLISH_CHECK_EVERY;
            let running = publish_running(r.port).await;
            if running != Some(true) || now >= r.publish_until {
                r.publish = false;
                self.proxy.unpin_publish(r.port);
                self.log.log(match running {
                    Some(true) => format!("the runner publish in the previous server (pid {}) passed {} min; stopping that server anyway", r.pid, PUBLISH_WAIT.as_secs() / 60),
                    _ => format!("the runner publish in the previous server (pid {}) has ended", r.pid),
                });
            }
        }
        let proxy = self.proxy.clone();
        self.retire(retiring, move |r| !r.publish && (all || (now >= r.at && (proxy.inflight(r.port) == 0 || now >= r.inflight_until))))
            .await;
    }

    /// Stops the retiring servers `pick` chooses.
    async fn retire(&self, retiring: &mut Vec<Retiring>, pick: impl Fn(&Retiring) -> bool) {
        let (due, keep): (Vec<_>, Vec<_>) = retiring.drain(..).partition(|r| pick(r));
        *retiring = keep;
        for mut r in due {
            self.proxy.unpin_publish(r.port);
            kill_tree(r.pid);
            if let Some(c) = r.child.as_mut() {
                let _ = c.wait().await;
            }
            self.untrack(r.pid);
            self.remove_other(r.pid);
            self.log.log(format!("stopped the previous site server (slot {}, pid {})", r.slot.name(), r.pid));
        }
        self.note_retiring(retiring);
    }

    fn note_retiring(&self, retiring: &[Retiring]) {
        let mut v = self.view.lock().unwrap();
        v.retiring = retiring.len();
        v.publish_held = retiring.iter().any(|r| r.publish);
    }

    /// Starts a server from `slot` on a free loopback port and waits until it answers. While it runs the site is not
    /// idle, and the starting server is in state.json, so a station that dies meanwhile leaves nothing untracked.
    async fn bring_up(&self, slot: Slot) -> Result<Server, String> {
        self.view.lock().unwrap().starting = true;
        let result = self.bring_up_inner(slot).await;
        if let Ok(server) = &result {
            self.others.lock().unwrap().retain(|(p, _)| *p != server.live.pid);
        }
        self.view.lock().unwrap().starting = false;
        result
    }

    async fn bring_up_inner(&self, slot: Slot) -> Result<Server, String> {
        let info = self.slot_info(slot).ok_or_else(|| format!("slot {} has no build", slot.name()))?;
        self.phase(format!("starting slot {}", slot.name()));
        let port = free_port().map_err(|e| format!("no free port: {e}"))?;
        let log_path = self.server_log(slot);
        if std::fs::metadata(&log_path).is_ok_and(|m| m.len() > SERVER_LOG_MAX) {
            let _ = std::fs::remove_file(&log_path);
        }
        let (out, err) = log_files(&log_path, false).map_err(|e| format!("could not open {}: {e}", log_path.display()))?;
        let args: Vec<String> = self.spec.serve.1.iter().map(|a| a.replace("{port}", &port.to_string())).collect();
        let mut cmd = tokio::process::Command::new(&self.spec.serve.0);
        crate::env_path::apply_tokio(&mut cmd);
        cmd.args(&args)
            .current_dir(&self.spec.cwd)
            .envs(self.spec.env.iter().map(|(k, v)| (k, v)))
            .env(DIST_ENV, slot.dist_dir())
            .stdin(std::process::Stdio::null())
            .stdout(out)
            .stderr(err);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let mut child = cmd.spawn().map_err(|e| format!("could not start {}: {e}", self.spec.serve.0.display()))?;
        let pid = child.id().unwrap_or(0);
        self.track(pid);
        self.add_other(pid, port);
        let deadline = Instant::now() + self.spec.ready_timeout;
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                self.untrack(pid);
                self.remove_other(pid);
                return Err(format!("its server exited before answering ({status}); see {}", log_path.display()));
            }
            if answers(port, &self.spec.ready_path).await {
                break;
            }
            if Instant::now() >= deadline {
                kill_tree(pid);
                let _ = child.wait().await;
                self.untrack(pid);
                self.remove_other(pid);
                return Err(format!("its server did not answer within {} s", self.spec.ready_timeout.as_secs()));
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        for path in &self.spec.warm_paths {
            let _ = client().get(format!("http://127.0.0.1:{port}{path}")).timeout(Duration::from_secs(60)).send().await;
        }
        Ok(Server { live: Live { slot, port, pid, head: info.head, built_at: info.built_at }, child: Some(child), missing: 0 })
    }

    fn start_build(&self, slot: Slot) -> BuildTask {
        let spec = self.spec.clone();
        let log = self.log.clone();
        let head = git(&spec.checkout, &["rev-parse", "HEAD"]);
        {
            let mut v = self.view.lock().unwrap();
            v.building = Some((slot, head.clone(), Instant::now()));
            v.builds_started += 1;
            if v.live.is_none() {
                v.phase = "building (nothing to serve yet)".into();
            }
        }
        if self.proxy.upstream().is_none() {
            self.proxy.set_down("the first production build is running");
        }
        log.log(format!("building the site into slot {} at {}", slot.name(), short(head.as_deref())));
        let pids = self.pids.clone();
        tokio::spawn(async move { run_build(&spec, slot, head, &log, pids).await })
    }

    async fn build_finished(&self, outcome: Option<BuildOutcome>, live: &mut Option<Server>, retiring: &mut Vec<Retiring>) {
        let Some(mut outcome) = outcome else {
            self.view.lock().unwrap().building = None;
            return;
        };
        self.view.lock().unwrap().building = None;
        if outcome.ok {
            match self.bring_up(outcome.slot).await {
                Ok(server) => {
                    let old = live.take();
                    *live = Some(self.swap(server, old, retiring).await);
                }
                Err(e) => {
                    outcome.ok = false;
                    outcome.message = format!("the build finished but {e}; the old build keeps serving");
                    self.log.log(&outcome.message);
                    self.phase(if live.is_some() { "serving" } else { "no build serving" });
                }
            }
        } else {
            self.log.log(format!("{}{}", outcome.message, if live.is_some() { "; the old build keeps serving" } else { "" }));
            self.phase(if live.is_some() { "serving" } else { "build failed, nothing to serve" });
        }
        self.view.lock().unwrap().last_build = Some(outcome);
    }

    async fn watch_head(self: Arc<Self>) {
        loop {
            let (dir, head_every) = (self.spec.checkout.clone(), self.spec.head_every);
            let (head, branch) = tokio::task::spawn_blocking(move || (git(&dir, &["rev-parse", "HEAD"]), git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])))
                .await
                .unwrap_or((None, None));
            {
                let mut v = self.view.lock().unwrap();
                v.head = head;
                v.branch = branch;
            }
            tokio::time::sleep(head_every).await;
        }
    }
}

async fn run_build(spec: &SiteSpec, slot: Slot, head: Option<String>, log: &Shared, pids: Arc<Mutex<Vec<u32>>>) -> BuildOutcome {
    let started = Instant::now();
    let dist = spec.cwd.join(slot.dist_dir());
    // A build that dies half way must not leave the old BUILD_ID behind looking finished.
    let _ = std::fs::remove_file(dist.join("BUILD_ID"));
    let _ = std::fs::remove_file(dist.join(BUILD_INFO));
    let log_path = spec.state_dir.join(BUILD_LOG);
    let _ = std::fs::rename(&log_path, spec.state_dir.join("build.prev.log"));
    let fail = |message: String| BuildOutcome { ok: false, slot, head: head.clone(), took: started.elapsed(), finished: unix_now(), message };
    let (out, err) = match log_files(&log_path, true) {
        Ok(f) => f,
        Err(e) => return fail(format!("could not open {}: {e}", log_path.display())),
    };
    let mut cmd = tokio::process::Command::new(&spec.build.0);
    crate::env_path::apply_tokio(&mut cmd);
    cmd.args(&spec.build.1)
        .current_dir(&spec.cwd)
        .envs(spec.env.iter().map(|(k, v)| (k, v)))
        .env(DIST_ENV, slot.dist_dir())
        .stdin(std::process::Stdio::null())
        .stdout(out)
        .stderr(err)
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return fail(format!("could not start the build ({}): {e}", spec.build.0.display())),
    };
    let pid = child.id().unwrap_or(0);
    pids.lock().unwrap().push(pid);
    let status = child.wait().await;
    pids.lock().unwrap().retain(|p| *p != pid);
    let took = started.elapsed();
    match status {
        Ok(s) if s.success() && dist.join("BUILD_ID").exists() => {
            let info = BuildInfo { head: head.clone(), built_at: unix_now() };
            let _ = std::fs::write(dist.join(BUILD_INFO), serde_json::to_string(&info).unwrap_or_default());
            log.log(format!("build of {} into slot {} finished in {} s", short(head.as_deref()), slot.name(), took.as_secs()));
            BuildOutcome { ok: true, slot, head, took, finished: unix_now(), message: "build ok".into() }
        }
        Ok(s) => fail(format!("the build failed ({s}) after {} s; see {}", took.as_secs(), log_path.display())),
        Err(e) => fail(format!("the build could not be waited for: {e}")),
    }
}

fn log_files(path: &Path, truncate: bool) -> std::io::Result<(std::process::Stdio, std::process::Stdio)> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let file = std::fs::OpenOptions::new().create(true).write(true).append(!truncate).truncate(truncate).open(path)?;
    Ok((std::process::Stdio::from(file.try_clone()?), std::process::Stdio::from(file)))
}

fn client() -> reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().expect("http client"))
        .clone()
}

/// Whether a runner publish runs in the server on `port` (its GET /api/dev/runner-publish says running or
/// stopping); None when it doesn't say (no such route, an error, no answer).
async fn publish_running(port: u16) -> Option<bool> {
    let url = format!("http://127.0.0.1:{port}{}", super::proxy::PUBLISH_PATH);
    let resp = client().get(url).timeout(Duration::from_secs(20)).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: serde_json::Value = resp.json().await.ok()?;
    Some(matches!(v["state"].as_str(), Some("running" | "stopping")))
}

/// `answers`, for a server that may be busy: a few tries with a long timeout before calling it stuck.
async fn answers_patiently(port: u16, path: &str) -> bool {
    for attempt in 0..3 {
        if client().get(format!("http://127.0.0.1:{port}{path}")).timeout(Duration::from_secs(15)).send().await.is_ok() {
            return true;
        }
        if attempt < 2 {
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    }
    false
}

/// Any HTTP answer (even 404) counts: the server is up.
async fn answers(port: u16, path: &str) -> bool {
    client().get(format!("http://127.0.0.1:{port}{path}")).timeout(Duration::from_secs(5)).send().await.is_ok()
}

fn free_port() -> std::io::Result<u16> {
    Ok(std::net::TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

pub fn short(head: Option<&str>) -> String {
    head.map_or_else(|| "unknown commit".into(), |h| h.chars().take(8).collect())
}

/// One line of `git -C dir <args>` output, or None.
pub fn git(dir: &Path, args: &[&str]) -> Option<String> {
    git_output(dir, args).map(|t| t.trim().to_owned()).filter(|t| !t.is_empty())
}

/// All of `git -C dir <args>`'s output (trailing whitespace trimmed; empty is a success, e.g. a clean status), or
/// None when git fails.
pub fn git_output(dir: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(dir).args(args);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
    let out = cmd.output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim_end().to_owned())
}

/// The 12-character revision publish-runner.ps1 names a package by.
pub fn short_rev(rev: &str) -> String {
    rev.chars().take(12).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

    const CHILD_ENV: &str = "BENCH_STATION_FAKE_SITE";

    /// Child process: a fake `next build`. Fails when <cwd>/fail exists, else writes <dist>/BUILD_ID from
    /// <cwd>/version and counts itself in <cwd>/builds.
    #[test]
    #[ignore = "child process of the site tests"]
    fn fake_build() {
        if std::env::var_os(CHILD_ENV).is_none() {
            return;
        }
        let mut builds = std::fs::OpenOptions::new().create(true).append(true).open("builds").unwrap();
        writeln!(builds, "build").unwrap();
        std::thread::sleep(Duration::from_millis(300));
        if Path::new("fail").exists() {
            println!("fake build failed");
            std::process::exit(1);
        }
        let dist = PathBuf::from(std::env::var(DIST_ENV).unwrap());
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("BUILD_ID"), std::fs::read_to_string("version").unwrap()).unwrap();
    }

    /// Child process: a fake `next start`: answers every request with "build:<BUILD_ID>". A build called
    /// "broken" exits at once, like a server that can't start.
    #[test]
    #[ignore = "child process of the site tests"]
    fn fake_serve() {
        if std::env::var_os(CHILD_ENV).is_none() {
            return;
        }
        let port: u16 = std::env::args().last().unwrap().parse().unwrap();
        let dist = PathBuf::from(std::env::var(DIST_ENV).unwrap());
        let id = std::fs::read_to_string(dist.join("BUILD_ID")).unwrap();
        if id == "broken" {
            std::process::exit(3);
        }
        let listener = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
        for stream in listener.incoming() {
            let Ok(mut s) = stream else { continue };
            let id = id.clone();
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 1024];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match s.read(&mut chunk) {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let head = String::from_utf8_lossy(&buf).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("/").to_owned();
                // A runner publish "runs" in this server while <cwd>/publishing-<build> exists.
                let body = if path.starts_with("/api/dev/runner-publish") {
                    let state = if Path::new(&format!("publishing-{id}")).exists() { "running" } else { "idle" };
                    format!("{{\"state\":\"{state}\",\"build\":\"{id}\"}}")
                } else {
                    format!("build:{id}")
                };
                let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            });
        }
    }

    /// Kills a test's site processes even when an assertion fails, so no fake server outlives the test.
    struct Cleanup(Vec<Arc<Site>>);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            for s in &self.0 {
                s.kill_all();
            }
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bench-station-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn spec(dir: &Path) -> SiteSpec {
        let exe = std::env::current_exe().unwrap();
        let child = |name: &str, extra: &[&str]| {
            let mut args: Vec<String> = [&format!("station::web::tests::{name}"), "--exact", "--ignored", "--nocapture", "--test-threads=1"]
                .iter()
                .map(|s| s.to_string())
                .collect();
            args.extend(extra.iter().map(|s| s.to_string()));
            (exe.clone(), args)
        };
        SiteSpec {
            cwd: dir.to_path_buf(),
            build: child("fake_build", &[]),
            serve: child("fake_serve", &["{port}"]),
            env: vec![(CHILD_ENV.into(), "1".into())],
            ready_path: "/".into(),
            warm_paths: vec!["/dev/evals".into()],
            state_dir: dir.join("state"),
            checkout: dir.to_path_buf(),
            retire_grace: Duration::from_millis(300),
            ready_timeout: Duration::from_secs(20),
            tick: Duration::from_millis(100),
            head_every: Duration::from_secs(60),
        }
    }

    async fn front(proxy: &Arc<Proxy>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(proxy.clone().serve(listener));
        format!("http://127.0.0.1:{port}/")
    }

    async fn get(url: &str) -> Option<String> {
        let r = reqwest::Client::new().get(url).timeout(Duration::from_secs(5)).send().await.ok()?;
        if !r.status().is_success() {
            return None;
        }
        r.text().await.ok()
    }

    async fn wait_for(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(secs);
        while !f() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn wait_body(url: &str, want: &str, secs: u64) {
        let deadline = Instant::now() + Duration::from_secs(secs);
        loop {
            if get(url).await.as_deref() == Some(want) {
                return;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {want} at {url}");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    fn builds(dir: &Path) -> usize {
        std::fs::read_to_string(dir.join("builds")).map_or(0, |t| t.lines().count())
    }

    fn port_answers(port: u16) -> bool {
        std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(300)).is_ok()
    }

    /// The whole promise: first build serves; a failed build and a build whose server won't start both leave the
    /// old one serving; a good build swaps over while a client hammers the site and sees no failed request; the
    /// previous server is stopped after the grace period.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn rebuilds_never_take_the_site_down() {
        let dir = temp_dir("rebuild");
        std::fs::write(dir.join("version"), "v1").unwrap();
        let proxy = Proxy::new();
        let url = front(&proxy).await;
        let site = Site::new(spec(&dir), proxy.clone(), Shared::new());
        let _cleanup = Cleanup(vec![site.clone()]);
        tokio::spawn(site.clone().run());
        // Nothing built yet: the placeholder answers, never an error page from a dead port.
        let first = reqwest::get(&url).await.unwrap();
        assert_eq!(first.status(), 503);
        wait_body(&url, "build:v1", 30).await;
        let v1 = site.view().live.unwrap();
        assert_eq!(v1.slot, Slot::A);

        let stop = Arc::new(AtomicBool::new(false));
        let failures = Arc::new(AtomicU32::new(0));
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let hammer = {
            let (stop, failures, seen, url) = (stop.clone(), failures.clone(), seen.clone(), url.clone());
            tokio::spawn(async move {
                while !stop.load(Ordering::Relaxed) {
                    match get(&url).await {
                        Some(body) => {
                            let mut s = seen.lock().unwrap();
                            if s.last() != Some(&body) {
                                s.push(body);
                            }
                        }
                        None => {
                            failures.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
            })
        };

        std::fs::write(dir.join("fail"), "").unwrap();
        std::fs::write(dir.join("version"), "v2").unwrap();
        site.send(SiteCmd::Rebuild);
        wait_for("the failed build", 30, || site.view().last_build.as_ref().is_some_and(|b| b.slot == Slot::B)).await;
        let failed = site.view().last_build.unwrap();
        assert!(!failed.ok && failed.slot == Slot::B, "{failed:?}");
        assert_eq!(get(&url).await.as_deref(), Some("build:v1"));

        std::fs::remove_file(dir.join("fail")).unwrap();
        site.send(SiteCmd::Rebuild);
        wait_body(&url, "build:v2", 30).await;
        // swap routes requests before checking for an active publish on the old
        // server. Wait for the station view too before recording the new PID.
        wait_for("the new live server", 10, || {
            site.view().live.is_some_and(|live| live.pid != v1.pid)
        }).await;
        let v2 = site.view().live.unwrap();
        assert_eq!(v2.slot, Slot::B);
        assert!(site.view().last_build.unwrap().ok);

        std::fs::write(dir.join("version"), "broken").unwrap();
        site.send(SiteCmd::Rebuild);
        wait_for("the broken build", 30, || site.view().last_build.as_ref().is_some_and(|b| b.slot == Slot::A)).await;
        let broken = site.view().last_build.unwrap();
        assert!(!broken.ok && broken.message.contains("old build keeps serving"), "{broken:?}");

        tokio::time::sleep(Duration::from_millis(500)).await;
        stop.store(true, Ordering::Relaxed);
        hammer.await.unwrap();
        assert_eq!(failures.load(Ordering::Relaxed), 0, "requests failed during the swaps");
        assert_eq!(*seen.lock().unwrap(), vec!["build:v1".to_owned(), "build:v2".to_owned()]);
        assert_eq!(get(&url).await.as_deref(), Some("build:v2"));
        assert!(!port_answers(v1.port), "the previous server was not stopped");
        assert_eq!(builds(&dir), 4);
        site.kill_all();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A live server that dies is started again from its slot, without a rebuild; a new station process adopts a
    /// server that still answers instead of starting another; Stop takes it down and Start brings it back.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_dead_server_restarts_from_its_slot_and_a_new_station_adopts_a_live_one() {
        let dir = temp_dir("restart");
        std::fs::write(dir.join("version"), "v1").unwrap();
        let proxy = Proxy::new();
        let url = front(&proxy).await;
        let site = Site::new(spec(&dir), proxy.clone(), Shared::new());
        let mut cleanup = Cleanup(vec![site.clone()]);
        let first_station = tokio::spawn(site.clone().run());
        wait_body(&url, "build:v1", 30).await;
        let first = site.view().live.unwrap();

        kill_tree(first.pid);
        wait_for("a restarted server", 30, || site.view().live.as_ref().is_some_and(|l| l.pid != first.pid && site.view().phase == "serving")).await;
        wait_body(&url, "build:v1", 10).await;
        assert_eq!(builds(&dir), 1, "a crash must not rebuild");
        let second = site.view().live.unwrap();
        assert_eq!(second.slot, first.slot);

        // The first station goes away without stopping its server (a relaunch after a window crash); the next one
        // finds the server in state.json and adopts it.
        first_station.abort();
        let _ = first_station.await;
        let proxy2 = Proxy::new();
        let url2 = front(&proxy2).await;
        let site2 = Site::new(spec(&dir), proxy2.clone(), Shared::new());
        cleanup.0.push(site2.clone());
        let second_station = tokio::spawn(site2.clone().run());
        wait_body(&url2, "build:v1", 20).await;
        assert_eq!(site2.view().live.unwrap().pid, second.pid);
        assert_eq!(builds(&dir), 1);
        let state = std::fs::read_to_string(dir.join("state").join(STATE_FILE)).unwrap();
        assert!(state.contains(&format!("\"pid\": {}", second.pid)), "an adopted server must stay recorded: {state}");

        // And again: the second station goes away too, and a third one adopts the same server, starting nothing new.
        second_station.abort();
        let _ = second_station.await;
        let proxy3 = Proxy::new();
        let url3 = front(&proxy3).await;
        let site3 = Site::new(spec(&dir), proxy3.clone(), Shared::new());
        cleanup.0.push(site3.clone());
        tokio::spawn(site3.clone().run());
        wait_body(&url3, "build:v1", 20).await;
        assert_eq!(site3.view().live.unwrap().pid, second.pid);
        assert_eq!(builds(&dir), 1);
        let (site2, url2) = (site3, url3);

        site2.send(SiteCmd::Stop);
        wait_for("stopped", 20, || site2.view().phase == "stopped").await;
        assert_eq!(reqwest::get(&url2).await.unwrap().status(), 503);
        site2.send(SiteCmd::Start);
        wait_body(&url2, "build:v1", 30).await;
        assert_eq!(builds(&dir), 1, "Start serves the existing build");
        site.kill_all();
        site2.kill_all();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Review I1/I2: a runner publish runs inside the server being replaced. That server is kept and still gets the
    /// publish calls until the publish ends (the grace period alone doesn't stop it), the site isn't idle meanwhile
    /// (so a crashed window can't relaunch mid-retire), and state.json lists it; then it is stopped.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_running_publish_keeps_the_previous_server_until_it_ends() {
        let dir = temp_dir("publish");
        std::fs::write(dir.join("version"), "v1").unwrap();
        let proxy = Proxy::new();
        let url = front(&proxy).await;
        let site = Site::new(spec(&dir), proxy.clone(), Shared::new());
        let _cleanup = Cleanup(vec![site.clone()]);
        tokio::spawn(site.clone().run());
        wait_body(&url, "build:v1", 30).await;
        let v1 = site.view().live.unwrap();
        assert!(site.idle());

        std::fs::write(dir.join("publishing-v1"), "").unwrap();
        std::fs::write(dir.join("version"), "v2").unwrap();
        site.send(SiteCmd::Rebuild);
        wait_body(&url, "build:v2", 30).await;
        // swap routes requests before checking for an active publish on the old
        // server. Wait for the station view too before recording the new PID.
        wait_for("the new live server", 10, || {
            site.view().live.is_some_and(|live| live.pid != v1.pid)
        }).await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(port_answers(v1.port), "the server running the publish was stopped");
        let publish = get(&format!("{url}api/dev/runner-publish")).await.unwrap();
        assert!(publish.contains("\"build\":\"v1\"") && publish.contains("running"), "{publish}");
        let view = site.view();
        assert!(view.publish_held && view.retiring == 1 && !site.idle(), "{view:?}");
        let state = std::fs::read_to_string(dir.join("state").join(STATE_FILE)).unwrap();
        assert!(state.contains(&v1.pid.to_string()), "{state}");
        // A rebuild would overwrite the publishing server's slot: refused while the publish runs.
        site.send(SiteCmd::Rebuild);
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(site.view().building.is_none());

        std::fs::remove_file(dir.join("publishing-v1")).unwrap();
        wait_for("the previous server to stop after the publish", 40, || !port_answers(v1.port) && site.idle()).await;
        let publish = get(&format!("{url}api/dev/runner-publish")).await.unwrap();
        assert!(publish.contains("\"build\":\"v2\""), "{publish}");
        let state = std::fs::read_to_string(dir.join("state").join(STATE_FILE)).unwrap();
        assert!(!state.contains(&v1.pid.to_string()), "{state}");
        site.kill_all();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Review I2: a station that dies while a previous server waits to be stopped leaves it in state.json; the next
    /// station stops it (its pid still on its port) and adopts the live one.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_next_station_stops_a_server_left_retiring() {
        let dir = temp_dir("orphan");
        std::fs::write(dir.join("version"), "v1").unwrap();
        let proxy = Proxy::new();
        let url = front(&proxy).await;
        let site = Site::new(spec(&dir), proxy.clone(), Shared::new());
        let mut cleanup = Cleanup(vec![site.clone()]);
        let first = tokio::spawn(site.clone().run());
        wait_body(&url, "build:v1", 30).await;
        let v1 = site.view().live.unwrap();
        std::fs::write(dir.join("publishing-v1"), "").unwrap();
        std::fs::write(dir.join("version"), "v2").unwrap();
        site.send(SiteCmd::Rebuild);
        wait_body(&url, "build:v2", 30).await;
        // swap routes requests before checking for an active publish on the old
        // server. Wait for the station view too before recording the new PID.
        wait_for("the new live server", 10, || {
            site.view().live.is_some_and(|live| live.pid != v1.pid)
        }).await;
        let v2 = site.view().live.unwrap();
        first.abort();
        let _ = first.await;
        std::fs::remove_file(dir.join("publishing-v1")).unwrap();
        assert!(port_answers(v1.port));

        let proxy2 = Proxy::new();
        let url2 = front(&proxy2).await;
        let site2 = Site::new(spec(&dir), proxy2.clone(), Shared::new());
        cleanup.0.push(site2.clone());
        tokio::spawn(site2.clone().run());
        wait_body(&url2, "build:v2", 20).await;
        assert_eq!(site2.view().live.unwrap().pid, v2.pid);
        wait_for("the left-over server to stop", 20, || !port_answers(v1.port)).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_rebuild_is_suggested_only_when_the_checkout_moved_and_nothing_builds() {
        assert_eq!(rebuild_suggested(Some("aaa"), Some("bbb"), false), Some(("aaa".into(), "bbb".into())));
        assert_eq!(rebuild_suggested(Some("aaa"), Some("aaa"), false), None);
        assert_eq!(rebuild_suggested(Some("aaa"), Some("bbb"), true), None);
        assert_eq!(rebuild_suggested(None, Some("bbb"), false), None);
        assert_eq!(rebuild_suggested(Some("aaa"), None, false), None);
    }
}
