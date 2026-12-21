// User intent: the dev station's window -- like the runner window, but for the dev PC: the LAN link and QR code for
// a phone or tablet, every local service with its controls, the runners and hub, and logs, without ever taking focus.
// The window is a thin shell: view.rs captures what to show, draw.rs draws it, actions.rs applies the clicks.
pub mod actions;
pub mod attention;
pub mod draw;
pub mod fixtures;
pub mod view;

use crate::gui::{autostart_enabled, claim_or_show, dev_window_pos, guard_window, keep_headless, HEADLESS_POLL, RELAUNCH_RETRY};
use crate::instance::{self, Instance};
use crate::station::{self, Station, StationConfig};
use crate::ui::apply_theme;
use crate::update;
use actions::{apply, ApplyCtx, UiState};
use eframe::egui::{self, Color32, CornerRadius};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use view::{capture, StationView, ViewCache};

pub(crate) const AUTOSTART_VALUE: &str = "BlenderBenchStation";
/// Bytes read from the end of a log file for its pane.
const PANE_TAIL_BYTES: u64 = 96 << 10;
const PANE_LINES: usize = 400;

pub(crate) type StationSlot = Arc<Mutex<Option<Arc<Station>>>>;

/// Asks the running station to do `word` ("rebuild" the site, "update" itself): `bench-runner station --rebuild` and
/// `--update`, e.g. from a post-merge hook or install-station.ps1.
pub fn ask_instance(word: &str, what: &str) -> anyhow::Result<()> {
    if instance::send(&instance::station_name(), word) {
        println!("asked the running station to {what}; see its log");
        Ok(())
    } else {
        anyhow::bail!("no station is running")
    }
}

pub fn run(config_path: PathBuf, minimized: bool) -> anyhow::Result<()> {
    crate::crash::mark_window_app();
    let cfg = station::load_config(&config_path).or_else(|| station::find_checkout().map(StationConfig::for_checkout));
    let log_file = cfg.as_ref().map(|c| c.state_dir().join(station::STATION_LOG));
    let Some(instance) = claim_or_show(&instance::station_name(), "Blender-Bench Station", log_file.as_deref())? else {
        return Ok(());
    };
    let station: StationSlot = Arc::default();
    // Services start before (and outside) the window, so a window that dies leaves them running.
    if let Some(cfg) = cfg.clone().filter(|c| c.check().is_ok()) {
        if !config_path.exists() {
            let _ = station::save_config(&config_path, &cfg);
        }
        *station.lock().unwrap() = Some(Station::start(cfg, config_path.clone()));
    }
    let window = {
        let station = station.clone();
        move || open_window(config_path, cfg, instance, station, minimized)
    };
    match guard_window(window) {
        Ok(closed) => {
            if let Some(st) = station.lock().unwrap().as_ref() {
                st.log.log(format!("the window closed ({closed:?})"));
            }
            closed
        }
        Err(panic) => {
            let Some(st) = station.lock().unwrap().clone() else {
                return Err(anyhow::anyhow!("window crashed: {panic}"));
            };
            st.set_on_change(|| {});
            st.log.log(format!("the window crashed ({panic}); the services keep running and the station restarts when no build runs"));
            keep_headless(&st.log, || st.idle(), HEADLESS_POLL, RELAUNCH_RETRY, relaunch_quietly);
            std::process::exit(0);
        }
    }
}

/// Starts a fresh station minimized (it adopts the running console and site); the caller exits.
fn relaunch_quietly() -> anyhow::Result<()> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    if !args.iter().any(|a| a == "--minimized") {
        args.push("--minimized".into());
    }
    std::process::Command::new(std::env::current_exe()?)
        .args(args)
        .env(update::RELAUNCH_ENV, "1")
        .env_remove("BENCH_STATION_TEST_WINDOW_PANIC")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    Ok(())
}

