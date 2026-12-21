// User intent: a click-through window for the runner — fill in hub/token/folder once, then see status and start/stop/update without a terminal.
use crate::agent::{self, AgentConfig, Shared};
use crate::instance::{self, Claim, Instance};
use crate::progress::JobRow;
use crate::runner_view::{self, Form, RunnerAction, RunnerUi, RunnerView};
use crate::ui::{apply_theme, GROUND_5};
use crate::update;
use eframe::egui;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

const AUTOSTART_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const AUTOSTART_VALUE: &str = "BlenderBenchRunner";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// While the window is gone after a crash, the idle check (to restart the whole runner) runs this often.
pub(crate) const HEADLESS_POLL: Duration = Duration::from_secs(15);
/// After a failed relaunch, wait this long before trying again.
pub(crate) const RELAUNCH_RETRY: Duration = Duration::from_secs(300);

pub fn run(config_path: PathBuf) -> anyhow::Result<()> {
    crate::crash::mark_window_app();
    let log_file = std::fs::read_to_string(&config_path).ok().and_then(|t| toml::from_str::<AgentConfig>(&t).ok()).and_then(|c| agent::log_file(&c));
    let Some(instance) = claim_or_show(instance::RUNNER, "Blender-Bench Runner", log_file.as_deref())? else {
        return Ok(());
    };
    // Created outside the window so the agent outlives a window that dies.
    let shared = Shared::new();
    let agent_started = Arc::new(AtomicBool::new(false));
    let window = {
        let (shared, agent_started) = (shared.clone(), agent_started.clone());
        move || open_window(config_path, instance, shared, agent_started)
    };
    match guard_window(window) {
        Ok(closed) => closed,
        // 2026-11-29 11:24Z: egui-wgpu panicked mid-paint ("Failed to create staging buffer for index data", a GPU
        // allocation failing while evals and splat jobs share the GPU) and took the agent, and so the hub
        // connection, down with the window. The agent runs on its own thread: keep it going, and restart the
        // runner (window included) once the queue is idle, which never interrupts an eval.
        Err(panic) if agent_started.load(Ordering::Relaxed) => {
            shared.set_on_change(|| {});
            shared.log(format!(
                "the window crashed ({panic}); the agent keeps running without it and restarts the runner when the queue is idle"
            ));
            keep_headless(&shared, || shared.idle(), HEADLESS_POLL, RELAUNCH_RETRY, update::relaunch);
            std::process::exit(0);
        }
        Err(panic) => Err(anyhow::anyhow!("window crashed: {panic}")),
    }
}

/// Runs the window, turning a panic inside it (the renderer, a widget) into Err(message) instead of unwinding
/// through `main` and ending the process.
pub(crate) fn guard_window(window: impl FnOnce() -> anyhow::Result<()>) -> Result<anyhow::Result<()>, String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(window)).map_err(|p| {
        p.downcast_ref::<&str>()
            .map(|s| (*s).to_owned())
            .or_else(|| p.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "unknown panic".into())
    })
}

/// With the window gone: wait until `idle` (runner: no eval runs or queues; station: no build runs), then start a
/// fresh process (which adopts the running console and site) and return so the caller exits. A failed relaunch is
/// retried after `retry`. Lines go to `shared`'s log.
pub(crate) fn keep_headless(shared: &Shared, idle: impl Fn() -> bool, poll: Duration, retry: Duration, relaunch: impl Fn() -> anyhow::Result<()>) {
    loop {
        std::thread::sleep(poll);
        if !idle() {
            continue;
        }
        match relaunch() {
            Ok(()) => {
                shared.log("idle: restarting to bring the window back");
                return;
            }
            Err(e) => {
                shared.log(format!("could not restart after the window crashed: {e:#}; the services keep running"));
                std::thread::sleep(retry);
            }
        }
    }
}

