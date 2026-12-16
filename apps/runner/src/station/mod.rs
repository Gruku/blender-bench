// User intent: `bench-runner station` -- the dev PC's own app, like the runner window: keeps the local console and a
// production build of the site running, opens it to the LAN for phones and tablets, and shows runners and the hub, so the
// dev stack no longer needs two PowerShell windows and a stalling Next dev server (2026-11-29).
pub mod backfill;
pub mod console_code;
pub mod job;
pub mod proxy;
pub mod publish;
pub mod self_update;
pub mod status;
pub mod tools;
pub mod web;

use crate::agent::{self, AgentConfig, ConsoleLaunch, Shared};
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, Ipv4Addr},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::watch;

pub const DEFAULT_WEB_PORT: u16 = 3001;
/// Loopback port that keeps one station per machine, window or not (the runner window uses 47651). Not 47652: the
/// console's runner-script tests start setup-and-start-runner.ps1 with -TlsPort 47652, which kills whatever holds it.
pub const INSTANCE_PORT: u16 = 47661;
/// Test seam (like BENCH_RUNNER_UV): another instance port, so a scratch station never meets the live one.
pub const INSTANCE_PORT_ENV: &str = "BENCH_STATION_INSTANCE_PORT";

/// The single-instance port: INSTANCE_PORT, or the one INSTANCE_PORT_ENV names.
pub fn instance_port() -> u16 {
    std::env::var(INSTANCE_PORT_ENV).ok().and_then(|v| v.trim().parse().ok()).unwrap_or(INSTANCE_PORT)
}
pub const DEFAULT_CONSOLE_PORT: u16 = 8766;
/// After a station update is installed it waits this long for site builds, a publish or a tools install to finish
/// before handing over; past the limit the update is undone.
const HANDOVER_POLL: Duration = Duration::from_secs(1);
const HANDOVER_LIMIT: Duration = Duration::from_secs(30 * 60);
pub const STATION_LOG: &str = "station.log";
pub const CONSOLE_AGENT_LOG: &str = "console-agent.log";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StationConfig {
    /// The Blender-Bench checkout the station serves (apps/web, apps/console, runs/, data/).
    pub checkout: PathBuf,
    #[serde(default = "default_web_port")]
    pub web_port: u16,
    #[serde(default = "default_console_port")]
    pub console_port: u16,
    /// Open the site to the LAN (bind 0.0.0.0) for phones and tablets.
    #[serde(default)]
    pub lan: bool,
    /// Default: <checkout>/runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runs_dir: Option<PathBuf>,
    /// Default: <checkout>/data/runner-connection.json.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_file: Option<PathBuf>,
    /// The console's BENCH_REPO_ROOT (its tasks, runs and .runner state). Default: the checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub console_repo_root: Option<PathBuf>,
    /// Where the console command runs. Default: <checkout>/apps/console.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub console_dir: Option<PathBuf>,
    /// The console command, "{port}" replaced. Default: uv run uvicorn console.app:app --port {port}.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub console_command: Vec<String>,
    /// Logs and state. Default: <checkout>/.runner/station.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_dir: Option<PathBuf>,
    /// Install the runner tools (Node, GLB optimizer, Brush, splat-transform) before the console first starts and
    /// whenever the site is rebuilt, so evals run here get their splat child jobs. `tools = false` turns it off.
    #[serde(default = "default_true")]
    pub tools: bool,
    /// The installer command, "{script}" (the checkout's install-runner-tools.ps1), "{root}" (the console's repo
    /// root, where .runner/tools lands) and "{checkout}" replaced. Default: powershell -File {script} -Root {root}.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools_command: Vec<String>,
    /// Data-disk folder for splat job scratch and raw splat PLYs, handed to the console as BENCH_SPLAT_WORK_DIR (the
    /// runner setup's -SplatWorkDir). Default: none, the console uses runs/.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub splat_work_dir: Option<PathBuf>,
    /// The command that builds the station's release exe for a self-update, "{script}" (the checkout's
    /// install-station.ps1), "{out}" (a folder it must leave bench-runner.exe in) and "{checkout}" replaced.
    /// Default: powershell -File {script} -BuildOnly -OutDir {out}.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub update_command: Vec<String>,
    /// The window's zoom (Ctrl +/-, or the Zoom buttons), remembered across restarts. Default: DEFAULT_ZOOM.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zoom: Option<f32>,
}

/// The window opens at 150% so its type is readable without the operator zooming (operator ruling, 2026-11-30).
pub const DEFAULT_ZOOM: f32 = 1.5;
pub const MIN_ZOOM: f32 = 1.0;
pub const MAX_ZOOM: f32 = 2.5;

/// A zoom from the config (or none), made safe to apply.
pub fn clamp_zoom(z: Option<f32>) -> f32 {
    let z = z.filter(|z| z.is_finite()).unwrap_or(DEFAULT_ZOOM);
    ((z.clamp(MIN_ZOOM, MAX_ZOOM)) * 10.0).round() / 10.0
}

fn default_true() -> bool {
    true
}
fn default_web_port() -> u16 {
    DEFAULT_WEB_PORT
}
fn default_console_port() -> u16 {
    DEFAULT_CONSOLE_PORT
}