fn open_window(config_path: PathBuf, cfg: Option<StationConfig>, instance: Instance, station: StationSlot, minimized: bool) -> anyhow::Result<()> {
    // Never activated on creation: the station starts with Windows and restarts itself while the user works.
    let zoom = station::clamp_zoom(cfg.as_ref().and_then(|c| c.zoom));
    // The window is sized for the zoom, so the page opens at the width it was designed for (never taller than a
    // 1080p screen).
    let mut viewport = egui::ViewportBuilder::default()
        .with_title("Blender-Bench Station")
        .with_inner_size([(760.0 * zoom).min(1500.0), (900.0 * zoom).min(1000.0)])
        .with_min_inner_size([640.0, 480.0])
        .with_active(false);
    // Started minimized (with Windows, or after a crash): created off-screen, then minimized in place without ever
    // being shown or activated (egui has no "start minimized"); see minimize_quietly.
    let normal_pos = dev_window_pos();
    if minimized {
        viewport = viewport.with_position([-32000.0, -32000.0]);
    } else if let Some((x, y)) = normal_pos {
        viewport = viewport.with_position([x, y]);
    }
    let options = eframe::NativeOptions { viewport, ..Default::default() };
    eframe::run_native(
        "Blender-Bench Station",
        options,
        Box::new(move |cc| {
            apply_theme(&cc.egui_ctx);
            // Zoom is the station's own: Ctrl +/-/0 below, remembered in the config (egui's would reset to 100%).
            cc.egui_ctx.set_zoom_factor(zoom);
            cc.egui_ctx.options_mut(|o| o.zoom_with_keyboard = false);
            let show = Arc::new(AtomicBool::new(false));
            {
                let (show, ctx, station) = (show.clone(), cc.egui_ctx.clone(), station.clone());
                instance.listen(move |word| match word {
                    "show" => {
                        show.store(true, Ordering::Relaxed);
                        ctx.request_repaint();
                    }
                    other => {
                        let st = station.lock().unwrap().clone();
                        if let Some(st) = st {
                            st.on_command(other);
                        }
                    }
                });
            }
            if let Some(st) = station.lock().unwrap().as_ref() {
                let ctx = cc.egui_ctx.clone();
                st.set_on_change(move || ctx.request_repaint());
            }
            let mut app = StationApp::new(config_path, cfg, station, show);
            app.hwnd = window_handle(cc);
            app.minimize = minimized.then(|| normal_pos.map_or((120, 120), |(x, y)| (x as i32, y as i32)));
            Ok(Box::new(app))
        }),
    )
    .map_err(|e| anyhow::anyhow!("window failed: {e}"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pane {
    Station,
    Console,
    Site,
    Build,
}

pub struct FileTail {
    pub path: PathBuf,
    pub read_at: Option<Instant>,
    pub lines: Vec<String>,
}

struct StationApp {
    config_path: PathBuf,
    station: StationSlot,
    show: Arc<AtomicBool>,
    ui: UiState,
    cache: ViewCache,
    hwnd: Option<isize>,
    /// Minimize on the next frames, restoring later to this position.
    minimize: Option<(i32, i32)>,
    frames: u32,
    /// A zoom key pressed since the last drawn frame.
    zoom_key: Option<actions::ZoomStep>,
    /// The first-frames check that the window fits the screen has run.
    fitted: bool,
}

impl StationApp {
    fn new(config_path: PathBuf, cfg: Option<StationConfig>, station: StationSlot, show: Arc<AtomicBool>) -> Self {
        let checkout_field = cfg.as_ref().map(|c| c.checkout.display().to_string()).unwrap_or_default();
        let mut ui = UiState::new(checkout_field, autostart_enabled(AUTOSTART_VALUE));
        if let (Some(c), false) = (&cfg, station.lock().unwrap().is_some()) {
            ui.error = c.check().err();
        }
        Self { config_path, station, show, ui, cache: ViewCache::new(), hwnd: None, minimize: None, frames: 0, zoom_key: None, fitted: false }
    }

    fn station(&self) -> Option<Arc<Station>> {
        self.station.lock().unwrap().clone()
    }
}

impl eframe::App for StationApp {
    /// Runs even while the window is minimized (`ui` doesn't), so a second launch can always bring it back.
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.frames += 1;
        // Lets a test crash the window on purpose (the services must outlive it); never set in normal use.
        if self.frames == 120 && std::env::var_os("BENCH_STATION_TEST_WINDOW_PANIC").is_some() {
            panic!("window panic asked for by BENCH_STATION_TEST_WINDOW_PANIC");
        }
        // eframe shows the window after its first paint; minimize it right after that, off-screen and inactive.
        if self.frames >= 2 {
            if let (Some(pos), Some(hwnd)) = (self.minimize.take(), self.hwnd) {
                minimize_quietly(hwnd, pos);
            }
        }
        // Closing hides to the taskbar; the services keep running. Quit is explicit.
        if ctx.input(|i| i.viewport().close_requested()) && self.station().is_some() {
            ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(true));
        }
        self.zoom_key = self.zoom_key.or_else(|| zoom_key_pressed(ctx));
        // A window made for the zoom can be taller than the screen (OS scaling above 100%): once the monitor is
        // known, shrink it to fit, so Logs and This station are never under the taskbar. Not while minimized.
        if !self.fitted && self.frames >= 3 && self.minimize.is_none() {
            let (inner, monitor, minimized) = ctx.input(|i| (i.viewport().inner_rect, i.viewport().monitor_size, i.viewport().minimized));
            if let (Some(inner), Some(monitor), Some(false) | None) = (inner, monitor, minimized) {
                self.fitted = true;
                if let Some(size) = fit_to_monitor(inner.size(), monitor, ctx.pixels_per_point()) {
                    ctx.send_viewport_cmd(egui::ViewportCommand::InnerSize(size));
                }
            }
        }
        // Only a second launch of the exe by the user brings the window forward.
        if self.show.swap(false, Ordering::Relaxed) {
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
        }
        ctx.request_repaint_after(Duration::from_secs(1));
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        let st = self.station();
        let mut view: StationView = match &st {
            Some(st) => capture(st, &mut self.cache, self.ui.pane, &self.config_path),
            None => StationView::setup(update::VERSION, self.ui.error.take()),
        };
        view.zoom = ctx.zoom_factor();
        let mut actions: Vec<actions::Action> = self.zoom_key.take().map(actions::Action::Zoom).into_iter().collect();
        egui::CentralPanel::default().frame(egui::Frame::new().fill(crate::ui::GROUND_5).inner_margin(24.0)).show(ui, |ui| {
            actions.extend(draw::draw(ui, &view, &mut self.ui, true));
        });
        for action in actions {
            let mut cx = ApplyCtx { config_path: &self.config_path, cache: &mut self.cache, station_slot: &self.station, egui: &ctx };
            apply(st.as_ref(), &mut self.ui, &mut cx, action);
        }
    }
}

/// The window size (egui points) that fits a monitor of `monitor` points at `ppp` pixels per point, leaving room for the
/// taskbar and the title bar; None when the window already fits.
pub fn fit_to_monitor(inner: egui::Vec2, monitor: egui::Vec2, ppp: f32) -> Option<egui::Vec2> {
    let ppp = ppp.max(0.5);
    let cap = egui::vec2(monitor.x - 40.0 / ppp, monitor.y - 110.0 / ppp);
    let fit = egui::vec2(inner.x.min(cap.x), inner.y.min(cap.y));
    (fit != inner).then_some(fit)
}

/// Ctrl + (or =), Ctrl -, Ctrl 0.
fn zoom_key_pressed(ctx: &egui::Context) -> Option<actions::ZoomStep> {
    use actions::ZoomStep;
    ctx.input(|i| {
        if !i.modifiers.command {
            None
        } else if i.key_pressed(egui::Key::Plus) || i.key_pressed(egui::Key::Equals) {
            Some(ZoomStep::In)
        } else if i.key_pressed(egui::Key::Minus) {
            Some(ZoomStep::Out)
        } else if i.key_pressed(egui::Key::Num0) {
            Some(ZoomStep::Reset)
        } else {
            None
        }
    })
}

/// Dark modules on white with a quiet zone, whole pixels per module so phones scan it reliably.
pub(crate) fn qr_ui(ui: &mut egui::Ui, text: &str, max: f32) {
    let Ok(code) = qrcode::QrCode::new(text.as_bytes()) else { return };
    let n = code.width();
    let total = n + 4;
    let module = (max / total as f32).floor().max(1.0);
    let size = module * total as f32;
    let (rect, _) = ui.allocate_exact_size(egui::vec2(size, size), egui::Sense::hover());
    let painter = ui.painter();
    painter.rect_filled(rect, CornerRadius::same(4), Color32::WHITE);
    for (i, c) in code.to_colors().iter().enumerate() {
        if *c == qrcode::Color::Dark {
            let (x, y) = ((i % n + 2) as f32, (i / n + 2) as f32);
            let min = rect.min + egui::vec2(x * module, y * module);
            painter.rect_filled(egui::Rect::from_min_size(min, egui::vec2(module, module)), CornerRadius::ZERO, Color32::BLACK);
        }
    }
}

/// Re-reads the end of `path` at most once a second.
pub(crate) fn refresh_tail(tail: &mut FileTail, path: PathBuf) {
    if tail.path == path && tail.read_at.is_some_and(|t| t.elapsed() < Duration::from_secs(1)) {
        return;
    }
    tail.lines = read_tail(&path, PANE_TAIL_BYTES, PANE_LINES);
    tail.path = path;
    tail.read_at = Some(Instant::now());
}

pub(crate) fn read_tail(path: &Path, max_bytes: u64, max_lines: usize) -> Vec<String> {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(path) else { return Vec::new() };
    let len = f.metadata().map_or(0, |m| m.len());
    let start = len.saturating_sub(max_bytes);
    if f.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    let _ = f.take(max_bytes).read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<String> = text.lines().skip(usize::from(start > 0)).map(strip_ansi).collect();
    let drop = lines.len().saturating_sub(max_lines);
    lines.drain(..drop);
    lines
}

/// Next prints colour codes; the pane shows plain text.
fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

fn window_handle(cc: &eframe::CreationContext<'_>) -> Option<isize> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    match cc.window_handle().ok()?.as_raw() {
        RawWindowHandle::Win32(h) => Some(h.hwnd.get()),
        _ => None,
    }
}

