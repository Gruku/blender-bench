// User intent: the station window's one draw step: a StationView in, clicks out as Actions, laid out so the main job
// (keep this PC's stack serving the checkout, see what needs the operator) reads top to bottom without hunting.
use super::{
    actions::{Action, ConsoleOp, UiState, ZoomStep},
    attention::{attention, console_busy, finished_ago, jobs, overall, route, Attention},
    view::{clock, CodeState, StationView},
    Pane,
};
use crate::station::{
    status::{health_words, Health, RunnerStatus},
    web::SiteCmd,
};
use crate::ui::*;
use eframe::egui::{self, Ui};

/// From this window width (in points) on, the page is two columns.
pub const TWO_COLUMN_AT: f32 = 1000.0;
/// Space between sections.
const SECTION_GAP: f32 = 24.0;

/// Draws the window into "ui"; with "scroll" the body sits in a scroll area under a fixed header.
pub fn draw(ui: &mut Ui, v: &StationView, s: &mut UiState, scroll: bool) -> Vec<Action> {
    let mut out = Vec::new();
    let items = attention(v);
    header(ui, v, s, &items, &mut out);
    ui.add_space(16.0);
    if scroll {
        egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| page(ui, v, s, &items, &mut out));
    } else {
        page(ui, v, s, &items, &mut out);
    }
    out
}

fn header(ui: &mut Ui, v: &StationView, s: &mut UiState, items: &[Attention], out: &mut Vec<Action>) {
    ui.horizontal(|ui| {
        ui.label(section_label("Blender-Bench station"));
        ui.add_space(8.0);
        if v.setup.is_none() {
            let state = overall(v, items);
            status_mark(ui, state.tone);
            ui.label(body_bold(&state.text));
        }
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
            if v.setup.is_none() {
                let kind = if v.quit_busy.is_empty() { Kind::Secondary } else { Kind::Danger };
                if button(ui, "Quit", kind, Size::Sm).clicked() {
                    out.push(if v.quit_busy.is_empty() { Action::Quit } else { Action::OpenQuitConfirm });
                }
            }
            if button(ui, "Zoom +", Kind::Secondary, Size::Sm).clicked() {
                out.push(Action::Zoom(ZoomStep::In));
            }
            ui.label(readout(format!("{}%", (v.zoom * 100.0).round() as u32)));
            if button(ui, "Zoom -", Kind::Secondary, Size::Sm).clicked() {
                out.push(Action::Zoom(ZoomStep::Out));
            }
            ui.label(meta(format!("v{}", v.version)));
        });
    });
    if s.quit_confirm && v.quit_busy.is_empty() {
        // The work ended while the question was open: nothing is left to lose, so the question goes away.
        s.quit_confirm = false;
    }
    if s.quit_confirm && v.setup.is_none() {
        ui.add_space(8.0);
        let lines = vec!["Quitting stops the console, the site and the station.".to_owned(), format!("Running now: {}.", v.quit_busy.join(", "))];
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
            ConfirmResult::Confirm => out.push(Action::Quit),
            ConfirmResult::Cancel => out.push(Action::CancelQuit),
            _ => {}
        }
    }
}

fn page(ui: &mut Ui, v: &StationView, s: &mut UiState, items: &[Attention], out: &mut Vec<Action>) {
    if let Some(err) = &s.error {
        notice(ui, Tone::Critical, "That did not work", std::slice::from_ref(err), None);
        ui.add_space(SECTION_GAP);
    }
    if v.setup.is_some() {
        setup(ui, v, s, out);
        if let Some(Some(err)) = &v.setup {
            ui.add_space(12.0);
            notice(ui, Tone::Critical, "That folder will not do", std::slice::from_ref(err), None);
        }
        return;
    }
    if ui.available_width() + 48.0 >= TWO_COLUMN_AT {
        ui.columns(2, |cols| {
            left_column(&mut cols[0], v, s, items, out);
            right_column(&mut cols[1], v, s, out);
        });
    } else {
        left_top(ui, v, s, items, out);
        ui.add_space(SECTION_GAP);
        right_column(ui, v, s, out);
        ui.add_space(SECTION_GAP);
        left_bottom(ui, v, s, out);
    }
    ui.add_space(SECTION_GAP);
    logs(ui, v, s, out);
}

