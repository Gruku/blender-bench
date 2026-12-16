// User intent: the runner window (on every runner PC) looks and behaves like the station: same type, status marks,
// button row and confirm panel, so stopping the runner while an eval runs asks first. The window shell (gui.rs) only
// captures a RunnerView and applies the RunnerActions; this draws, so each state can be photographed offscreen.
use crate::progress::JobRow;
use crate::ui::*;
use eframe::egui::{self, Ui};
use std::collections::HashMap;

/// What the form fields hold.
#[derive(Debug, Clone, Default)]
pub struct Form {
    pub hub_url: String,
    pub token: String,
    pub folder: String,
}

/// Everything the runner window shows, as plain data.
#[derive(Debug, Clone)]
pub struct RunnerView {
    pub version: String,
    /// No config yet: the connect form instead of the status card.
    pub setup: bool,
    /// The agent thread was started (Quit only exists then).
    pub started: bool,
    pub enabled: bool,
    pub hub_online: bool,
    pub console_up: bool,
    pub running: u64,
    pub pending: u64,
    /// The runner package folder is set, so the console is started by this runner.
    pub has_console: bool,
    pub jobs: Vec<JobRow>,
    pub log_lines: Vec<String>,
}

/// What only the window knows.
#[derive(Debug, Clone, Default)]
pub struct RunnerUi {
    pub form: Form,
    pub show_logs: bool,
    pub show_settings: bool,
    pub autostart: bool,
    pub error: Option<String>,
    pub stop_confirm: bool,
    pub quit_confirm: bool,
    pub restart_confirm: bool,
    /// The job whose picture fills the screen: its latest row, kept after the job ends.
    pub zoom: Option<JobRow>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RunnerAction {
    /// The setup form's Connect.
    Connect,
    Start,
    Stop,
    CheckUpdate,
    SetAutostart(bool),
    SaveAndRestart,
    BrowseFolder,
    Quit,
    /// Show this job's picture full screen (the shell makes the window full screen and fetches it large).
    OpenPicture(String),
    ClosePicture,
}

/// "1 job" / "3 jobs".
fn job_count(n: u64) -> String {
    if n == 1 { "1 job".into() } else { format!("{n} jobs") }
}

/// Draws the window into "ui" (inside the page padding); the clicks come back as actions. "textures" are the job
/// preview pictures by job id.
pub fn draw(ui: &mut Ui, v: &RunnerView, s: &mut RunnerUi, textures: &HashMap<String, egui::TextureHandle>) -> Vec<RunnerAction> {
    let mut out = Vec::new();
    if s.zoom.is_some() {
        picture(ui, v, s, textures, &mut out);
        return out;
    }
    header(ui, v, s, &mut out);
    ui.add_space(16.0);
    if v.setup {
        setup(ui, s, &mut out);
    } else {
        status(ui, v, s, textures, &mut out);
    }
    if let Some(err) = &s.error {
        ui.add_space(12.0);
        notice(ui, Tone::Critical, "That did not work", std::slice::from_ref(err), None);
    }
    out
}

/// Stopping, quitting or restarting the runner ends what runs and drops what waits.
fn busy_now(v: &RunnerView) -> bool {
    v.running > 0 || v.pending > 0
}

/// "1 job running now will end." and the queue line, for the confirm panels.
fn loss_lines(v: &RunnerView) -> Vec<String> {
    let mut lines = Vec::new();
    if v.running > 0 {
        lines.push(format!("{} running now will end.", job_count(v.running)));
    }
    lines.push(format!("Queue now: {} running, {} queued.", v.running, v.pending));
    lines
}

fn header(ui: &mut Ui, v: &RunnerView, s: &mut RunnerUi, out: &mut Vec<RunnerAction>) {
    ui.horizontal(|ui| {
        ui.label(section_label("Blender-Bench runner"));
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
            if v.started {
                let kind = if busy_now(v) { Kind::Danger } else { Kind::Secondary };
                if button(ui, "Quit", kind, Size::Sm).clicked() {
                    if busy_now(v) {
                        s.quit_confirm = true;
                    } else {
                        out.push(RunnerAction::Quit);
                    }
                }
            }
            ui.label(meta(format!("v{}", v.version)));
        });
    });
    if s.quit_confirm && v.started {
        ui.add_space(8.0);
        let mut lines = loss_lines(v);
        lines.push("Quitting also stops the console and the runner.".to_owned());
        match confirm_panel(
            ui,
            Confirm {
                tone: ConfirmTone::Critical,
                title: "Quit while work is running",
                lines: &lines,
                blockers: &[],
                ack: None,
                confirm_label: "Quit and stop everything",
                confirm_kind: Kind::Danger,
                confirm_disabled: None,
                check_again: false,
            },
        ) {
            ConfirmResult::Confirm => out.push(RunnerAction::Quit),
            ConfirmResult::Cancel => s.quit_confirm = false,
            _ => {}
        }
    }
}

