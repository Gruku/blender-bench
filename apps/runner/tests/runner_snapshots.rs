// User intent: every runner-window state is drawn offscreen with the shared theme; clicks produce the right actions
// (Stop while an eval runs asks first), every control is one of the two sizes, and a committed picture shows each state.
#![cfg(windows)]
mod common;
use bench_runner::progress::{Chip, ChipState, JobRow};
use bench_runner::runner_view::{draw, Form, RunnerAction, RunnerUi, RunnerView};
use bench_runner::ui::{HEIGHT_MD, HEIGHT_SM};
use common::{harness, harness_headless, snap};
use eframe::egui::accesskit::Role;
use egui_kittest::kittest::{NodeT, Queryable};
use std::{cell::RefCell, collections::HashMap, rc::Rc};

fn idle() -> RunnerView {
    RunnerView {
        version: "0.6.0".into(),
        setup: false,
        started: true,
        enabled: true,
        hub_online: true,
        console_up: true,
        running: 0,
        pending: 0,
        has_console: true,
        jobs: Vec::new(),
        log_lines: vec!["21:02:11 runner started".into(), "21:02:13 hub connected".into(), "21:02:15 console up on 127.0.0.1:8765".into()],
    }
}

fn splat() -> JobRow {
    JobRow {
        id: "j7".into(),
        kind: "SPLAT".into(),
        run_id: "brig-at-sunrise-fable".into(),
        title: "brig-at-sunrise · fable".into(),
        stage: "training".into(),
        chips: vec![
            Chip { label: "views".into(), state: ChipState::Done },
            Chip { label: "train".into(), state: ChipState::Running },
            Chip { label: "pack".into(), state: ChipState::Pending },
        ],
        bar: Some(0.62),
        bar_text: "step 18,600 of 30,000".into(),
        detail: "loss 0.021 · 41k splats · 14 min left".into(),
        overall: Some(0.55),
        ..Default::default()
    }
}

fn eval() -> JobRow {
    JobRow { id: "j1".into(), kind: "EVAL".into(), run_id: "goldfish-sonnet-5".into(), title: "goldfish · sonnet-5".into(), stage: "turn 14".into(), bar: Some(0.4), bar_text: "turn 14 of ~35".into(), ..Default::default() }
}

fn queued(title: &str) -> JobRow {
    JobRow { id: format!("q-{title}"), kind: "EVAL".into(), title: title.into(), queued: true, ..Default::default() }
}

fn ui_state() -> RunnerUi {
    RunnerUi { form: Form { hub_url: "https://runner.example.invalid/hub".into(), token: String::new(), folder: "C:\\bench-runner".into() }, autostart: true, ..Default::default() }
}

/// Every named state: (name, view, ui state).
#[allow(clippy::vec_init_then_push)]
fn states() -> Vec<(&'static str, RunnerView, RunnerUi)> {
    let mut out = Vec::new();
    out.push(("setup", RunnerView { setup: true, started: false, ..idle() }, ui_state()));
    out.push(("idle", idle(), ui_state()));
    out.push(("splat-running", RunnerView { running: 1, pending: 2, jobs: vec![splat(), queued("goldfish · opus"), queued("abandoned-village")], ..idle() }, ui_state()));
    out.push(("hub-disconnected", RunnerView { hub_online: false, console_up: true, ..idle() }, ui_state()));
    out.push(("console-starting", RunnerView { console_up: false, ..idle() }, ui_state()));
    out.push(("stopped", RunnerView { enabled: false, hub_online: false, console_up: false, ..idle() }, ui_state()));
    let busy = RunnerView { running: 1, pending: 1, jobs: vec![eval(), queued("robotic-arm · gemini-3")], ..idle() };
    out.push(("stop-confirm", busy.clone(), RunnerUi { stop_confirm: true, ..ui_state() }));
    out.push(("quit-confirm", busy, RunnerUi { quit_confirm: true, ..ui_state() }));
    out.push(("error", idle(), RunnerUi { error: Some("That folder has no setup-and-start-runner.ps1. Pick the extracted runner package.".into()), ..ui_state() }));
    out.push(("settings", idle(), RunnerUi { show_settings: true, ..ui_state() }));
    out.push(("restart-confirm", RunnerView { running: 1, pending: 1, jobs: vec![eval(), queued("robotic-arm · gemini-3")], ..idle() }, RunnerUi { show_settings: true, restart_confirm: true, ..ui_state() }));
    out.push(("queued-only", RunnerView { pending: 2, jobs: vec![queued("goldfish · opus"), queued("robotic-arm · gemini-3")], ..idle() }, ui_state()));
    out.push(("logs", idle(), RunnerUi { show_logs: true, ..ui_state() }));
    out.push(("picture", RunnerView { running: 1, jobs: vec![splat()], ..idle() }, RunnerUi { zoom: Some(splat()), ..ui_state() }));
    out
}