/// Needs you and This PC: the top of the single column.
fn left_top(ui: &mut Ui, v: &StationView, s: &mut UiState, items: &[Attention], out: &mut Vec<Action>) {
    if needs_you(ui, v, s, items, out) {
        ui.add_space(SECTION_GAP);
    }
    services(ui, v, s, items, out);
}

/// Open on another device and This station: the bottom of the single column.
fn left_bottom(ui: &mut Ui, v: &StationView, s: &mut UiState, out: &mut Vec<Action>) {
    lan(ui, v, out);
    ui.add_space(SECTION_GAP);
    this_station(ui, v, s, out);
}

fn left_column(ui: &mut Ui, v: &StationView, s: &mut UiState, items: &[Attention], out: &mut Vec<Action>) {
    left_top(ui, v, s, items, out);
    ui.add_space(SECTION_GAP);
    left_bottom(ui, v, s, out);
}

fn right_column(ui: &mut Ui, v: &StationView, s: &mut UiState, out: &mut Vec<Action>) {
    runners(ui, v, out);
    ui.add_space(SECTION_GAP);
    publish(ui, v, s, out);
}

fn setup(ui: &mut Ui, _v: &StationView, s: &mut UiState, out: &mut Vec<Action>) {
    ui.label(row_title("Pick the Blender-Bench checkout"));
    ui.add(egui::Label::new(meta("The station serves this checkout's site (production build) and console, and its runs/ folder.")).wrap());
    ui.add_space(12.0);
    ui.horizontal(|ui| {
        let browse_w = 96.0;
        let gap = ui.spacing().item_spacing.x;
        ui.add(egui::TextEdit::singleline(&mut s.checkout_field).desired_width(ui.available_width() - browse_w - gap));
        if button(ui, "Browse", Kind::Secondary, Size::Md).clicked() {
            out.push(Action::BrowseCheckout);
        }
    });
    ui.add_space(12.0);
    if button(ui, "Start the station", Kind::Primary, Size::Md).clicked() {
        out.push(Action::StartStation);
    }
}

/// The console's confirm panel sits under its Needs-you item when there is one, else under its row in This PC.
fn console_confirm_at_attention(s: &UiState, items: &[Attention]) -> bool {
    s.console_confirm.is_some() && !s.console_confirm_in_row && items.iter().any(|a| matches!(a.id.as_str(), "console-stale" | "console-down"))
}

fn needs_you(ui: &mut Ui, v: &StationView, s: &mut UiState, items: &[Attention], out: &mut Vec<Action>) -> bool {
    if items.is_empty() {
        return false;
    }
    ui.horizontal(|ui| {
        ui.label(section_label("Needs you"));
        ui.label(meta(items.len().to_string()));
    });
    ui.add_space(6.0);
    let confirm_here = console_confirm_at_attention(s, items);
    for (i, a) in items.iter().enumerate() {
        let console_item = matches!(a.id.as_str(), "console-stale" | "console-down");
        let opened = confirm_here && console_item;
        // The update's confirm panel is under This station; say so instead of offering the button again.
        let update_open = s.update_confirm && a.id == "station-outdated";
        let fix = a.fix.as_ref().filter(|_| !opened && !update_open);
        let mut lines = a.lines.clone();
        if update_open {
            lines.push("Confirm or cancel under This station below.".into());
        }
        if notice(ui, a.tone, &a.title, &lines, fix.map(|f| (f.label.as_str(), f.kind))) {
            if let Some(f) = fix {
                s.console_confirm_in_row = false;
                out.push(route(v, f.action.clone()));
            }
        }
        if opened {
            console_confirm_panel(ui, v, s, out);
        }
        if i + 1 < items.len() {
            ui.add_space(8.0);
        }
    }
    true
}