fn open_window(config_path: PathBuf, instance: Instance, shared: Arc<Shared>, agent_started: Arc<AtomicBool>) -> anyhow::Result<()> {
    let existing = std::fs::read_to_string(&config_path)
        .ok()
        .and_then(|t| toml::from_str::<AgentConfig>(&t).ok());

    let mut viewport = egui::ViewportBuilder::default()
        .with_title("Blender-Bench Runner")
        .with_inner_size([560.0, 600.0])
        .with_min_inner_size([440.0, 360.0]);
    if let Some((x, y)) = dev_window_pos() {
        viewport = viewport.with_position([x, y]).with_active(false);
    }
    let options = eframe::NativeOptions { viewport, ..Default::default() };
    eframe::run_native(
        "Blender-Bench Runner",
        options,
        Box::new(move |cc| {
            apply_theme(&cc.egui_ctx);
            let ctx = cc.egui_ctx.clone();
            shared.set_on_change(move || ctx.request_repaint());
            let show = Arc::new(AtomicBool::new(false));
            listen_for_show(instance, show.clone(), cc.egui_ctx.clone());
            let mut app = RunnerApp::new(config_path, existing, shared, show, agent_started);
            if let Some(cfg) = app.config.clone() {
                app.start(cfg);
            }
            Ok(Box::new(app))
        }),
    )
    .map_err(|e| anyhow::anyhow!("window failed: {e}"))
}

/// Dev screenshots: BENCH_RUNNER_WINDOW_POS="x,y" places the window there (callers also keep it from taking focus).
pub(crate) fn dev_window_pos() -> Option<(f32, f32)> {
    std::env::var("BENCH_RUNNER_WINDOW_POS")
        .ok()
        .and_then(|v| v.split_once(',').and_then(|(x, y)| Some((x.trim().parse::<f32>().ok()?, y.trim().parse::<f32>().ok()?))))
}

/// Holds the instance port, or (when another window owns it) asks that window to come forward and returns None.
pub(crate) fn claim_or_show(name: &str, app: &str, log_file: Option<&Path>) -> anyhow::Result<Option<Instance>> {
    let why = match instance::claim(name) {
        Claim::Held(instance) => return Ok(Some(instance)),
        Claim::Taken if instance::send(name, "show") => return Ok(None),
        Claim::Taken => "another copy is running but does not answer; end bench-runner.exe in Task Manager and start it again".to_owned(),
        Claim::Failed(e) => format!("Windows refused its single-instance pipe {name}: {e}"),
    };
    let message = format!("{app} could not start: {why}");
    if let Some(path) = log_file {
        agent::append_log_file(path, &message);
    }
    rfd::MessageDialog::new().set_level(rfd::MessageLevel::Error).set_title(app).set_description(&message).show();
    anyhow::bail!(message)
}

pub(crate) fn listen_for_show(instance: Instance, show: Arc<AtomicBool>, ctx: egui::Context) {
    instance.listen(move |word| {
        if word == "show" {
            show.store(true, Ordering::Relaxed);
            ctx.request_repaint();
        }
    });
}

struct RunnerApp {
    config_path: PathBuf,
    config: Option<AgentConfig>,
    ui: RunnerUi,
    shared: Arc<Shared>,
    show: Arc<AtomicBool>,
    started: bool,
    /// Set once the agent thread runs; read after a window crash.
    agent_started: Arc<AtomicBool>,
    /// Preview textures by job id with the picture generation they were made from.
    textures: HashMap<String, (u64, egui::TextureHandle)>,
    /// The large texture of the job shown full screen (job id, picture generation).
    full_texture: Option<(String, u64, egui::TextureHandle)>,
}

impl RunnerApp {
    fn new(config_path: PathBuf, config: Option<AgentConfig>, shared: Arc<Shared>, show: Arc<AtomicBool>, agent_started: Arc<AtomicBool>) -> Self {
        let default_folder = config_path.parent().map(|d| d.display().to_string()).unwrap_or_default();
        let form = match &config {
            Some(c) => Form {
                hub_url: c.hub_url.clone(),
                token: c.runner_token.clone(),
                folder: c.runner_dir.as_ref().map(|d| d.display().to_string()).unwrap_or_default(),
            },
            None => Form {
                hub_url: "https://runner.example.invalid/hub".into(),
                token: String::new(),
                folder: default_folder,
            },
        };
        let ui = RunnerUi { form, autostart: autostart_enabled(AUTOSTART_VALUE), ..Default::default() };
        Self { config_path, config, ui, shared, show, started: false, agent_started, textures: HashMap::new(), full_texture: None }
    }