/// The preview opens full screen from its button, and Close or Esc leaves.
#[test]
fn a_preview_opens_full_screen_and_closes_again() {
    let view = RunnerView { running: 1, jobs: vec![splat()], ..idle() };
    let out = Rc::new(RefCell::new(Vec::new()));
    let sink = out.clone();
    let mut ui_s = ui_state();
    let mut textures = HashMap::new();
    let mut h = harness_headless(900.0, 700.0, move |u| {
        textures.entry("j7".to_owned()).or_insert_with(|| u.ctx().load_texture("t", eframe::egui::ColorImage::filled([64, 32], eframe::egui::Color32::GRAY), Default::default()));
        sink.borrow_mut().extend(draw(u, &view, &mut ui_s, &textures));
    });
    h.get_by_label("Full screen").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [RunnerAction::OpenPicture("j7".into())]);
    h.get_by_label("Close (Esc)").click();
    h.run();
    assert_eq!(out.borrow().last(), Some(&RunnerAction::ClosePicture));
    h.get_by_label("Full screen").click();
    h.run();
    h.key_press(eframe::egui::Key::Escape);
    h.run();
    assert_eq!(out.borrow().iter().filter(|a| **a == RunnerAction::ClosePicture).count(), 2, "{:?}", out.borrow());
}

/// A job that ends while it fills the screen keeps its picture and says so.
#[test]
fn a_finished_job_stays_on_screen() {
    let out = Rc::new(RefCell::new(Vec::new()));
    let sink = out.clone();
    let view = idle();
    let mut ui_s = RunnerUi { zoom: Some(splat()), ..ui_state() };
    let textures = HashMap::new();
    let h = harness_headless(900.0, 700.0, move |u| sink.borrow_mut().extend(draw(u, &view, &mut ui_s, &textures)));
    assert!(h.query_by_label_contains("This job has ended").is_some());
    assert!(out.borrow().is_empty());
}

fn open<'a>(name: &str, width: f32) -> (egui_kittest::Harness<'a>, Rc<RefCell<Vec<RunnerAction>>>) {
    let (_, view, mut ui) = states().into_iter().find(|s| s.0 == name).unwrap_or_else(|| panic!("no state {name}"));
    let out = Rc::new(RefCell::new(Vec::new()));
    let sink = out.clone();
    let textures = HashMap::new();
    let h = harness_headless(width, 1500.0, move |u| sink.borrow_mut().extend(draw(u, &view, &mut ui, &textures)));
    (h, out)
}

#[test]
fn every_state_draws_at_a_narrow_and_a_wide_window() {
    for (name, ..) in states() {
        for width in [440.0, 560.0, 900.0] {
            let (_h, _out) = open(name, width);
        }
    }
}

#[test]
fn stopping_an_idle_runner_just_stops_it() {
    let (mut h, out) = open("idle", 560.0);
    h.get_by_label("Stop").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [RunnerAction::Stop]);
}

#[test]
fn stopping_with_an_eval_running_asks_first() {
    // Pressing Stop acts on nothing yet: the confirm panel opens in the same frame.
    let (mut h, out) = open("splat-running", 560.0);
    h.get_by_label("Stop").click();
    h.run();
    assert!(out.borrow().is_empty(), "a running job was stopped without asking: {:?}", out.borrow());
    assert!(h.query_by_label_contains("Stop the runner while work is running").is_some());
    // The panel's own button then stops it.
    h.get_by_label("Stop now").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [RunnerAction::Stop]);
}