/// Minimizes without activating anything (SW_SHOWMINNOACTIVE keeps the user's window active) and sets where the
/// window comes back when restored.
fn minimize_quietly(hwnd: isize, (x, y): (i32, i32)) {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowPlacement, GetWindowRect, SetWindowPlacement, SW_SHOWMINNOACTIVE, WINDOWPLACEMENT};
    let hwnd = hwnd as windows_sys::Win32::Foundation::HWND;
    // SAFETY: plain Win32 calls on our own live window with properly sized structs.
    unsafe {
        let mut rect: RECT = std::mem::zeroed();
        GetWindowRect(hwnd, &mut rect);
        let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
        let mut wp: WINDOWPLACEMENT = std::mem::zeroed();
        wp.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
        if GetWindowPlacement(hwnd, &mut wp) == 0 {
            return;
        }
        wp.showCmd = SW_SHOWMINNOACTIVE as u32;
        wp.rcNormalPosition = RECT { left: x, top: y, right: x + w, bottom: y + h };
        SetWindowPlacement(hwnd, &wp);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panes_show_the_end_of_a_log_without_colour_codes() {
        let dir = std::env::temp_dir().join(format!("bench-station-tail-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("build.log");
        let mut text = String::new();
        for i in 0..1000 {
            text.push_str(&format!("\u{1b}[32mline {i}\u{1b}[39m\n"));
        }
        std::fs::write(&path, text).unwrap();
        let lines = read_tail(&path, 4096, 50);
        assert_eq!(lines.len(), 50);
        assert_eq!(lines.last().unwrap(), "line 999");
        assert!(lines.iter().all(|l| l.starts_with("line ")), "{lines:?}");
        assert!(read_tail(&dir.join("missing.log"), 4096, 50).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 1920x1080 at 100% and 125% OS scaling, window opened at the default 150% zoom (760 x 667 points, tall enough to
    /// reach the taskbar): shrunk to clear the taskbar; a window that fits is left alone.
    #[test]
    fn the_window_is_shrunk_to_fit_the_screen() {
        use egui::vec2;
        let inner = vec2(760.0, 667.0);
        let at_100 = fit_to_monitor(inner, vec2(1280.0, 720.0), 1.5).expect("too tall");
        assert!(at_100.y * 1.5 <= 1080.0 - 110.0 + 0.5 && at_100.x == 760.0, "{at_100:?}");
        let at_125 = fit_to_monitor(inner, vec2(1024.0, 576.0), 1.875).expect("too tall");
        assert!(at_125.y * 1.875 <= 1080.0 - 110.0 + 0.5, "{at_125:?}");
        assert_eq!(fit_to_monitor(vec2(760.0, 500.0), vec2(1280.0, 720.0), 1.5), None);
        let narrow = fit_to_monitor(vec2(1200.0, 500.0), vec2(1000.0, 720.0), 1.0).unwrap();
        assert!(narrow.x <= 960.0 + 0.5);
    }

    #[test]
    fn durations_read_plainly() {
        assert_eq!(view::clock(Duration::from_secs(190)), "3:10");
        assert_eq!(view::ago(0), "an earlier station");
    }
}