    fn start(&mut self, cfg: AgentConfig) {
        if self.started {
            return;
        }
        self.started = true;
        self.agent_started.store(true, Ordering::Relaxed);
        let shared = self.shared.clone();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
            if let Err(e) = rt.block_on(agent::run(cfg, shared.clone())) {
                shared.log(format!("runner stopped: {e:#}"));
            }
        });
    }

    /// Validates the form into a config, or explains what's missing.
    fn form_config(&self) -> Result<AgentConfig, String> {
        let hub_url = self.ui.form.hub_url.trim().trim_end_matches('/').to_owned();
        if !(hub_url.starts_with("https://") || hub_url.starts_with("http://")) {
            return Err("Hub URL must start with https://".into());
        }
        let token = self.ui.form.token.trim().to_owned();
        if token.is_empty() {
            return Err("Paste this runner's token from the hub.".into());
        }
        let folder = self.ui.form.folder.trim();
        let runner_dir = if folder.is_empty() {
            None
        } else {
            let dir = PathBuf::from(folder);
            if !dir.join("setup-and-start-runner.ps1").exists() {
                return Err("That folder has no setup-and-start-runner.ps1. Pick the extracted runner package.".into());
            }
            Some(dir)
        };
        let old = self.config.as_ref();
        Ok(AgentConfig {
            hub_url,
            runner_token: token,
            console_url: old.map(|c| c.console_url.clone()).unwrap_or_else(agent::default_console_url),
            console_token: old.and_then(|c| c.console_token.clone()),
            runner_dir,
            auto_update: old.map_or(true, |c| c.auto_update),
        })
    }

    fn save(&self, cfg: &AgentConfig) -> Result<(), String> {
        let text = toml::to_string_pretty(cfg).map_err(|e| e.to_string())?;
        std::fs::write(&self.config_path, text).map_err(|e| format!("Could not save {}: {e}", self.config_path.display()))
    }

    /// Keep the texture for a job in step with the newest decoded picture (created or replaced only on change).
    fn sync_texture(&mut self, ctx: &egui::Context, row: &JobRow) {
        let Some(thumb) = self.shared.thumb(&row.id) else { return };
        if self.textures.get(&row.id).is_some_and(|(gen, _)| *gen == thumb.gen) {
            return;
        }
        let image = egui::ColorImage::from_rgba_unmultiplied([thumb.width, thumb.height], &thumb.rgba);
        let handle = ctx.load_texture(format!("job-preview-{}", row.id), image, egui::TextureOptions::LINEAR);
        self.textures.insert(row.id.clone(), (thumb.gen, handle));
    }

    /// Keep the full-screen texture in step with the large picture; dropped when the view closes.
    fn sync_full_texture(&mut self, ctx: &egui::Context) {
        let Some(id) = self.ui.zoom.as_ref().map(|r| r.id.clone()) else {
            self.full_texture = None;
            return;
        };
        if self.full_texture.as_ref().is_some_and(|(held, ..)| held != &id) {
            self.full_texture = None;
        }
        let Some(picture) = self.shared.full_picture(&id) else { return };
        if self.full_texture.as_ref().is_some_and(|(_, gen, _)| *gen == picture.gen) {
            return;
        }
        let image = egui::ColorImage::from_rgba_unmultiplied([picture.width, picture.height], &picture.rgba);
        let handle = ctx.load_texture("job-picture-full", image, egui::TextureOptions::LINEAR);
        self.full_texture = Some((id, picture.gen, handle));
    }

    /// The textures to draw with: every job's small one, the full-screen job's large one in its place.
    fn draw_textures(&self) -> HashMap<String, egui::TextureHandle> {
        let mut out: HashMap<_, _> = self.textures.iter().map(|(k, (_, t))| (k.clone(), t.clone())).collect();
        if let Some((id, _, t)) = &self.full_texture {
            out.insert(id.clone(), t.clone());
        }
        out
    }

    /// Reads what the window shows from the runner's shared state and the preview pictures.
    fn view(&mut self, ctx: &egui::Context) -> RunnerView {
        let s = &self.shared;
        let jobs = s.jobs();
        self.textures.retain(|id, _| jobs.iter().any(|r| &r.id == id && !r.queued));
        for row in jobs.iter().filter(|r| !r.queued) {
            self.sync_texture(ctx, row);
        }
        let s = &self.shared;
        RunnerView {
            version: update::VERSION.to_owned(),
            setup: self.config.is_none(),
            started: self.started,
            enabled: s.is_enabled(),
            hub_online: s.hub_online.load(Ordering::Relaxed),
            console_up: s.console_up.load(Ordering::Relaxed),
            running: s.evals_running.load(Ordering::Relaxed),
            pending: s.evals_pending.load(Ordering::Relaxed),
            has_console: self.config.as_ref().is_some_and(|c| c.runner_dir.is_some()),
            jobs,
            log_lines: if self.ui.show_logs { s.log_lines() } else { Vec::new() },
        }
    }

    fn apply(&mut self, action: RunnerAction) {
        match action {
            RunnerAction::Connect => match self.form_config().and_then(|cfg| self.save(&cfg).map(|_| cfg)) {
                Ok(cfg) => {
                    self.ui.error = None;
                    self.config = Some(cfg.clone());
                    self.start(cfg);
                }
                Err(e) => self.ui.error = Some(e),
            },
            RunnerAction::Start => self.shared.set_enabled(true),
            RunnerAction::Stop => self.shared.set_enabled(false),
            RunnerAction::CheckUpdate => {
                let (cfg, shared) = (self.config.clone(), self.shared.clone());
                if let Some(cfg) = cfg {
                    std::thread::spawn(move || {
                        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
                        if rt.block_on(agent::try_update(&reqwest::Client::new(), &cfg, &shared)) == agent::UpdateResult::Exit {
                            std::process::exit(0);
                        }
                    });
                }
            }
            RunnerAction::SetAutostart(on) => {
                self.ui.autostart = on;
                if let Err(e) = set_autostart(AUTOSTART_VALUE, on, &[]) {
                    self.ui.error = Some(e);
                    self.ui.autostart = autostart_enabled(AUTOSTART_VALUE);
                }
            }
            RunnerAction::SaveAndRestart => match self.form_config().and_then(|cfg| self.save(&cfg)) {
                Ok(()) => {
                    self.shared.kill_console();
                    if update::relaunch().is_ok() {
                        std::process::exit(0);
                    }
                    self.ui.error = Some("Saved, but restart failed; close and reopen the runner.".into());
                }
                Err(e) => self.ui.error = Some(e),
            },
            RunnerAction::BrowseFolder => {
                if let Some(dir) = rfd::FileDialog::new().set_title("Runner package folder").pick_folder() {
                    self.ui.form.folder = dir.display().to_string();
                }
            }
            RunnerAction::OpenPicture(id) => self.shared.set_full_view(Some(id)),
            RunnerAction::ClosePicture => self.shared.set_full_view(None),
            RunnerAction::Quit => {
                self.shared.kill_console();
                std::process::exit(0);
            }
        }
    }
}