impl StationConfig {
    pub fn for_checkout(checkout: PathBuf) -> Self {
        Self {
            checkout,
            web_port: DEFAULT_WEB_PORT,
            console_port: DEFAULT_CONSOLE_PORT,
            lan: false,
            runs_dir: None,
            registry_file: None,
            console_repo_root: None,
            console_dir: None,
            console_command: Vec::new(),
            state_dir: None,
            tools: true,
            tools_command: Vec::new(),
            splat_work_dir: None,
            update_command: Vec::new(),
            zoom: None,
        }
    }
    pub fn web_dir(&self) -> PathBuf {
        self.checkout.join("apps").join("web")
    }
    pub fn runs_dir(&self) -> PathBuf {
        self.runs_dir.clone().unwrap_or_else(|| self.checkout.join("runs"))
    }
    pub fn registry_file(&self) -> PathBuf {
        self.registry_file.clone().unwrap_or_else(|| self.checkout.join("data").join("runner-connection.json"))
    }
    pub fn console_root(&self) -> PathBuf {
        self.console_repo_root.clone().unwrap_or_else(|| self.checkout.clone())
    }
    pub fn console_dir(&self) -> PathBuf {
        self.console_dir.clone().unwrap_or_else(|| self.checkout.join("apps").join("console"))
    }
    pub fn state_dir(&self) -> PathBuf {
        self.state_dir.clone().unwrap_or_else(|| self.checkout.join(".runner").join("station"))
    }
    pub fn console_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.console_port)
    }
    pub fn next_bin(&self) -> PathBuf {
        self.web_dir().join("node_modules").join("next").join("dist").join("bin").join("next")
    }

    /// Why this config can't run, or Ok.
    pub fn check(&self) -> Result<(), String> {
        if !looks_like_checkout(&self.checkout) {
            return Err(format!("{} is not a Blender-Bench checkout (no apps/web and apps/console).", self.checkout.display()));
        }
        if !self.next_bin().exists() {
            return Err(format!("{} has no node_modules; run npm install there once.", self.web_dir().display()));
        }
        if self.web_port == self.console_port {
            return Err("The web and console ports must differ.".into());
        }
        Ok(())
    }

    fn console_launch(&self) -> ConsoleLaunch {
        let port = self.console_port.to_string();
        let mut words: Vec<String> = if self.console_command.is_empty() {
            ["uv", "run", "uvicorn", "console.app:app", "--port", "{port}"].iter().map(|s| s.to_string()).collect()
        } else {
            self.console_command.clone()
        };
        for w in &mut words {
            *w = w.replace("{port}", &port);
        }
        let program = words.remove(0);
        let program = if program == "uv" { uv_exe() } else { which(&program).unwrap_or_else(|| program.into()) };
        ConsoleLaunch::Command {
            program,
            args: words,
            cwd: self.console_dir(),
            env: self.console_env(),
        }
    }

    fn console_env(&self) -> Vec<(String, String)> {
        let mut env = vec![("BENCH_REPO_ROOT".to_owned(), self.console_root().display().to_string())];
        if let Some(dir) = self.splat_work_dir.as_ref().filter(|d| !d.as_os_str().is_empty()) {
            env.push(("BENCH_SPLAT_WORK_DIR".into(), dir.display().to_string()));
        }
        env
    }

    pub fn tools_script(&self) -> PathBuf {
        self.checkout.join("scripts").join("install-runner-tools.ps1")
    }

    /// How to run the tools installer, or None when `tools = false`.
    pub fn tools_spec(&self) -> Option<job::JobSpec> {
        if !self.tools {
            return None;
        }
        let (script, root, checkout) = (self.tools_script().display().to_string(), self.console_root().display().to_string(), self.checkout.display().to_string());
        let mut words: Vec<String> = if self.tools_command.is_empty() {
            // Windows PowerShell 5.1, like the runner setup (it ships with Windows; pwsh need not be installed).
            ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "{script}", "-Root", "{root}"].iter().map(|s| s.to_string()).collect()
        } else {
            self.tools_command.clone()
        };
        for w in &mut words {
            *w = w.replace("{script}", &script).replace("{root}", &root).replace("{checkout}", &checkout);
        }
        let program = words.remove(0);
        let program = which(&program).unwrap_or_else(|| program.into());
        Some(job::JobSpec { program, args: words, cwd: self.checkout.clone(), env_remove: vec!["PSModulePath".into()], low_priority: false })
    }

    fn console_agent_config(&self) -> AgentConfig {
        AgentConfig {
            hub_url: String::new(),
            runner_token: String::new(),
            console_url: self.console_url(),
            console_token: None,
            // The console's own state folder: its token (settings.json) is read from <root>/.runner.
            runner_dir: Some(self.console_root()),
            auto_update: false,
        }
    }

    fn site_spec(&self) -> web::SiteSpec {
        let node = node_exe();
        let next = self.next_bin().display().to_string();
        web::SiteSpec {
            cwd: self.web_dir(),
            build: (node.clone(), vec![next.clone(), "build".into()]),
            serve: (node, vec![next, "start".into(), "-H".into(), "127.0.0.1".into(), "-p".into(), "{port}".into()]),
            env: vec![
                ("BENCH_DEV".into(), "1".into()),
                ("BENCH_RUNS_DIR".into(), self.runs_dir().display().to_string()),
                ("BENCH_RUNNER_CONFIG_FILE".into(), self.registry_file().display().to_string()),
                ("BENCH_CONSOLE_URL".into(), self.console_url()),
                ("NEXT_TELEMETRY_DISABLED".into(), "1".into()),
            ],
            ready_path: "/favicon.ico".into(),
            warm_paths: vec!["/".into(), "/dev/evals".into()],
            state_dir: self.state_dir(),
            checkout: self.checkout.clone(),
            retire_grace: Duration::from_secs(15),
            ready_timeout: Duration::from_secs(120),
            tick: Duration::from_secs(2),
            head_every: Duration::from_secs(20),
        }
    }
}