fn form(ui: &mut Ui, s: &mut RunnerUi, out: &mut Vec<RunnerAction>) {
    // Stacked label-over-field, each sized to the window, so nothing can grow past the edge.
    ui.label(meta("Hub URL"));
    ui.add(egui::TextEdit::singleline(&mut s.form.hub_url).desired_width(ui.available_width()));
    ui.add_space(10.0);
    ui.label(meta("Runner token"));
    ui.add(egui::TextEdit::singleline(&mut s.form.token).password(true).desired_width(ui.available_width()));
    ui.add_space(10.0);
    ui.label(meta("Runner package folder"));
    ui.horizontal(|ui| {
        let browse_w = 96.0;
        let gap = ui.spacing().item_spacing.x;
        ui.add(egui::TextEdit::singleline(&mut s.form.folder).desired_width(ui.available_width() - browse_w - gap));
        if button(ui, "Browse", Kind::Secondary, Size::Md).clicked() {
            out.push(RunnerAction::BrowseFolder);
        }
    });
}

fn setup(ui: &mut Ui, s: &mut RunnerUi, out: &mut Vec<RunnerAction>) {
    ui.label(row_title("Connect this machine"));
    ui.add(egui::Label::new(meta("Paste the hub URL and this runner's token, and pick the extracted runner package folder.")).wrap());
    ui.add_space(14.0);
    form(ui, s, out);
    ui.add_space(16.0);
    if button(ui, "Connect", Kind::Primary, Size::Md).clicked() {
        out.push(RunnerAction::Connect);
    }
}

/// One job's picture as large as the window allows, with its stage and bar under it. Esc or Close leaves. A
/// finished job keeps its last picture, and offers the job that is running now.
fn picture(ui: &mut Ui, v: &RunnerView, s: &mut RunnerUi, textures: &HashMap<String, egui::TextureHandle>, out: &mut Vec<RunnerAction>) {
    let Some(mut row) = s.zoom.clone() else { return };
    let running = v.jobs.iter().filter(|r| !r.queued);
    let live = running.clone().find(|r| r.id == row.id);
    if let Some(now) = live {
        row = now.clone();
        s.zoom = Some(row.clone());
    }
    let finished = live.is_none();
    let next = running.clone().find(|r| r.id != row.id && r.preview_stamp.is_some());
    let mut close = ui.input(|i| i.key_pressed(egui::Key::Escape));
    ui.horizontal(|ui| {
        ui.label(section_label(&format!("{} {}", row.kind, crate::progress::shorten(&row.title, 60))));
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
            close |= button(ui, "Close (Esc)", Kind::Secondary, Size::Md).clicked();
            if let Some(next) = next {
                if button(ui, &format!("Show {}", crate::progress::shorten(&next.title, 28)), Kind::Secondary, Size::Md).clicked() {
                    s.zoom = Some(next.clone());
                    out.push(RunnerAction::OpenPicture(next.id.clone()));
                }
            }
        });
    });
    let status = if finished { "This job has ended. This is its last picture.".to_owned() } else { format!("{} · {}", row.stage, row.preview_label) };
    ui.label(body(status.trim_end_matches([' ', '·'])));
    if !finished {
        bar_ui(ui, row.bar, &row.bar_text);
        if !row.detail.is_empty() {
            ui.label(meta(&row.detail));
        }
    }
    ui.add_space(8.0);
    let (rect, _) = ui.allocate_exact_size(ui.available_size(), egui::Sense::hover());
    ui.painter().rect_filled(rect, egui::CornerRadius::same(4), GROUND_0);
    match textures.get(&row.id) {
        Some(tex) => {
            let size = tex.size_vec2();
            let scale = (rect.width() / size.x).min(rect.height() / size.y);
            egui::Image::new((tex.id(), size * scale)).paint_at(ui, egui::Rect::from_center_size(rect.center(), size * scale));
        }
        None => {
            ui.put(rect, egui::Label::new(meta("no picture yet").color(GROUND_30)));
        }
    }
    if close {
        s.zoom = None;
        out.push(RunnerAction::ClosePicture);
    }
}