fn lan(ui: &mut Ui, v: &StationView, out: &mut Vec<Action>) {
    section(ui, "Open on another device", None, |ui| {
        let l = &v.lan;
        match &l.url {
            Some(url) => {
                ui.horizontal_top(|ui| {
                    super::qr_ui(ui, url, 176.0);
                    ui.add_space(12.0);
                    ui.vertical(|ui| {
                        ui.label(meta("Same Wi-Fi: scan the code or type"));
                        ui.add(egui::Label::new(metric(url)).wrap());
                        ui.add_space(8.0);
                        match l.firewall {
                            Some(true) => status_row_inline(ui, Tone::Ok, &format!("Firewall: port {} allowed in", l.port)),
                            Some(false) => {
                                status_row_inline(ui, Tone::Warning, &format!("No inbound firewall rule for port {}: other devices cannot connect yet", l.port));
                                if button(ui, "Add firewall rule", Kind::Primary, Size::Md).clicked() {
                                    out.push(Action::AddFirewallRule);
                                }
                                ui.label(meta("Windows asks for administrator approval"));
                            }
                            None => status_row_inline(ui, Tone::Busy, "Checking the firewall rule"),
                        }
                    });
                });
            }
            None if l.enabled => {
                status_row_inline(ui, Tone::Warning, "Open to the LAN, but no network address was found (is Wi-Fi off?)");
            }
            None => {
                ui.add(egui::Label::new(body("Only this PC can open the site. Turn on LAN access to open it from a phone or tablet.")).wrap());
            }
        }
        ui.add_space(8.0);
        let mut on = l.enabled;
        if toggle(ui, &mut on, "Open to the LAN", "On: a phone or tablet on this Wi-Fi can open the site", "Off: only this PC can open the site").changed() {
            out.push(Action::SetLan(on));
        }
        ui.add_space(8.0);
        ui.horizontal(|ui| {
            ui.label(meta("This PC"));
            ui.label(readout(&l.local_url));
            if button(ui, "Open", Kind::Secondary, Size::Sm).clicked() {
                out.push(Action::OpenUrl(l.local_url.clone()));
            }
        });
        if let Some(p) = &l.listen_problem {
            ui.add_space(4.0);
            status_row_inline(ui, Tone::Warning, p);
        }
    });
}

/// A mark and a sentence, no row title.
fn status_row_inline(ui: &mut Ui, tone: Tone, text: &str) {
    ui.horizontal_top(|ui| {
        status_mark(ui, tone);
        ui.add(egui::Label::new(body(text)).wrap());
    });
}

fn this_station(ui: &mut Ui, v: &StationView, s: &mut UiState, out: &mut Vec<Action>) {
    let st = &v.station;
    section(ui, "This station", None, |ui| {
        status_row(ui, Tone::Ok, "Running", &st.running_line);
        ui.add_space(8.0);
        status_row(ui, st.status.tone, "Source", &st.status.text);
        if let Some(note) = &st.note {
            in_value_col(ui, |ui| {
                ui.add(egui::Label::new(body(note)).wrap());
            });
        }
        if let (None, Some(f)) = (&st.updating, &st.failure) {
            in_value_col(ui, |ui| {
                ui.label(meta(format!("The last update failed: {}. The running station is unchanged.", f.message)));
                for line in &f.tail {
                    ui.label(readout(crate::progress::shorten(line.trim(), 100)));
                }
            });
        }
        ui.add_space(8.0);
        in_value_col(ui, |ui| {
            let label = if st.outdated { "Update station..." } else { "Rebuild and restart station..." };
            let mut b = ActionBtn::new(label, if st.outdated { Kind::Primary } else { Kind::Secondary });
            if let Some((_, elapsed)) = &st.updating {
                b = b.busy(format!("Updating {}", clock(*elapsed)));
            } else if s.update_confirm {
                b = b.disabled("Confirm or cancel below first");
            } else if let Some(why) = st.blockers.first() {
                b = b.disabled(format!("Not now: {why}"));
            }
            if action_row(ui, &[b]).is_some() {
                out.push(Action::OpenUpdateConfirm);
            }
            if let Some((phase, _)) = &st.updating {
                ui.label(meta(format!("{phase}; output is in the Station log")));
            }
            if s.update_confirm {
                let mut blockers: Vec<String> = st.problem.iter().cloned().collect();
                blockers.extend(st.blockers.iter().map(|b| format!("Not now: {b}.")));
                let lines: Vec<String> = st.confirm_lines.iter().skip(1).cloned().collect();
                let title = st.confirm_lines.first().cloned().unwrap_or_default();
                let result = confirm_panel(
                    ui,
                    Confirm {
                        tone: if blockers.is_empty() { ConfirmTone::Info } else { ConfirmTone::Critical },
                        title: &title,
                        lines: &lines,
                        blockers: &blockers,
                        ack: None,
                        confirm_label: "Build and restart",
                        confirm_kind: Kind::Primary,
                        confirm_disabled: None,
                        check_again: true,
                    },
                );
                match result {
                    ConfirmResult::Confirm => out.push(Action::StartUpdate),
                    ConfirmResult::CheckAgain => out.push(Action::CheckUpdateAgain),
                    ConfirmResult::Cancel => out.push(Action::CancelUpdate),
                    ConfirmResult::None => {}
                }
                if let Some(e) = &s.update_error {
                    notice(ui, Tone::Critical, "The update did not start", std::slice::from_ref(e), None);
                }
            }
        });
        ui.add_space(12.0);
        let mut on = s.autostart;
        if toggle(ui, &mut on, "Start with Windows", "On: the station opens minimized when you sign in", "Off: start it yourself").changed() {
            out.push(Action::SetAutostart(on));
        }
        ui.add_space(8.0);
        ui.add(egui::Label::new(meta(format!("Config {}", v.config_path))).wrap());
    });
}