/// Holds the single-instance port, or None when another station already does.
pub fn claim_instance() -> Option<std::net::TcpListener> {
    // A station started by an update begins while the old one is still letting go of the port.
    let tries = if std::env::var_os(crate::update::RELAUNCH_ENV).is_some() { 40 } else { 1 };
    for i in 0..tries {
        if let Ok(l) = std::net::TcpListener::bind(("127.0.0.1", instance_port())) {
            return Some(l);
        }
        if i + 1 < tries {
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    None
}

/// Reads one short word per connection on a single-instance port ("show", the station's "rebuild").
pub fn listen_instance(listener: std::net::TcpListener, on_word: impl Fn(&str) + Send + 'static) {
    use std::io::Read;
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = Vec::new();
            if (&stream).take(16).read_to_end(&mut buf).is_ok() {
                on_word(String::from_utf8_lossy(&buf).trim());
            }
        }
    });
}

/// Sends one word to whatever holds a single-instance port; false when nothing does.
pub fn send_instance(port: u16, word: &str) -> bool {
    use std::io::Write;
    std::net::TcpStream::connect(("127.0.0.1", port)).and_then(|mut s| s.write_all(word.as_bytes())).is_ok()
}

pub fn looks_like_checkout(dir: &Path) -> bool {
    dir.join("apps").join("web").join("package.json").exists() && dir.join("apps").join("console").exists()
}

/// The checkout to serve: the first one above the exe or the working directory; from inside a worktree, the
/// primary checkout it belongs to (that is where runs/ and the registry live).
pub fn find_checkout() -> Option<PathBuf> {
    let starts = [std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)), std::env::current_dir().ok()];
    find_checkout_from(starts.into_iter().flatten())
}

fn find_checkout_from(starts: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    for start in starts {
        for dir in start.ancestors() {
            if looks_like_checkout(dir) {
                if let Some(primary) = dir.parent().filter(|p| p.file_name().is_some_and(|n| n == ".worktrees")).and_then(Path::parent) {
                    if looks_like_checkout(primary) {
                        return Some(primary.to_path_buf());
                    }
                }
                return Some(dir.to_path_buf());
            }
        }
    }
    None
}

pub fn default_config_path() -> PathBuf {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).unwrap_or_default();
    home.join(".blender-bench").join("station.toml")
}

pub fn load_config(path: &Path) -> Option<StationConfig> {
    toml::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

pub fn save_config(path: &Path, cfg: &StationConfig) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let text = toml::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| format!("Could not save {}: {e}", path.display()))
}

/// A program on PATH (with the usual Windows extensions), or None.
pub fn which(name: &str) -> Option<PathBuf> {
    let path = crate::env_path::fresh_path();
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ".bat", ""] } else { &[""] };
    std::env::split_paths(&path).find_map(|dir| exts.iter().map(|e| dir.join(format!("{name}{e}"))).find(|p| p.is_file()))
}

fn home() -> PathBuf {
    std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_default()
}

pub fn node_exe() -> PathBuf {
    which("node").unwrap_or_else(|| PathBuf::from(r"C:\Program Files\nodejs\node.exe"))
}

pub fn uv_exe() -> PathBuf {
    which("uv")
        .or_else(|| [home().join(".local").join("bin").join("uv.exe"), home().join(".cargo").join("bin").join("uv.exe")].into_iter().find(|p| p.is_file()))
        .unwrap_or_else(|| "uv".into())
}

/// The address other devices reach this PC on: the source address of the default route (no packet is sent).
pub fn lan_ip() -> Option<IpAddr> {
    let s = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    s.connect((Ipv4Addr::new(192, 0, 2, 1), 80)).ok()?;
    Some(s.local_addr().ok()?.ip()).filter(|ip| !ip.is_loopback() && !ip.is_unspecified())
}

/// The same rule name scripts/dev-stack.ps1 -Lan creates, so either tool finds the other's rule.
pub fn firewall_rule_name(port: u16) -> String {
    format!("Blender-Bench LAN web ({port})")
}

fn hidden(program: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
    cmd
}

pub fn firewall_rule_exists(port: u16) -> bool {
    hidden("netsh")
        .args(["advfirewall", "firewall", "show", "rule"])
        .arg(format!("name={}", firewall_rule_name(port)))
        .output()
        .is_ok_and(|o| o.status.success())
}

fn firewall_add_args(port: u16) -> Vec<String> {
    vec![
        "advfirewall".into(),
        "firewall".into(),
        "add".into(),
        "rule".into(),
        format!("name={}", firewall_rule_name(port)),
        "dir=in".into(),
        "action=allow".into(),
        "protocol=TCP".into(),
        format!("localport={port}"),
        // Home Wi-Fi is often classified Public; the rule opens only this one port.
        "profile=private,public".into(),
    ]
}