/// "Now running": one row per running job (then queued ones, collapsed past a few) with stage chips, a bar and a
/// picture that follows the console's preview.
fn jobs(ui: &mut Ui, v: &RunnerView, s: &mut RunnerUi, textures: &HashMap<String, egui::TextureHandle>, out: &mut Vec<RunnerAction>) {
    if v.jobs.is_empty() {
        return;
    }
    ui.add_space(16.0);
    ui.label(section_label("Now running"));
    ui.add_space(6.0);
    let (running, queued): (Vec<&JobRow>, Vec<&JobRow>) = v.jobs.iter().partition(|r| !r.queued);
    for row in running {
        if job_row_ui(ui, row, textures.get(&row.id), false) {
            s.zoom = Some(row.clone());
            out.push(RunnerAction::OpenPicture(row.id.clone()));
        }
        ui.add_space(6.0);
    }
    if !queued.is_empty() {
        let names: Vec<String> = queued.iter().take(3).map(|r| format!("{} {}", r.kind, crate::progress::shorten(&r.title, 28))).collect();
        let more = queued.len().saturating_sub(3);
        let tail = if more > 0 { format!(" +{more} more") } else { String::new() };
        ui.add(egui::Label::new(meta(format!("Queued: {}{tail}", names.join(", ")))).wrap());
    }
}