/// Save and restart ends what runs, so it asks too; with only queued jobs, Stop and Quit ask as well.
#[test]
fn restarting_or_stopping_with_work_waiting_asks_first() {
    let (mut h, out) = open("restart-confirm", 560.0);
    assert!(h.query_by_label_contains("Restart the runner while work is running").is_some());
    h.get_by_label("Save and restart now").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [RunnerAction::SaveAndRestart], "{:?}", out.borrow());
    let (mut h, out) = open("queued-only", 560.0);
    h.get_by_label("Stop").click();
    h.run();
    assert!(out.borrow().is_empty(), "stopped with jobs waiting without asking");
    assert!(h.query_by_label_contains("Queue now: 0 running, 2 queued").is_some());
    let (mut h, out) = open("queued-only", 560.0);
    h.get_by_label("Quit").click();
    h.run();
    assert!(out.borrow().is_empty(), "quit with jobs waiting without asking");
}

#[test]
fn quitting_with_an_eval_running_asks_first() {
    let (h, _out) = open("quit-confirm", 560.0);
    assert!(h.query_by_label_contains("Quit while work is running").is_some());
    let (mut idle, out) = open("idle", 560.0);
    idle.get_by_label("Quit").click();
    idle.run();
    assert_eq!(out.borrow().as_slice(), [RunnerAction::Quit]);
}

#[test]
fn states_say_their_words() {
    let (h, _) = open("hub-disconnected", 560.0);
    assert!(h.query_by_label("connecting…").is_some());
    let (h, _) = open("console-starting", 560.0);
    assert!(h.query_by_label_contains("starting… (first run installs Blender + Python)").is_some());
    let (h, _) = open("stopped", 560.0);
    assert!(h.query_by_label("Start").is_some() && h.query_by_label("Stop").is_none());
    let (h, _) = open("splat-running", 560.0);
    assert!(h.query_by_label_contains("running 1, 2 queued").is_some());
    assert!(h.query_by_label_contains("Queued: EVAL goldfish · opus").is_some());
    let (h, _) = open("error", 560.0);
    assert!(h.query_by_label_contains("That folder has no setup-and-start-runner.ps1").is_some());
}

#[test]
fn connect_and_the_toggles_send_their_actions() {
    let (mut h, out) = open("setup", 560.0);
    h.get_by_label("Connect").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [RunnerAction::Connect]);
    let (mut h, out) = open("idle", 560.0);
    h.get_by_label("Check for update").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [RunnerAction::CheckUpdate]);
}

/// R2 and R7 on the runner window too: two heights, and a disabled button prints its reason.
#[test]
fn every_button_is_one_of_two_heights_and_every_disabled_one_explains_itself() {
    let mut checked = 0;
    for (name, ..) in states() {
        let (h, _out) = open(name, 560.0);
        for node in h.query_all_by_role(Role::Button) {
            let height = node.rect().height();
            let label = node.accesskit_node().label().unwrap_or_default().to_owned();
            assert!((height - HEIGHT_MD).abs() < 0.6 || (height - HEIGHT_SM).abs() < 0.6, "{name}: button {label:?} is {height} high");
            checked += 1;
        }
        let bare = bench_runner::ui::take_unexplained_disabled();
        assert!(bare.is_empty(), "{name}: disabled without a reason: {bare:?}");
    }
    assert!(checked > 25, "only {checked} buttons found");
}

#[test]
#[ignore = "renders through wgpu; run with --ignored"]
fn snapshots() {
    let mut results = egui_kittest::SnapshotResults::new();
    for (name, view, mut ui) in states() {
        // The two states that show a job picture get a stand-in one (render | ground truth shaped).
        let with_picture = matches!(name, "splat-running" | "picture");
        let mut textures = HashMap::new();
        let mut h = harness(560.0, 700.0, 1.0, move |u| {
            if with_picture {
                textures.entry("j7".to_owned()).or_insert_with(|| u.ctx().load_texture("t", eframe::egui::ColorImage::filled([256, 128], eframe::egui::Color32::from_rgb(90, 120, 150)), Default::default()));
            }
            draw(u, &view, &mut ui, &textures);
        });
        snap(&mut h, &format!("runner-{name}"), &mut results);
    }
    results.unwrap();
}