/// Adds the inbound rule if this process may (elevated); false otherwise.
pub fn try_add_firewall_rule(port: u16) -> bool {
    hidden("netsh").args(firewall_add_args(port)).output().is_ok_and(|o| o.status.success())
}

/// Asks Windows to add the rule elevated (a UAC prompt the user asked for with a click).
pub fn add_firewall_rule_elevated(port: u16) -> Result<(), String> {
    let args = firewall_add_args(port).iter().map(|a| format!("\"{a}\"")).collect::<Vec<_>>().join(" ");
    let ps = format!("Start-Process netsh -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '{}'", args.replace('\'', "''"));
    let out = hidden("powershell").args(["-NoProfile", "-Command", &ps]).output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_owned())
    }
}

/// The running station: console supervisor, site supervisor and proxy, runner/hub board. Lives for the process.
pub struct Station {
    pub config_path: PathBuf,
    cfg: Mutex<StationConfig>,
    pub log: Arc<Shared>,
    pub console: Arc<Shared>,
    pub site: Arc<web::Site>,
    pub proxy: Arc<proxy::Proxy>,
    pub tools: Arc<tools::Tools>,
    pub publish: Arc<publish::Publish>,
    pub update: Arc<self_update::SelfUpdate>,
    /// The station's runtime, so the window thread can start async jobs (publish) on it.
    runtime: Mutex<Option<tokio::runtime::Handle>>,
    pub board: Arc<status::Board>,
    bind: watch::Sender<IpAddr>,
    listen_status: Mutex<String>,
    firewall_ok: Mutex<Option<bool>>,
    lan_ip: Mutex<Option<IpAddr>>,
    on_change: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Station {
    /// Starts every service on its own thread and runtime (so the window can die without them).
    pub fn start(cfg: StationConfig, config_path: PathBuf) -> Arc<Self> {
        let state = cfg.state_dir();
        let _ = std::fs::create_dir_all(&state);
        let log = Shared::new();
        let previous_stderr = crate::crash::install(&state, state.join(STATION_LOG), crate::crash::is_window_app());
        log.set_log_file(state.join(STATION_LOG));
        let console = Shared::new();
        console.set_log_file(state.join(CONSOLE_AGENT_LOG));
        let proxy = proxy::Proxy::new();
        let site = web::Site::new(cfg.site_spec(), proxy.clone(), log.clone());
        let bind_ip = if cfg.lan { IpAddr::V4(Ipv4Addr::UNSPECIFIED) } else { IpAddr::V4(Ipv4Addr::LOCALHOST) };
        let station = Arc::new(Self {
            config_path,
            cfg: Mutex::new(cfg.clone()),
            log: log.clone(),
            console: console.clone(),
            site: site.clone(),
            proxy,
            tools: Arc::new(tools::Tools::new(cfg.tools_spec())),
            publish: Arc::new(publish::Publish::new()),
            update: Arc::new(self_update::SelfUpdate::default()),
            runtime: Mutex::new(None),
            board: Arc::default(),
            bind: watch::channel(bind_ip).0,
            listen_status: Mutex::new("starting".into()),
            firewall_ok: Mutex::new(None),
            lan_ip: Mutex::new(lan_ip()),
            on_change: Mutex::new(None),
        });
        log.log(format!("bench-runner {} station starting for {}", crate::update::VERSION, cfg.checkout.display()));
        // After a self-update: drop the previous exe if nothing holds it, tell the guard this station is up, and show
        // why an earlier update was rolled back.
        crate::update::cleanup_old();
        self_update::arm_confirm();
        if let Some(note) = self_update::take_rollback_note(&state) {
            log.log(format!("self-update: {note}"));
            station.update.set_note(Some(note));
        }
        if let Some(text) = previous_stderr {
            log.log(format!("the previous station left this in {}:", crate::crash::STDERR_LOG));
            for line in text.lines().filter(|l| !l.trim().is_empty()) {
                log.log(format!("  {line}"));
            }
        }
        let s = station.clone();
        let spawned = std::thread::Builder::new().name("station".into()).spawn(move || {
            let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
            rt.block_on(s.run(cfg));
        });
        if let Err(e) = spawned {
            log.log(format!("could not start the station services: {e}"));
        }
        station
    }

    async fn run(self: Arc<Self>, cfg: StationConfig) {
        *self.runtime.lock().unwrap() = Some(tokio::runtime::Handle::current());
        let http = reqwest::Client::new();
        let console_cfg = Arc::new(cfg.console_agent_config());
        let state = cfg.state_dir();
        tokio::spawn(self.site.clone().run());
        let me = self.clone();
        tokio::spawn(self.board.clone().run(cfg.registry_file(), cfg.console_url(), status::CHECK_EVERY, move || me.changed()));
        tokio::spawn(self.clone().refresh_lan());
        // The console starts only after the runner tools are in place, so its first capability report is right.
        // The site and the window are already up; a failed install is logged and shown, and the console starts anyway.
        if let Some(dir) = cfg.splat_work_dir.as_ref().filter(|d| !d.as_os_str().is_empty()) {
            if let Err(e) = std::fs::create_dir_all(dir) {
                self.log.log(format!("splat work folder {} is not usable now ({e}); splat jobs fall back to runs/", dir.display()));
            }
        }
        self.run_tools().await;
        tokio::spawn(agent::supervise_launch(cfg.console_launch(), state.join(agent::CONSOLE_LOG), console_cfg.clone(), http.clone(), self.console.clone()));
        tokio::spawn(agent::poll_console(http.clone(), console_cfg.clone(), self.console.clone()));
        tokio::spawn(agent::poll_console_code(http.clone(), console_cfg.clone(), self.console.clone()));
        tokio::spawn(agent::poll_backfill(http, console_cfg, self.console.clone()));
        tokio::spawn(self.clone().tools_after_builds());
        self.listen().await
    }

    async fn run_tools(&self) {
        self.changed();
        if self.tools.run(&self.log).await.is_some() {
            self.changed();
        }
    }

    /// Pins in scripts/runner-tools.json can change with the checkout, so every site build re-runs the (idempotent,
    /// offline when nothing changed) installer.
    async fn tools_after_builds(self: Arc<Self>) {
        let mut seen = self.site.view().builds_started;
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let started = self.site.view().builds_started;
            if started != seen && !self.tools.running() && !self.update.running() {
                seen = started;
                self.log.log("the site is being rebuilt; checking the runner tools");
                self.run_tools().await;
            }
        }
    }