impl eframe::App for RunnerApp {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        // Closing hides to the taskbar; the runner keeps working. Quit is explicit.
        if ctx.input(|i| i.viewport().close_requested()) && self.started {
            ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(true));
        }
        if self.show.swap(false, Ordering::Relaxed) {
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
        }
        // Status comes from background polling; refresh at least every second.
        ctx.request_repaint_after(Duration::from_secs(1));

        let view = self.view(&ctx);
        self.sync_full_texture(&ctx);
        let textures = self.draw_textures();
        let mut ui_state = std::mem::take(&mut self.ui);
        let mut actions = Vec::new();
        egui::CentralPanel::default().frame(egui::Frame::new().fill(GROUND_5).inner_margin(20.0)).show(ui, |ui| {
            // The full-screen picture sizes itself to the window; only the status page scrolls.
            if ui_state.zoom.is_some() {
                actions = runner_view::draw(ui, &view, &mut ui_state, &textures);
            } else {
                egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                    actions = runner_view::draw(ui, &view, &mut ui_state, &textures);
                });
            }
        });
        self.ui = ui_state;
        for action in actions {
            match &action {
                RunnerAction::OpenPicture(_) => ctx.send_viewport_cmd(egui::ViewportCommand::Fullscreen(true)),
                RunnerAction::ClosePicture => ctx.send_viewport_cmd(egui::ViewportCommand::Fullscreen(false)),
                _ => {}
            }
            self.apply(action);
        }
    }
}