fn console_confirm_panel(ui: &mut Ui, v: &StationView, s: &UiState, out: &mut Vec<Action>) {
    let Some(op) = s.console_confirm else { return };
    let c = &v.console;
    let when = if c.running > 0 { "work is running" } else { "jobs are queued" };
    let (title, confirm_label, mut lines) = match op {
        ConsoleOp::Restart => (format!("Restart the console while {when}"), "Restart now", vec!["The console is unreachable for a few seconds while it restarts.".to_owned()]),
        ConsoleOp::Stop => (format!("Stop the console while {when}"), "Stop now", vec!["Nothing can be launched here until you start it again.".to_owned()]),
    };
    if c.running > 0 {
        lines.insert(0, format!("{} running now will end.", jobs(c.running)));
    }
    lines.push(format!("Queue now: {} running, {} queued.", c.running, c.pending));
    match confirm_panel(
        ui,
        Confirm { tone: ConfirmTone::Critical, title: &title, lines: &lines, blockers: &[], ack: None, confirm_label, confirm_kind: Kind::Danger, confirm_disabled: None, check_again: false },
    ) {
        ConfirmResult::Confirm => out.push(Action::ConfirmConsole),
        ConfirmResult::Cancel => out.push(Action::CancelConsole),
        _ => {}
    }
    ui.add_space(4.0);
}

/// Passive splatting on this PC's console: a switch and one status line. Turning it on asks first (it uses the GPU
/// whenever the queue is idle); turning it off needs no question.
fn backfill_row(ui: &mut Ui, v: &StationView, s: &UiState, out: &mut Vec<Action>) {
    let c = &v.console;
    ui.add_space(4.0);
    match (&c.backfill, c.up) {
        (Some(b), true) => {
            let mut on = b.enabled;
            let off_text = "Off: splats are made only when you queue them".to_owned();
            let on_text = format!("On: {}", b.line());
            if !b.enabled && b.finishing_after_off {
                ui.label(meta(b.line()));
            }
            if toggle(ui, &mut on, "Passive splatting", &on_text, &off_text).changed() {
                out.push(if on { Action::OpenBackfillConfirm } else { Action::SetBackfill(false) });
            }
            if !b.enabled && b.skipped_count > 0 {
                ui.label(meta(format!("{} runs skipped after failing", b.skipped_count)));
            }
        }
        (_, up) => {
            ui.horizontal_top(|ui| {
                ui.add_enabled(false, egui::Checkbox::new(&mut false, body_bold("Passive splatting")));
            });
            let why = if !up { "needs the console running" } else { "not read from the console yet" };
            ui.label(meta(format!("Unavailable: {why}")));
        }
    }
    if let Some(e) = &c.backfill_error {
        ui.horizontal_top(|ui| {
            status_mark(ui, Tone::Critical);
            ui.add(egui::Label::new(body(e)).wrap());
        });
    }
    if s.backfill_confirm {
        let lines = [
            "While the queue is idle, this PC's GPU makes one missing splat at a time (about 30 to 60 minutes each).".to_owned(),
            "Anything you queue goes first and pauses it. Switch it off here at any time; a splat already running finishes.".to_owned(),
        ];
        match confirm_panel(
            ui,
            Confirm { tone: ConfirmTone::Info, title: "Turn on passive splatting on this PC", lines: &lines, blockers: &[], ack: None, confirm_label: "Turn on", confirm_kind: Kind::Primary, confirm_disabled: None, check_again: false },
        ) {
            ConfirmResult::Confirm => out.push(Action::SetBackfill(true)),
            ConfirmResult::Cancel => out.push(Action::CancelBackfill),
            _ => {}
        }
        ui.add_space(4.0);
    }
}