    /// What a publish would ship, read from the checkout now (the window's confirm step shows it).
    pub fn publish_plan(&self) -> publish::PublishPlan {
        publish::inspect(&self.config().checkout)
    }

    /// Runs the checkout's scripts/publish-runner.ps1 (with -DryRun for a dry run), output into the station log. The
    /// checkout is read again here: what the confirm step showed may have changed. One publish at a time.
    pub fn start_publish(self: &Arc<Self>, dry_run: bool, off_main_ack: bool) -> Result<(), String> {
        self.update_gate()?;
        let cfg = self.config();
        let plan = publish::inspect(&cfg.checkout);
        publish::check_start(&plan, dry_run, off_main_ack)?;
        let handle = self.runtime.lock().unwrap().clone().ok_or("the station services are still starting")?;
        self.publish.begin(&plan, dry_run)?;
        self.log.log(format!(
            "{} {} at {}",
            if dry_run { "publish dry run of" } else { "publishing to the runners:" },
            plan.branch.as_deref().unwrap_or("detached HEAD"),
            plan.rev.as_deref().unwrap_or("unknown revision")
        ));
        let (me, spec) = (self.clone(), publish::spec(&cfg.checkout, dry_run));
        handle.spawn(async move {
            me.publish.run(&spec, dry_run, &me.log).await;
            me.changed();
        });
        self.changed();
        Ok(())
    }

    /// The commands the single-instance port takes from outside the window (`station --rebuild`, `station --update`).
    pub fn on_command(self: &Arc<Self>, word: &str) {
        match word {
            "rebuild" => {
                self.log.log("rebuild asked for from the command line");
                if let Err(e) = self.site_cmd(web::SiteCmd::Rebuild) {
                    self.log.log(format!("rebuild refused: {e}"));
                }
            }
            "update" => {
                self.log.log("station update asked for from the command line");
                if let Err(e) = self.start_self_update() {
                    self.log.log(format!("station update refused: {e}"));
                }
            }
            _ => {}
        }
    }

    /// Site build, restart and stop requests from the window or the command line. Refused while the station updates
    /// itself: a build started then would be orphaned by the hand-over.
    pub fn site_cmd(&self, cmd: web::SiteCmd) -> Result<(), String> {
        self.update_gate()?;
        self.site.send(cmd);
        Ok(())
    }

    /// Err while the station is updating itself: nothing that the hand-over would leave running untracked may start.
    pub fn update_gate(&self) -> Result<(), String> {
        if self.update.running() {
            return Err("the station is updating itself; try again once it has restarted".into());
        }
        Ok(())
    }

    /// What the window shows about the station's own exe: what runs, what the checkout has.
    pub fn update_plan(&self) -> self_update::UpdatePlan {
        let checkout = self.config().checkout;
        self_update::UpdatePlan::read(&checkout, &checkout.join("scripts").join("install-station.ps1"))
    }

    /// What stops an update right now. A running eval is not one: the console is handed to the new station, not restarted.
    pub fn update_blockers(&self) -> Vec<String> {
        let mut why = Vec::new();
        if self.update.running() {
            why.push("an update is already running".to_owned());
        }
        why.extend(self.handover_blockers());
        why
    }

    /// What would be lost if this process exited now: jobs it supervises that the new station cannot adopt.
    pub fn handover_blockers(&self) -> Vec<String> {
        let mut why = Vec::new();
        if self.publish.running() {
            why.push("a publish to the runners is running; wait for it".to_owned());
        }
        if self.tools.running() {
            why.push("the runner tools are being installed; wait for it".to_owned());
        }
        let site = self.site.view();
        if site.building.is_some() || site.starting || site.retiring > 0 {
            why.push("the site is being rebuilt or switched; wait until it is serving".to_owned());
        }
        why
    }

