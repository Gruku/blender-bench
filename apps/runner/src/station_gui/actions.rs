// User intent: every click in the station window becomes one named Action, applied in one place, so the draw step
// never touches the running station and every control can be tested by clicking it in an offscreen window.
use super::{view::ViewCache, Pane, StationSlot};
use crate::station::{self, publish::PublishPlan, web::SiteCmd, Station};
use std::{path::PathBuf, sync::Arc, time::Instant};

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Site(SiteCmd),
    RestartConsole,
    StopConsole,
    StartConsole,
    /// Restart or Stop pressed while evals run or queue: ask first.
    OpenConsoleConfirm(ConsoleOp),
    ConfirmConsole,
    CancelConsole,
    /// Passive splatting off (no confirm needed) or on after the confirm panel.
    SetBackfill(bool),
    /// Turning it on uses this PC's GPU whenever the queue is idle: ask first.
    OpenBackfillConfirm,
    CancelBackfill,
    /// Open a log pane (and the logs area if it was closed).
    ShowLog(Pane),
    OpenFolder(String),
    Zoom(ZoomStep),
    OpenPublishConfirm { dry_run: bool },
    CheckPublishAgain,
    StartPublish,
    CancelPublish,
    OpenUpdateConfirm,
    CheckUpdateAgain,
    StartUpdate,
    CancelUpdate,
    SetLan(bool),
    AddFirewallRule,
    OpenUrl(String),
    /// Quit with nothing running, or after the confirm panel.
    Quit,
    OpenQuitConfirm,
    CancelQuit,
    SetAutostart(bool),
    /// First run: start the station on the checkout typed in the field.
    StartStation,
    BrowseCheckout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsoleOp {
    Restart,
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZoomStep {
    In,
    Out,
    /// Back to the default (150%).
    Reset,
}

/// The confirm step of "Publish to runners": the plan as read when the button was pressed.
#[derive(Debug, Clone)]
pub struct PublishConfirm {
    pub plan: PublishPlan,
    pub dry_run: bool,
    /// An off-master real publish needs this ticked.
    pub ack: bool,
}

/// What only the window knows: which pane is open, what is typed, which confirm step is open.
pub struct UiState {
    pub pane: Pane,
    pub show_logs: bool,
    pub autostart: bool,
    pub checkout_field: String,
    pub error: Option<String>,
    pub publish_confirm: Option<PublishConfirm>,
    pub publish_error: Option<String>,
    pub update_confirm: bool,
    pub update_error: Option<String>,
    pub quit_confirm: bool,
    pub console_confirm: Option<ConsoleOp>,
    pub backfill_confirm: bool,
    /// The console confirm was opened from the Console row in This PC (so it shows there, next to its button), not from Needs you.
    pub console_confirm_in_row: bool,
}

impl UiState {
    pub fn new(checkout_field: String, autostart: bool) -> Self {
        Self {
            pane: Pane::Station,
            show_logs: true,
            autostart,
            checkout_field,
            error: None,
            publish_confirm: None,
            publish_error: None,
            update_confirm: false,
            update_error: None,
            quit_confirm: false,
            console_confirm: None,
            backfill_confirm: false,
            console_confirm_in_row: false,
        }
    }
}

/// Everything apply needs besides the station: where the config lives and the cache the view keeps.
pub struct ApplyCtx<'a> {
    pub config_path: &'a std::path::Path,
    pub cache: &'a mut ViewCache,
    pub station_slot: &'a StationSlot,
    pub egui: &'a eframe::egui::Context,
}