fn services(ui: &mut Ui, v: &StationView, s: &mut UiState, items: &[Attention], out: &mut Vec<Action>) {
    section(ui, "This PC", None, |ui| {
        let site = &v.site;
        let locked = v.updating_station;
        let lock = "Locked while the station updates itself";
        let (tone, text) = match (&site.live, site.enabled) {
            (_, false) => (Tone::Idle, "stopped".to_owned()),
            (Some(live), true) => (
                Tone::Ok,
                format!(
                    "serving build {} from {} (slot {}, :{} behind :{})",
                    crate::station::web::short(live.head.as_deref()),
                    live.built_ago,
                    live.slot,
                    live.port,
                    site.web_port
                ),
            ),
            (None, true) => (Tone::Warning, site.phase.clone()),
        };
        status_row(ui, tone, "Site", &text);
        in_value_col(ui, |ui| {
            let mut rebuild = ActionBtn::new("Rebuild site", Kind::Secondary);
            let mut restart = ActionBtn::new("Restart site", Kind::Secondary);
            if let Some(b) = &site.building {
                rebuild = rebuild.busy(format!("Rebuilding {}", clock(b.elapsed)));
            } else if locked {
                rebuild = rebuild.disabled(lock);
            } else if !site.enabled {
                rebuild = rebuild.disabled("The site is stopped");
            }
            if locked {
                restart = restart.disabled(lock);
            } else if site.live.is_none() {
                restart = restart.disabled("No build is serving yet");
            }
            let toggle_btn = if site.enabled { ActionBtn::new("Stop site", Kind::Secondary) } else { ActionBtn::new("Start site", Kind::Secondary) }.enabled_if(!locked, lock);
            let buttons = [rebuild, restart, toggle_btn];
            match action_row(ui, &buttons) {
                Some(0) => out.push(Action::Site(SiteCmd::Rebuild)),
                Some(1) => out.push(Action::Site(SiteCmd::Restart)),
                Some(2) => out.push(Action::Site(if site.enabled { SiteCmd::Stop } else { SiteCmd::Start })),
                _ => {}
            }
            if let Some(b) = &site.building {
                ui.label(meta(format!("Building {} into slot {}: {}", crate::station::web::short(b.head.as_deref()), b.slot, clock(b.elapsed))));
                if !b.last_line.is_empty() {
                    ui.label(readout(&b.last_line));
                }
            } else if let Some(b) = &site.last_build {
                let word = if b.ok { "ok" } else { "failed" };
                ui.label(meta(format!("Last build {word} {} (took {})", b.ago, clock(b.took))));
            }
        });
        ui.add_space(12.0);
        let c = &v.console;
        let (tone, text) = match (c.enabled, c.up) {
            (false, _) => (Tone::Idle, "stopped".to_owned()),
            (true, true) => (if matches!(c.code, CodeState::Stale(_)) { Tone::Warning } else { Tone::Ok }, format!(":{} up, {} running, {} queued", c.port, c.running, c.pending)),
            (true, false) if c.tools_installing => (Tone::Busy, "waiting for the runner tools install".to_owned()),
            (true, false) => (Tone::Warning, format!(":{} not answering yet", c.port)),
        };
        status_row(ui, tone, "Console", &text);
        in_value_col(ui, |ui| {
            for (warn, line) in &c.code_lines {
                ui.horizontal_top(|ui| {
                    if *warn {
                        status_mark(ui, Tone::Warning);
                    }
                    ui.add(egui::Label::new(if *warn { body(line) } else { meta(line) }).wrap());
                });
            }
            for row in &c.jobs {
                job_row_ui(ui, row, None, true);
            }
            backfill_row(ui, v, s, out);
            let confirming = s.console_confirm.is_some();
            let stale = matches!(c.code, CodeState::Stale(_));
            let mut restart = ActionBtn::new("Restart console", if stale { Kind::Primary } else { Kind::Secondary });
            let mut stop = if c.enabled { ActionBtn::new("Stop console", Kind::Secondary) } else { ActionBtn::new("Start console", Kind::Secondary) };
            if !c.enabled {
                restart = restart.disabled("The console is stopped");
            }
            if confirming {
                restart = restart.disabled("Confirm or cancel below first");
                stop = stop.disabled("Confirm or cancel below first");
            }
            match action_row(ui, &[restart, stop]) {
                Some(0) => {
                    s.console_confirm_in_row = true;
                    out.push(route(v, Action::RestartConsole));
                }
                Some(1) => {
                    s.console_confirm_in_row = true;
                    out.push(if c.enabled { route(v, Action::StopConsole) } else { Action::StartConsole });
                }
                _ => {}
            }
            if console_busy(v) && !confirming {
                let line = if c.running > 0 { format!("Restarting or stopping ends {} running.", jobs(c.running)) } else { format!("{} queued: restarting or stopping asks first.", jobs(c.pending)) };
                ui.label(meta(line));
            }
            if !console_confirm_at_attention(s, items) {
                console_confirm_panel(ui, v, s, out);
            }
        });
        ui.add_space(12.0);
        status_row(ui, v.tools.tone, "Tools", &v.tools.text);
    });
}