    /// Builds the release exe from the checkout, installs it over this one and restarts into it, handing the console
    /// and the site to the new process. A failed build or install changes nothing and is shown in the window.
    pub fn start_self_update(self: &Arc<Self>) -> Result<(), String> {
        if let Some(why) = self.update_blockers().into_iter().next() {
            return Err(why);
        }
        let cfg = self.config();
        let plan = self.update_plan();
        if let Some(p) = &plan.problem {
            return Err(p.clone());
        }
        let handle = self.runtime.lock().unwrap().clone().ok_or("the station services are still starting")?;
        self.update.begin()?;
        let state = cfg.state_dir();
        let out = state.join("update");
        let _ = std::fs::create_dir_all(&out);
        let staged = out.join("bench-runner.exe");
        let spec = self_update::build_spec(&cfg.checkout, &out, &cfg.update_command);
        self.log.log(format!("updating the station: building bench-runner {} from {}", plan.checkout.as_ref().map_or("?", |c| c.version.as_str()), cfg.checkout.display()));
        let me = self.clone();
        handle.spawn(async move {
            let done = me.update.build_and_install(&spec, &staged, plan.checkout.clone(), &plan.exe, &me.log).await;
            me.changed();
            let Ok(done) = done else { return };
            // Jobs that began during the build (the site's own rebuild when master moves, for one) are not adopted by the
            // new station, so wait for them instead of orphaning them.
            let mut announced = false;
            let waited = self_update::wait_until_free(|| me.handover_blockers(), HANDOVER_POLL, HANDOVER_LIMIT, |why| {
                me.update.phase(self_update::Phase::Waiting);
                if !announced {
                    announced = true;
                    me.log.log(format!("the new exe is installed; waiting before the restart: {}", why.join("; ")));
                }
                me.changed();
            })
            .await;
            if let Err(why) = waited {
                let _ = self_update::undo_install(&done.exe);
                me.update.fail(format!("gave up waiting to restart ({}); the previous exe was put back", why.join("; ")), Vec::new());
                me.log.log("station update abandoned: jobs did not finish in time; the previous exe was put back");
                me.changed();
                return;
            }
            me.update.phase(self_update::Phase::Restarting);
            me.changed();
            let args = self_update::relaunch_args(std::env::args().skip(1));
            match self_update::hand_over(&done.exe, &state, &args) {
                Ok(()) => {
                    me.log.log(format!("handing the console and the site over to bench-runner {}; this station exits", done.info.version));
                    // The new station waits for this process to release the instance port; the console and the site keep running.
                    std::thread::sleep(Duration::from_millis(300));
                    std::process::exit(0);
                }
                Err(e) => {
                    let _ = self_update::undo_install(&done.exe);
                    me.update.fail(format!("could not restart into the new exe: {e:#}; the previous exe was put back"), Vec::new());
                    me.log.log(format!("station update failed at the restart: {e:#}"));
                    me.changed();
                }
            }
        });
        self.changed();
        Ok(())
    }

    pub fn set_on_change(&self, f: impl Fn() + Send + Sync + 'static) {
        *self.on_change.lock().unwrap() = Some(Box::new(f));
    }

    fn changed(&self) {
        if let Some(f) = &*self.on_change.lock().unwrap() {
            f();
        }
    }

    pub fn config(&self) -> StationConfig {
        self.cfg.lock().unwrap().clone()
    }

    pub fn listen_status(&self) -> String {
        self.listen_status.lock().unwrap().clone()
    }

    pub fn firewall_ok(&self) -> Option<bool> {
        *self.firewall_ok.lock().unwrap()
    }

    pub fn lan_ip(&self) -> Option<IpAddr> {
        *self.lan_ip.lock().unwrap()
    }

    pub fn local_url(&self) -> String {
        format!("http://127.0.0.1:{}/dev/evals", self.config().web_port)
    }

    pub fn lan_url(&self) -> Option<String> {
        let cfg = self.config();
        cfg.lan.then(|| self.lan_ip().map(|ip| format!("http://{ip}:{}/dev/evals", cfg.web_port))).flatten()
    }

    /// Remembers the window's zoom in the config file.
    pub fn set_zoom(&self, zoom: f32) {
        let cfg = {
            let mut cfg = self.cfg.lock().unwrap();
            cfg.zoom = Some(zoom);
            cfg.clone()
        };
        if let Err(e) = save_config(&self.config_path, &cfg) {
            self.log.log(format!("could not remember the zoom: {e}"));
        }
    }

    /// Opens the site to the LAN (or back to loopback only), saves the choice and rebinds the proxy.
    pub fn set_lan(self: &Arc<Self>, on: bool) -> Result<(), String> {
        let cfg = {
            let mut cfg = self.cfg.lock().unwrap();
            cfg.lan = on;
            cfg.clone()
        };
        save_config(&self.config_path, &cfg)?;
        self.bind.send_replace(if on { IpAddr::V4(Ipv4Addr::UNSPECIFIED) } else { IpAddr::V4(Ipv4Addr::LOCALHOST) });
        self.log.log(if on { "opening the site to the LAN" } else { "site back to this PC only" });
        if on {
            let me = self.clone();
            std::thread::spawn(move || {
                let port = me.config().web_port;
                let ok = firewall_rule_exists(port) || try_add_firewall_rule(port);
                *me.firewall_ok.lock().unwrap() = Some(ok);
                if !ok {
                    me.log.log(format!("no inbound firewall rule for port {port}; other devices can't connect until one is added"));
                }
                me.changed();
            });
        }
        Ok(())
    }