/// Applies one action. Errors from the station become the matching section's error line in UiState.
pub fn apply(st: Option<&Arc<Station>>, ui: &mut UiState, cx: &mut ApplyCtx<'_>, action: Action) {
    match (action, st) {
        (Action::StartStation, None) => start_station(ui, cx),
        (Action::BrowseCheckout, _) => {
            if let Some(dir) = rfd::FileDialog::new().set_title("Blender-Bench checkout").pick_folder() {
                ui.checkout_field = dir.display().to_string();
            }
        }
        (Action::OpenUrl(url) | Action::OpenFolder(url), _) => open_in_browser(&url),
        (Action::Zoom(step), st) => zoom(st, cx, step),
        (Action::ShowLog(pane), _) => {
            ui.pane = pane;
            ui.show_logs = true;
        }
        (Action::SetAutostart(on), _) => {
            let mut args = vec!["station".to_owned(), "--minimized".to_owned()];
            if cx.config_path != station::default_config_path() {
                args.push("--config".into());
                args.push(cx.config_path.display().to_string());
            }
            if let Err(e) = crate::gui::set_autostart(super::AUTOSTART_VALUE, on, &args) {
                ui.error = Some(e);
            }
            ui.autostart = crate::gui::autostart_enabled(super::AUTOSTART_VALUE);
        }
        (_, None) => {}
        (Action::Site(cmd), Some(st)) => {
            if let Err(e) = st.site_cmd(cmd) {
                ui.error = Some(e);
            }
        }
        (Action::RestartConsole, Some(st)) => {
            ui.console_confirm = None;
            st.restart_console();
        }
        (Action::StopConsole, Some(st)) => {
            ui.console_confirm = None;
            st.console.set_enabled(false);
        }
        (Action::OpenConsoleConfirm(op), Some(_)) => ui.console_confirm = Some(op),
        (Action::CancelConsole, Some(_)) => ui.console_confirm = None,
        (Action::ConfirmConsole, Some(st)) => match ui.console_confirm.take() {
            Some(ConsoleOp::Restart) => st.restart_console(),
            Some(ConsoleOp::Stop) => st.console.set_enabled(false),
            None => {}
        },
        (Action::StartConsole, Some(st)) => st.console.set_enabled(true),
        (Action::OpenBackfillConfirm, Some(_)) => ui.backfill_confirm = true,
        (Action::CancelBackfill, Some(_)) => ui.backfill_confirm = false,
        (Action::SetBackfill(on), Some(st)) => {
            ui.backfill_confirm = false;
            if let Err(e) = st.set_backfill(on) {
                ui.error = Some(e);
            }
        }
        (Action::OpenPublishConfirm { dry_run }, Some(st)) => {
            ui.publish_error = None;
            ui.publish_confirm = Some(PublishConfirm { plan: st.publish_plan(), dry_run, ack: false });
        }
        (Action::CheckPublishAgain, Some(st)) => {
            if let Some(c) = ui.publish_confirm.as_mut() {
                c.plan = st.publish_plan();
            }
        }
        (Action::StartPublish, Some(st)) => {
            if let Some(c) = ui.publish_confirm.clone() {
                match st.start_publish(c.dry_run, c.ack) {
                    Ok(()) => {
                        ui.publish_error = None;
                        ui.publish_confirm = None;
                    }
                    Err(e) => ui.publish_error = Some(e),
                }
            }
        }
        (Action::CancelPublish, Some(_)) => ui.publish_confirm = None,
        (Action::OpenUpdateConfirm, Some(st)) => {
            ui.update_error = None;
            cx.cache.update_plan = Some((Instant::now(), st.update_plan()));
            ui.update_confirm = true;
        }
        (Action::CheckUpdateAgain, Some(_)) => cx.cache.update_plan = None,
        (Action::StartUpdate, Some(st)) => match st.start_self_update() {
            Ok(()) => {
                ui.update_error = None;
                ui.update_confirm = false;
            }
            Err(e) => ui.update_error = Some(e),
        },
        (Action::CancelUpdate, Some(_)) => ui.update_confirm = false,
        (Action::SetLan(on), Some(st)) => {
            if let Err(e) = st.set_lan(on) {
                ui.error = Some(e);
            }
        }
        (Action::AddFirewallRule, Some(st)) => st.add_firewall_rule(),
        (Action::OpenQuitConfirm, Some(_)) => ui.quit_confirm = true,
        (Action::CancelQuit, Some(_)) => ui.quit_confirm = false,
        (Action::Quit, Some(st)) => {
            st.quit();
            std::process::exit(0);
        }
        (Action::StartStation, Some(_)) => {}
    }
}

/// Zooms the window one step (or back to the default) and remembers it in the config.
fn zoom(st: Option<&Arc<Station>>, cx: &mut ApplyCtx<'_>, step: ZoomStep) {
    let now = cx.egui.zoom_factor();
    let next = match step {
        ZoomStep::In => now + 0.1,
        ZoomStep::Out => now - 0.1,
        ZoomStep::Reset => station::DEFAULT_ZOOM,
    };
    let next = station::clamp_zoom(Some(next));
    cx.egui.set_zoom_factor(next);
    match st {
        Some(st) => st.set_zoom(next),
        None => {
            if let Some(mut cfg) = station::load_config(cx.config_path) {
                cfg.zoom = Some(next);
                let _ = station::save_config(cx.config_path, &cfg);
            }
        }
    }
}

fn start_station(ui: &mut UiState, cx: &mut ApplyCtx<'_>) {
    let mut cfg = station::load_config(cx.config_path).unwrap_or_else(|| station::StationConfig::for_checkout(PathBuf::new()));
    cfg.checkout = PathBuf::from(ui.checkout_field.trim());
    // The first config remembers the zoom the window already has.
    cfg.zoom = Some(station::clamp_zoom(Some(cx.egui.zoom_factor())));
    match cfg.check().and_then(|_| station::save_config(cx.config_path, &cfg)) {
        Ok(()) => {
            ui.error = None;
            let st = Station::start(cfg, cx.config_path.to_path_buf());
            let ctx = cx.egui.clone();
            st.set_on_change(move || ctx.request_repaint());
            *cx.station_slot.lock().unwrap() = Some(st);
        }
        Err(e) => ui.error = Some(e),
    }
}

pub(crate) fn open_in_browser(url: &str) {
    let mut cmd = std::process::Command::new("rundll32");
    cmd.args(["url.dll,FileProtocolHandler", url]);
    let _ = cmd.spawn();
}