fn publish(ui: &mut Ui, v: &StationView, s: &mut UiState, out: &mut Vec<Action>) {
    let p = &v.publish;
    section(ui, "Publish to runners", None, |ui| {
        status_row(ui, p.status.tone, "Publish", &p.status.text);
        in_value_col(ui, |ui| {
            for line in &p.failed_tail {
                ui.label(readout(crate::progress::shorten(line.trim(), 100)));
            }
            let confirming = s.publish_confirm.is_some();
            let mut buttons = Vec::new();
            for (label, dry_run) in [("Publish to runners...", false), ("Dry run...", true)] {
                let mut b = ActionBtn::new(label, if dry_run { Kind::Secondary } else { Kind::Primary });
                if let Some(r) = &p.running {
                    if r.dry_run == dry_run {
                        b = b.busy(format!("{} {}", if dry_run { "Dry run" } else { "Publishing" }, clock(r.elapsed)));
                    } else {
                        b = b.disabled("A publish is running");
                    }
                } else if v.updating_station {
                    b = b.disabled("Locked while the station updates itself");
                } else if confirming {
                    b = b.disabled("Confirm or cancel below first");
                }
                buttons.push(b);
            }
            match action_row(ui, &buttons) {
                Some(0) => out.push(Action::OpenPublishConfirm { dry_run: false }),
                Some(1) => out.push(Action::OpenPublishConfirm { dry_run: true }),
                _ => {}
            }
            if p.running.is_some() {
                ui.label(meta("Output is in the Station log"));
            }
            let mut result = ConfirmResult::None;
            if let Some(c) = s.publish_confirm.as_mut() {
                let blocked = c.plan.blocking_reason();
                let needs_ack = c.plan.needs_ack(c.dry_run);
                let lines = c.plan.confirm_lines(c.dry_run);
                let title = lines.first().cloned().unwrap_or_default();
                let rest: Vec<String> = lines.iter().skip(1).filter(|l| Some(*l) != blocked.as_ref() && !l.starts_with("  ")).cloned().collect();
                let blockers: Vec<String> = blocked.iter().cloned().collect();
                let branch = c.plan.branch.clone().unwrap_or_else(|| "a detached HEAD".into());
                let ack_label = format!("Publish {branch} anyway (runners normally get master)");
                let dry = c.dry_run;
                let ack_ref = if needs_ack && blocked.is_none() { Some((&mut c.ack, ack_label.as_str())) } else { None };
                result = confirm_panel(
                    ui,
                    Confirm {
                        tone: if blocked.is_some() || needs_ack { ConfirmTone::Critical } else { ConfirmTone::Info },
                        title: &title,
                        lines: &rest,
                        blockers: &blockers,
                        ack: ack_ref,
                        confirm_label: if dry { "Run dry run" } else { "Publish now" },
                        confirm_kind: if dry { Kind::Secondary } else { Kind::Danger },
                        confirm_disabled: Some("Tick the box above to publish a branch other than master"),
                        check_again: true,
                    },
                );
            }
            match result {
                ConfirmResult::Confirm => out.push(Action::StartPublish),
                ConfirmResult::CheckAgain => out.push(Action::CheckPublishAgain),
                ConfirmResult::Cancel => out.push(Action::CancelPublish),
                ConfirmResult::None => {}
            }
            if let Some(e) = &s.publish_error {
                notice(ui, Tone::Critical, "The publish did not start", std::slice::from_ref(e), None);
            }
        });
    });
}