    pub fn add_firewall_rule(self: &Arc<Self>) {
        let me = self.clone();
        std::thread::spawn(move || {
            let port = me.config().web_port;
            if let Err(e) = add_firewall_rule_elevated(port) {
                me.log.log(format!("adding the firewall rule failed: {e}"));
            }
            let ok = firewall_rule_exists(port);
            *me.firewall_ok.lock().unwrap() = Some(ok);
            me.log.log(if ok { format!("firewall rule for port {port} is in place") } else { format!("still no firewall rule for port {port}") });
            me.changed();
        });
    }

    /// Switches passive splatting on this PC's console (it uses the GPU whenever the queue is idle).
    pub fn set_backfill(self: &Arc<Self>, enabled: bool) -> Result<(), String> {
        let handle = self.runtime.lock().unwrap().clone().ok_or("the station services are still starting")?;
        let (me, cfg) = (self.clone(), Arc::new(self.config().console_agent_config()));
        self.log.log(format!("passive splatting {}", if enabled { "on" } else { "off" }));
        handle.spawn(async move {
            agent::post_backfill(&reqwest::Client::new(), &cfg, &me.console, enabled).await;
        });
        Ok(())
    }

    pub fn restart_console(&self) {
        let console = self.console.clone();
        std::thread::spawn(move || {
            console.set_enabled(false);
            std::thread::sleep(Duration::from_secs(3));
            console.set_enabled(true);
        });
    }

    /// The station may be restarted (after a window crash) only while no build would be lost.
    pub fn idle(&self) -> bool {
        self.site.idle() && !self.update.running()
    }

    /// Stops everything the station started or adopted.
    pub fn quit(&self) {
        self.log.log("station quitting: stopping the console and the site");
        self.tools.kill();
        self.publish.kill();
        self.update.kill();
        self_update::confirm_now();
        self.console.kill_console();
        self.site.kill_all();
    }

