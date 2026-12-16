// User intent: every shared widget in every state on one picture, plus the rules that keep them honest (sizes, no
// hover motion, no shadows), so a style change shows up in a diff before it reaches a window.
#![cfg(windows)]
mod common;
use bench_runner::progress::{Chip, ChipState, JobRow};
use bench_runner::ui::*;
use common::{harness, harness_headless, snap};
use eframe::egui;
use egui_kittest::kittest::Queryable;

fn job() -> JobRow {
    JobRow {
        id: "j1".into(),
        kind: "SPLAT".into(),
        run_id: "run-1".into(),
        title: "brig-at-sunrise".into(),
        stage: "training".into(),
        chips: vec![
            Chip { label: "views".into(), state: ChipState::Done },
            Chip { label: "train".into(), state: ChipState::Running },
            Chip { label: "export".into(), state: ChipState::Pending },
        ],
        bar: Some(0.42),
        bar_text: "step 16,800 / 40,000".into(),
        detail: "loss 0.021 · 38,214 splats · ETA 11 min".into(),
        ..Default::default()
    }
}

fn gallery(ui: &mut egui::Ui, tab: &mut u8, ack: &mut bool, lan: &mut bool) {
    section(ui, "Buttons", Some("kinds x sizes x states"), |ui| {
        for kind in [Kind::Primary, Kind::Secondary, Kind::Danger] {
            ui.horizontal(|ui| {
                for size in [Size::Md, Size::Sm] {
                    button(ui, "Restart console", kind, size);
                    button_state(ui, "Restart console", kind, size, &BtnState::Disabled("reason".into()));
                    button_state(ui, "Rebuilding 1:23", kind, size, &BtnState::Busy("Rebuilding 1:23".into()));
                }
            });
        }
    });
    ui.add_space(24.0);
    section(ui, "Status marks", None, |ui| {
        status_row(ui, Tone::Ok, "Site", "serving build 3f2a9c1 from 4 min ago (slot a, :3002 behind :3001)");
        status_row(ui, Tone::Warning, "Console", ":8766 not answering yet");
        status_row(ui, Tone::Critical, "Runner", "token rejected: fix it in Eval Lab, RUNNER CONNECTION");
        status_row(ui, Tone::Busy, "Tools", "installing Brush (1/3)");
        status_row(ui, Tone::Idle, "Hub", "checking");
    });
    ui.add_space(24.0);
    section(ui, "Notices and confirm panels", None, |ui| {
        notice(ui, Tone::Critical, "Console runs older code", &["The checkout moved on; restarting stops 1 running eval.".to_owned()], Some(("Restart console", Kind::Danger)));
        notice(ui, Tone::Warning, "Site is behind master", &["Built 3f2a9c1, master is 9be01d4.".to_owned()], Some(("Rebuild site", Kind::Primary)));
        notice(ui, Tone::Ok, "All good", &[], None);
        confirm_panel(
            ui,
            Confirm {
                tone: ConfirmTone::Info,
                title: "Publish to runners from master",
                lines: &["Builds the exe and the runner package, uploads them to the hub.".to_owned()],
                blockers: &[],
                ack: None,
                confirm_label: "Publish now",
                confirm_kind: Kind::Primary,
                confirm_disabled: None,
                check_again: true,
            },
        );
        confirm_panel(
            ui,
            Confirm {
                tone: ConfirmTone::Critical,
                title: "Publish feature/x instead of master",
                lines: &["Runners normally get master.".to_owned()],
                blockers: &["Uncommitted changes in apps/runner.".to_owned()],
                ack: Some((ack, "Publish feature/x anyway")),
                confirm_label: "Publish now",
                confirm_kind: Kind::Danger,
                confirm_disabled: None,
                check_again: true,
            },
        );
    });
    ui.add_space(24.0);
    section(ui, "Tabs, toggle, job row", None, |ui| {
        block_tabs(ui, tab, &[(0u8, "Station"), (1, "Console"), (2, "Site server"), (3, "Build")]);
        tab_panel(ui, |ui| {
            ui.label(log_line("2026-11-30 21:04:11 station started"));
        });
        ui.add_space(8.0);
        toggle(ui, lan, "Open to the LAN", "On: phones on this Wi-Fi can open the site", "Off: only this PC can open the site");
        ui.add_space(8.0);
        job_row_ui(ui, &job(), None, true);
    });
}

#[test]
#[ignore = "renders through wgpu; run with --ignored"]
fn gallery_snapshot() {
    let (mut tab, mut ack, mut lan) = (1u8, false, true);
    let mut h = harness(760.0, 900.0, 1.0, move |ui| gallery(ui, &mut tab, &mut ack, &mut lan));
    let mut results = egui_kittest::SnapshotResults::new();
    snap(&mut h, "ui_gallery", &mut results);
    results.unwrap();
}

/// Both control sizes are exactly 32 and 26 points high, whatever the kind or state.
#[test]
fn buttons_have_exactly_two_heights() {
    let (mut tab, mut ack, mut lan) = (1u8, false, true);
    let h = harness_headless(760.0, 2400.0, move |ui| gallery(ui, &mut tab, &mut ack, &mut lan));
    let mut found = 0;
    for label in ["Restart console", "Rebuilding 1:23", "Rebuild site", "Publish now", "Cancel", "Check again"] {
        for node in h.query_all_by_label(label) {
            let height = node.rect().height();
            assert!(
                (height - HEIGHT_MD).abs() < 0.6 || (height - HEIGHT_SM).abs() < 0.6,
                "{label} is {height} high"
            );
            found += 1;
        }
    }
    assert!(found >= 12, "only {found} buttons found");
}