fn host_of(url: &str) -> &str {
    url.split("://").nth(1).unwrap_or(url).split('/').next().unwrap_or(url)
}

fn runners(ui: &mut Ui, v: &StationView, out: &mut Vec<Action>) {
    let r = &v.runners;
    let aside = r.checked_secs_ago.map(|s| format!("checked {s} s ago"));
    section(ui, "Runners", aside.as_deref(), |ui| {
        if let Some(e) = &r.registry_error {
            notice(ui, Tone::Critical, "The runner registry cannot be read", std::slice::from_ref(e), None);
        }
        if let Some(hub) = &r.hub {
            let (tone, text) = match hub.ok {
                Some(true) => {
                    let online = hub.runners.iter().filter(|x| x.online).count();
                    let mut t = format!("{} · {} ms · {} of {} runner{} online", host_of(&hub.base), hub.ms, online, hub.runners.len(), if hub.runners.len() == 1 { "" } else { "s" });
                    if let Some(p) = &hub.published {
                        t.push_str(&format!(" · published {}", p.version));
                        if let Some(rev) = &p.package_revision {
                            t.push_str(&format!(" (package {})", rev.chars().take(7).collect::<String>()));
                        }
                    }
                    (Tone::Ok, t)
                }
                Some(false) => (Tone::Critical, format!("{} not answering: {}", host_of(&hub.base), hub.error.clone().unwrap_or_default())),
                None => (Tone::Idle, "checking".into()),
            };
            status_row(ui, tone, "Hub", &text);
            if hub.published.is_some() {
                in_value_col(ui, |ui| ui.add(egui::Label::new(meta("Compared by agent version only: the hub does not report each runner's package.")).wrap()));
            }
        }
        if r.runners.is_empty() && r.registry_error.is_none() {
            ui.add_space(8.0);
            ui.label(meta("Checking the runners in the registry..."));
        }
        let published = r.hub.as_ref().and_then(|h| h.published.as_ref()).map(|p| p.version.clone());
        for x in &r.runners {
            ui.add_space(12.0);
            ui.separator();
            ui.add_space(8.0);
            runner_block(ui, v, x, published.as_deref(), out);
        }
    });
}

fn runner_tone(x: &RunnerStatus) -> Tone {
    match &x.health {
        Health::Checking => Tone::Busy,
        Health::Online if x.data_is_old() => Tone::Warning,
        Health::Online => Tone::Ok,
        Health::RelayDown => Tone::Warning,
        Health::HubDown => Tone::Idle,
        _ => Tone::Critical,
    }
}

/// Eval Lab's address, opened on this runner when Eval Lab knows it (/dev/evals?runner=<registry id>).
pub(crate) fn eval_lab_url(base: &str, x: &RunnerStatus) -> String {
    if !x.registered {
        return base.to_owned();
    }
    let id: String = x.id.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
    format!("{base}{}runner={id}", if base.contains('?') { "&" } else { "?" })
}