    async fn refresh_lan(self: Arc<Self>) {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let ip = tokio::task::spawn_blocking(lan_ip).await.ok().flatten();
            *self.lan_ip.lock().unwrap() = ip;
            if self.config().lan && self.firewall_ok().is_none() {
                let port = self.config().web_port;
                let ok = tokio::task::spawn_blocking(move || firewall_rule_exists(port)).await.unwrap_or(false);
                *self.firewall_ok.lock().unwrap() = Some(ok);
            }
            self.changed();
        }
    }

    /// Keeps the proxy listening on the chosen address; rebinding on a LAN toggle; waiting while something else
    /// (the dev stack's web window) holds the port.
    async fn listen(self: Arc<Self>) {
        let mut rx = self.bind.subscribe();
        loop {
            let ip = *rx.borrow_and_update();
            let port = self.config().web_port;
            let me = std::process::id();
            let holders: Vec<u32> = agent::listening_pids(&agent::netstat(), port).into_iter().filter(|p| *p != me).collect();
            let bound = if holders.is_empty() { tokio::net::TcpListener::bind((ip, port)).await.map_err(|e| e.to_string()) } else { Err(format!("process {} holds it", holders[0])) };
            match bound {
                Ok(listener) => {
                    *self.listen_status.lock().unwrap() = format!("listening on {ip}:{port}");
                    self.log.log(format!("site proxy listening on {ip}:{port}"));
                    self.changed();
                    let serving = tokio::spawn(self.proxy.clone().serve(listener));
                    let _ = rx.changed().await;
                    serving.abort();
                    let _ = serving.await;
                }
                Err(e) => {
                    let msg = format!("cannot listen on port {port}: {e} (is the dev stack's web window still open?); retrying");
                    if *self.listen_status.lock().unwrap() != msg {
                        self.log.log(&msg);
                        *self.listen_status.lock().unwrap() = msg;
                        self.changed();
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                        _ = rx.changed() => {}
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_defaults_follow_the_checkout_and_round_trip() {
        let cfg = StationConfig::for_checkout(PathBuf::from("C:/bb"));
        assert_eq!(cfg.web_dir(), PathBuf::from("C:/bb/apps/web"));
        assert_eq!(cfg.runs_dir(), PathBuf::from("C:/bb/runs"));
        assert_eq!(cfg.registry_file(), PathBuf::from("C:/bb/data/runner-connection.json"));
        assert_eq!(cfg.state_dir(), PathBuf::from("C:/bb/.runner/station"));
        assert_eq!(cfg.console_url(), "http://127.0.0.1:8766");
        let text = toml::to_string_pretty(&cfg).unwrap();
        assert_eq!(toml::from_str::<StationConfig>(&text).unwrap(), cfg);
        let minimal: StationConfig = toml::from_str("checkout = 'C:/bb'").unwrap();
        assert_eq!((minimal.web_port, minimal.console_port, minimal.lan), (3001, 8766, false));
    }

    /// The window opens at 150%, keeps the operator's zoom, and an old config without one still loads.
    #[test]
    fn zoom_defaults_to_150_percent_is_kept_and_stays_in_range() {
        assert_eq!(clamp_zoom(None), 1.5);
        assert_eq!(clamp_zoom(Some(1.74)), 1.7);
        assert_eq!(clamp_zoom(Some(0.2)), MIN_ZOOM);
        assert_eq!(clamp_zoom(Some(9.0)), MAX_ZOOM);
        assert_eq!(clamp_zoom(Some(f32::NAN)), DEFAULT_ZOOM);
        let old: StationConfig = toml::from_str("checkout = 'C:/bb'").unwrap();
        assert_eq!(old.zoom, None);
        let mut cfg = StationConfig::for_checkout(PathBuf::from("C:/bb"));
        assert!(!toml::to_string_pretty(&cfg).unwrap().contains("zoom"), "no zoom written until the operator picks one");
        cfg.zoom = Some(1.8);
        let back: StationConfig = toml::from_str(&toml::to_string_pretty(&cfg).unwrap()).unwrap();
        assert_eq!(clamp_zoom(back.zoom), 1.8);
    }

    #[test]
    fn the_console_command_gets_its_port_and_repo_root() {
        let mut cfg = StationConfig::for_checkout(PathBuf::from("C:/bb"));
        cfg.console_port = 8791;
        cfg.console_repo_root = Some(PathBuf::from("D:/scratch/repo"));
        let ConsoleLaunch::Command { args, cwd, env, .. } = cfg.console_launch() else { panic!("not a command") };
        assert_eq!(args, ["run", "uvicorn", "console.app:app", "--port", "8791"]);
        assert_eq!(cwd, PathBuf::from("C:/bb/apps/console"));
        assert_eq!(env, [("BENCH_REPO_ROOT".to_owned(), "D:/scratch/repo".to_owned())]);
        cfg.splat_work_dir = Some(PathBuf::from("D:/bench-splat"));
        let ConsoleLaunch::Command { env, .. } = cfg.console_launch() else { panic!("not a command") };
        assert_eq!(env[1], ("BENCH_SPLAT_WORK_DIR".to_owned(), "D:/bench-splat".to_owned()));
        cfg.splat_work_dir = None;
        let spec = cfg.site_spec();
        let env: std::collections::HashMap<_, _> = spec.env.into_iter().collect();
        assert_eq!(env["BENCH_DEV"], "1");
        assert_eq!(env["BENCH_CONSOLE_URL"], "http://127.0.0.1:8791");
        assert!(spec.serve.1.contains(&"{port}".to_owned()) && spec.serve.1.contains(&"127.0.0.1".to_owned()));
    }

    #[test]
    fn tools_and_splat_work_dir_come_from_the_config() {
        let minimal: StationConfig = toml::from_str("checkout = 'C:/bb'").unwrap();
        assert!(minimal.tools && minimal.tools_command.is_empty() && minimal.splat_work_dir.is_none());
        let spec = minimal.tools_spec().unwrap();
        assert_eq!(spec.args, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "C:/bb\\scripts\\install-runner-tools.ps1", "-Root", "C:/bb"]);
        assert_eq!(spec.cwd, PathBuf::from("C:/bb"));
        assert_eq!(spec.env_remove, ["PSModulePath"]);

        let set: StationConfig = toml::from_str(
            "checkout = 'C:/bb'\nconsole_repo_root = 'D:/root'\nsplat_work_dir = 'D:/bench-splat'\ntools_command = ['mytool', '{script}', '--root={root}', '{checkout}']",
        )
        .unwrap();
        assert_eq!(set.splat_work_dir, Some(PathBuf::from("D:/bench-splat")));
        let spec = set.tools_spec().unwrap();
        assert!(spec.program.ends_with("mytool"));
        assert_eq!(spec.args[1], "--root=D:/root");
        assert_eq!(spec.args[2], "C:/bb");
        assert_eq!(set.console_env()[1], ("BENCH_SPLAT_WORK_DIR".to_owned(), "D:/bench-splat".to_owned()));
        assert_eq!(toml::from_str::<StationConfig>(&toml::to_string_pretty(&set).unwrap()).unwrap(), set);

        let upd: StationConfig = toml::from_str("checkout = 'C:/bb'\nupdate_command = ['mybuild', '{out}']").unwrap();
        assert_eq!(upd.update_command, ["mybuild", "{out}"]);
        assert!(minimal.update_command.is_empty());
        let off: StationConfig = toml::from_str("checkout = 'C:/bb'\ntools = false").unwrap();
        assert!(off.tools_spec().is_none());
    }

    #[test]
    fn finds_the_primary_checkout_from_inside_a_worktree() {
        let root = std::env::temp_dir().join(format!("bench-station-find-{}", std::process::id()));
        let wt = root.join(".worktrees").join("dev-station");
        for d in [&root, &wt] {
            std::fs::create_dir_all(d.join("apps").join("web")).unwrap();
            std::fs::create_dir_all(d.join("apps").join("console")).unwrap();
            std::fs::write(d.join("apps").join("web").join("package.json"), "{}").unwrap();
        }
        assert!(looks_like_checkout(&wt));
        assert_eq!(find_checkout_from([wt.join("apps").join("web").join("lib")]), Some(root.clone()));
        assert_eq!(find_checkout_from([root.join("apps")]), Some(root.clone()));
        // A worktree whose primary isn't a checkout serves itself.
        std::fs::remove_dir_all(root.join("apps")).unwrap();
        assert_eq!(find_checkout_from([wt.clone()]), Some(wt.clone()));
        let _ = std::fs::remove_dir_all(&root);
    }
}