fn status(ui: &mut Ui, v: &RunnerView, s: &mut RunnerUi, textures: &HashMap<String, egui::TextureHandle>, out: &mut Vec<RunnerAction>) {
    card(ui, |ui| {
        let (hub_c, hub_t) = match (v.enabled, v.hub_online) {
            (false, _) => (Tone::Idle, "stopped".to_owned()),
            (true, true) => (Tone::Ok, "connected".to_owned()),
            (true, false) => (Tone::Warning, "connecting…".to_owned()),
        };
        status_row(ui, hub_c, "Hub", &hub_t);
        ui.add_space(8.0);
        let (con_c, con_t) = match (v.enabled, v.console_up) {
            (_, true) => (Tone::Ok, "running".to_owned()),
            (false, false) => (Tone::Idle, "stopped".to_owned()),
            (true, false) if v.has_console => (Tone::Busy, "starting… (first run installs Blender + Python)".to_owned()),
            (true, false) => (Tone::Warning, "not reachable on 127.0.0.1:8765".to_owned()),
        };
        status_row(ui, con_c, "Console", &con_t);
        ui.add_space(8.0);
        let (ev_c, ev_t) = if v.running > 0 {
            (Tone::Busy, format!("running {}, {} queued", v.running, v.pending))
        } else if v.pending > 0 {
            (Tone::Busy, format!("{} queued", v.pending))
        } else {
            (Tone::Idle, "idle".to_owned())
        };
        status_row(ui, ev_c, "Evals", &ev_t);
    });

    jobs(ui, v, s, textures, out);

    ui.add_space(16.0);
    let confirming = s.stop_confirm;
    let mut first = if v.enabled { ActionBtn::new("Stop", if busy_now(v) { Kind::Danger } else { Kind::Secondary }) } else { ActionBtn::new("Start", Kind::Primary) };
    if confirming {
        first = first.disabled("Confirm or cancel below first");
    }
    let logs = ActionBtn::new(if s.show_logs { "Hide logs" } else { "Show logs" }, Kind::Secondary);
    let settings = ActionBtn::new(if s.show_settings { "Hide settings" } else { "Settings" }, Kind::Secondary);
    match action_row(ui, &[first, ActionBtn::new("Check for update", Kind::Secondary), logs, settings]) {
        Some(0) if v.enabled && busy_now(v) => s.stop_confirm = true,
        Some(0) => out.push(if v.enabled { RunnerAction::Stop } else { RunnerAction::Start }),
        Some(1) => out.push(RunnerAction::CheckUpdate),
        Some(2) => s.show_logs = !s.show_logs,
        Some(3) => s.show_settings = !s.show_settings,
        _ => {}
    }
    if s.stop_confirm {
        let lines = loss_lines(v);
        match confirm_panel(
            ui,
            Confirm {
                tone: ConfirmTone::Critical,
                title: "Stop the runner while work is running",
                lines: &lines,
                blockers: &[],
                ack: None,
                confirm_label: "Stop now",
                confirm_kind: Kind::Danger,
                confirm_disabled: None,
                check_again: false,
            },
        ) {
            ConfirmResult::Confirm => {
                s.stop_confirm = false;
                out.push(RunnerAction::Stop);
            }
            ConfirmResult::Cancel => s.stop_confirm = false,
            _ => {}
        }
    }
    ui.add_space(12.0);
    let mut on = s.autostart;
    if toggle(ui, &mut on, "Start with Windows", "On: the runner opens when you sign in", "Off: start it yourself").changed() {
        out.push(RunnerAction::SetAutostart(on));
    }

    if s.show_settings {
        ui.add_space(12.0);
        section(ui, "Settings", None, |ui| {
            form(ui, s, out);
            ui.add_space(12.0);
            let mut save = ActionBtn::new("Save and restart", Kind::Primary);
            if s.restart_confirm {
                save = save.disabled("Confirm or cancel below first");
            }
            if action_row(ui, &[save]).is_some() {
                if busy_now(v) {
                    s.restart_confirm = true;
                } else {
                    out.push(RunnerAction::SaveAndRestart);
                }
            }
            if s.restart_confirm {
                let mut lines = loss_lines(v);
                lines.push("The runner restarts to use the new settings.".to_owned());
                match confirm_panel(
                    ui,
                    Confirm {
                        tone: ConfirmTone::Critical,
                        title: "Restart the runner while work is running",
                        lines: &lines,
                        blockers: &[],
                        ack: None,
                        confirm_label: "Save and restart now",
                        confirm_kind: Kind::Danger,
                        confirm_disabled: None,
                        check_again: false,
                    },
                ) {
                    ConfirmResult::Confirm => {
                        s.restart_confirm = false;
                        out.push(RunnerAction::SaveAndRestart);
                    }
                    ConfirmResult::Cancel => s.restart_confirm = false,
                    _ => {}
                }
            }
        });
    }

    if s.show_logs {
        ui.add_space(12.0);
        tab_panel(ui, |ui| {
            egui::ScrollArea::vertical().stick_to_bottom(true).max_height(260.0).min_scrolled_height(180.0).auto_shrink([false, false]).show(ui, |ui| {
                if v.log_lines.is_empty() {
                    ui.label(log_line("nothing yet").color(GROUND_30));
                }
                for line in &v.log_lines {
                    ui.label(log_line(line));
                }
            });
        });
    }
}