fn reg(args: &[&str]) -> std::io::Result<std::process::Output> {
    let mut cmd = std::process::Command::new("reg");
    cmd.args(args);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
    cmd.output()
}

pub(crate) fn autostart_enabled(value: &str) -> bool {
    reg(&["query", AUTOSTART_KEY, "/v", value]).is_ok_and(|o| o.status.success())
}

/// Registers (or removes) this exe under `value` in the per-user Run key, started with `args`.
pub(crate) fn set_autostart(value: &str, on: bool, args: &[String]) -> Result<(), String> {
    let out = if on {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut data = format!("\"{}\"", exe.display());
        for a in args {
            data.push_str(&if a.contains(' ') { format!(" \"{a}\"") } else { format!(" {a}") });
        }
        reg(&["add", AUTOSTART_KEY, "/v", value, "/t", "REG_SZ", "/d", &data, "/f"])
    } else {
        reg(&["delete", AUTOSTART_KEY, "/v", value, "/f"])
    };
    match out {
        Ok(o) if o.status.success() => Ok(()),
        Ok(o) => Err(format!("Could not change autostart: {}", String::from_utf8_lossy(&o.stderr).trim())),
        Err(e) => Err(format!("Could not change autostart: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;

    #[test]
    fn a_window_panic_comes_back_as_an_error_not_an_unwind() {
        let crashed = guard_window(|| panic!("Failed to create staging buffer for index data. Index count: 42"));
        assert!(crashed.unwrap_err().contains("staging buffer"));
        let formatted = guard_window(|| panic!("{} buffers", 3));
        assert_eq!(formatted.unwrap_err(), "3 buffers");
        assert!(guard_window(|| Ok(())).unwrap().is_ok());
    }

    /// After a window crash the agent keeps running; the runner restarts (window included) only once no eval runs
    /// or queues, and a failed restart is retried instead of giving up.
    #[test]
    fn headless_agent_waits_for_idle_and_retries_a_failed_relaunch() {
        let shared = Shared::new();
        shared.evals_running.store(1, Ordering::Relaxed);
        let calls = Arc::new(AtomicU32::new(0));
        let worker = {
            let (shared, calls) = (shared.clone(), calls.clone());
            std::thread::spawn(move || {
                keep_headless(&shared, || shared.idle(), Duration::from_millis(10), Duration::from_millis(10), || {
                    if calls.fetch_add(1, Ordering::Relaxed) == 0 {
                        anyhow::bail!("spawn failed")
                    }
                    Ok(())
                })
            })
        };
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(calls.load(Ordering::Relaxed), 0, "relaunched while an eval ran");
        assert!(!worker.is_finished());
        shared.evals_running.store(0, Ordering::Relaxed);
        worker.join().unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 2);
        let logs = shared.log_lines();
        assert!(logs.iter().any(|l| l.contains("could not restart after the window crashed") && l.contains("spawn failed")), "{logs:#?}");
        assert!(logs.last().unwrap().contains("idle: restarting to bring the window back"));
    }
}