fn runner_block(ui: &mut Ui, v: &StationView, x: &RunnerStatus, published: Option<&str>, out: &mut Vec<Action>) {
    ui.horizontal(|ui| {
        status_mark(ui, runner_tone(x));
        ui.label(row_title(&x.name));
        ui.label(meta(if x.registered { x.route.word().to_owned() } else { format!("{} · not in Eval Lab's registry", x.route.word()) }));
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
            if button(ui, "Open Eval Lab", Kind::Secondary, Size::Sm).clicked() {
                out.push(Action::OpenUrl(eval_lab_url(&v.lan.local_url, x)));
            }
        });
    });
    in_value_col(ui, |ui| {
        match &x.health {
            Health::Checking => {
                ui.label(body_bold("checking"));
            }
            Health::Online => {
                let mut line = format!("{} running · {} queued", x.running, x.pending);
                if x.data_is_old() {
                    let secs = x.last_ok_ago.map_or(0, |d| d.as_secs());
                    line = format!("{line} · data is {} old", if secs >= 120 { format!("{} min", secs / 60) } else { format!("{secs} s") });
                }
                ui.add(egui::Label::new(body_bold(line)).wrap());
            }
            Health::HubDown => {
                ui.add(egui::Label::new(body_bold("status unknown: the hub is not answering")).wrap());
            }
            h => {
                let mut line = health_words(h);
                if let Some(off) = x.offline_for.filter(|d| d.as_secs() >= 20) {
                    line = format!("{line} (for {})", clock(off));
                }
                ui.add(egui::Label::new(body_bold(line)).wrap());
            }
        }
        let mut tech = Vec::new();
        if let Some(a) = &x.agent_version {
            tech.push(format!("agent {a}"));
        }
        if x.reachable == Some(true) && x.ms > 0 {
            tech.push(format!("{} ms", x.ms));
        }
        if let Some(ok) = x.last_ok_ago {
            let secs = ok.as_secs();
            let span = if secs >= 120 { format!("{} min", secs / 60) } else { format!("{secs} s") };
            tech.push(if matches!(x.health, Health::Online) { format!("checked {span} ago") } else { format!("last answer {span} ago") });
        }
        if x.code.as_ref().is_some_and(|c| c.state == "stale") {
            tech.push("console code stale".into());
        }
        if !tech.is_empty() {
            ui.add(egui::Label::new(readout(tech.join(" · "))).wrap());
        }
        if let (Some(have), Some(p)) = (x.agent_version.as_deref(), published) {
            if super::attention::version_behind(have, p) {
                ui.horizontal_top(|ui| {
                    status_mark(ui, Tone::Warning);
                    ui.add(egui::Label::new(body(format!("agent {have}, published {p}: updates when its queue is idle"))).wrap());
                });
            }
        }
        for row in x.jobs.iter().filter(|j| !j.queued) {
            job_row_ui(ui, row, None, true);
        }
        if let Some(b) = &x.backfill {
            ui.add(egui::Label::new(meta(format!("Passive splatting: {}", if b.enabled || b.finishing_after_off { b.line() } else { "off".to_owned() }))).wrap());
        }
        let queued: Vec<&crate::progress::JobRow> = x.jobs.iter().filter(|j| j.queued).collect();
        if !queued.is_empty() {
            let shown: Vec<String> = queued.iter().take(2).map(|j| format!("{} {}", j.kind.to_lowercase(), j.title)).collect();
            let more = queued.len().saturating_sub(2);
            let tail = if more > 0 { format!(" +{more}") } else { String::new() };
            ui.add(egui::Label::new(meta(format!("{} queued: {}{tail}", queued.len(), shown.join(", ")))).wrap());
        }
        if let Some(d) = &x.last_done {
            let when = finished_ago(v, x).unwrap_or_default();
            ui.add(egui::Label::new(meta(format!("last: {} {} {} {when}", d.kind, d.title, d.status).trim_end().to_owned())).wrap());
        }
    });
}

fn logs(ui: &mut Ui, v: &StationView, s: &mut UiState, out: &mut Vec<Action>) {
    ui.horizontal(|ui| {
        ui.label(section_label("Logs"));
        ui.add_space(8.0);
        ui.checkbox(&mut s.show_logs, body_bold("Show"));
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
            if button(ui, "Open folder", Kind::Secondary, Size::Sm).clicked() {
                out.push(Action::OpenFolder(v.state_dir.clone()));
            }
        });
    });
    if s.show_logs {
        ui.add_space(8.0);
        block_tabs(ui, &mut s.pane, &[(Pane::Station, "Station"), (Pane::Console, "Console"), (Pane::Site, "Site server"), (Pane::Build, "Build")]);
        tab_panel(ui, |ui| {
            egui::ScrollArea::vertical().id_salt(format!("{:?}", s.pane)).stick_to_bottom(true).max_height(260.0).min_scrolled_height(260.0).auto_shrink([false, false]).show(ui, |ui| {
                if v.log_lines.is_empty() {
                    ui.label(log_line("nothing yet").color(GROUND_30));
                }
                for line in &v.log_lines {
                    ui.label(log_line(line));
                }
            });
        });
    }
    ui.add_space(8.0);
    ui.add(egui::Label::new(meta(format!("Logs are in {}", v.state_dir))).wrap());
}

