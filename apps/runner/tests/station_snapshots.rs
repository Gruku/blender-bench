// User intent: every station-window state is drawn offscreen and checked two ways: clicks produce the right Actions and
// every control follows the size and reason rules (always), and a committed picture per state shows what changed.
#![cfg(windows)]
mod common;
use bench_runner::station::web::SiteCmd;
use bench_runner::station_gui::{
    actions::{Action, ConsoleOp, ZoomStep},
    draw::draw,
    fixtures,
};
use bench_runner::ui::{HEIGHT_MD, HEIGHT_SM};
use common::{harness, harness_headless, snap};
use eframe::egui::accesskit::Role;
use egui_kittest::kittest::{NodeT, Queryable};
use std::{cell::RefCell, rc::Rc};

fn fixture(name: &str) -> fixtures::Fixture {
    fixtures::all().into_iter().find(|f| f.name == name).unwrap_or_else(|| panic!("no fixture {name}"))
}

/// A headless window drawing one fixture; the Actions its clicks produce collect in the returned cell.
fn open<'a>(name: &str, width: f32) -> (egui_kittest::Harness<'a>, Rc<RefCell<Vec<Action>>>) {
    let fixtures::Fixture { view, mut ui, .. } = fixture(name);
    let out = Rc::new(RefCell::new(Vec::new()));
    let sink = out.clone();
    let h = harness_headless(width, 900.0, move |u| sink.borrow_mut().extend(draw(u, &view, &mut ui, false)));
    (h, out)
}

#[test]
fn every_fixture_draws_at_three_widths() {
    for f in fixtures::all() {
        for width in [520.0, 760.0, 1100.0] {
            let (_h, _out) = open(f.name, width);
        }
    }
}

#[test]
fn rebuild_on_the_idle_window_is_a_site_rebuild_action() {
    let (mut h, out) = open("idle", 760.0);
    h.get_by_label("Rebuild site").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [Action::Site(SiteCmd::Rebuild)]);
}

#[test]
fn a_running_build_turns_its_button_into_the_running_verb() {
    let (h, out) = open("site-building", 760.0);
    assert!(h.query_by_label_contains("Rebuilding 1:23").is_some());
    assert!(out.borrow().is_empty());
}

#[test]
fn the_idle_window_says_all_running_and_has_no_needs_you_section() {
    let (h, _out) = open("idle", 760.0);
    assert!(h.query_by_label("All running").is_some());
    assert!(h.query_by_label("NEEDS YOU").is_none());
}

/// R5: a stale console is named in Needs you with its restart button and what the restart ends.
#[test]
fn a_stale_console_is_in_needs_you_with_what_a_restart_interrupts() {
    let (h, _out) = open("console-stale-one-eval", 760.0);
    assert!(h.query_by_label("NEEDS YOU").is_some());
    assert!(h.query_by_label("Console runs older code").is_some());
    assert!(h.query_by_label_contains("Restarting ends 1 job running").is_some());
    assert_eq!(h.query_all_by_label("Restart console").count(), 2, "one in Needs you, one in the Console row");
}

/// A click in Needs you that opens a panel lower down says where the panel is (nothing happens out of sight).
#[test]
fn the_update_item_points_at_its_confirm_panel() {
    let (h, _out) = open("update-confirm-blocked", 760.0);
    assert!(h.query_by_label_contains("Confirm or cancel under This station below").is_some());
    assert_eq!(h.query_all_by_label("Update station...").count(), 1, "only the (disabled) button under This station, not a second one in Needs you");
}

/// R4: Restart while an eval runs asks first, from either button (Needs you or the Console row).
#[test]
fn restarting_the_console_during_an_eval_opens_the_confirm_panel() {
    for which in [0, 1] {
        let (mut h, out) = open("console-stale-one-eval", 760.0);
        h.query_all_by_label("Restart console").nth(which).unwrap().click();
        h.run();
        assert_eq!(out.borrow().as_slice(), [Action::OpenConsoleConfirm(ConsoleOp::Restart)], "button {which}");
    }
}

/// The confirm panel opens next to the button that was pressed: under the Console row for the row's button, under its
/// Needs-you item for that one.
#[test]
fn the_confirm_panel_opens_beside_the_button_that_opened_it() {
    for which in [0usize, 1] {
        let fixtures::Fixture { view, mut ui, .. } = fixture("console-stale-one-eval");
        let mut h = harness_headless(760.0, 1200.0, move |u| {
            for a in draw(u, &view, &mut ui, false) {
                match a {
                    Action::OpenConsoleConfirm(op) => ui.console_confirm = Some(op),
                    Action::CancelConsole | Action::ConfirmConsole => ui.console_confirm = None,
                    _ => {}
                }
            }
        });
        let pressed_y = h.query_all_by_label("Restart console").nth(which).unwrap().rect().min.y;
        h.query_all_by_label("Restart console").nth(which).unwrap().click();
        h.run();
        let panel_y = h.get_by_label("Restart the console while work is running").rect().min.y;
        let (row_y, attention_y) = {
            let ys: Vec<f32> = h.query_all_by_label("Restart console").map(|n| n.rect().min.y).collect();
            (ys.last().copied().unwrap(), ys.first().copied().unwrap())
        };
        if which == 1 {
            assert!(panel_y > row_y && panel_y > pressed_y, "panel at {panel_y}, row button at {row_y}");
        } else {
            // The Needs-you item gave up its button for the panel; the row's button is the only one left, far below.
            assert!(panel_y < row_y && panel_y < 400.0, "panel at {panel_y} should sit in Needs you, above the row ({row_y}, {attention_y})");
        }
    }
}

#[test]
fn restarting_an_idle_console_just_restarts_it() {
    let (mut h, out) = open("idle", 760.0);
    h.get_by_label("Restart console").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [Action::RestartConsole]);
}

#[test]
fn the_console_confirm_panel_names_the_loss_and_confirms_with_its_own_button() {
    let (mut h, out) = open("console-restart-confirm", 760.0);
    assert!(h.query_by_label_contains("Restart the console while work is running").is_some());
    assert!(h.query_by_label_contains("1 job running now will end").is_some());
    h.get_by_label("Restart now").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [Action::ConfirmConsole]);
}

#[test]
fn publishing_from_another_branch_needs_the_box_ticked() {
    let (mut h, out) = open("publish-confirm-off-master", 760.0);
    // The button reads "Publish now" and is disabled with a printed reason until the box is ticked.
    assert!(h.query_by_label_contains("Tick the box above").is_some(), "no printed reason");
    h.get_by_label("Publish now").click();
    h.run();
    assert!(out.borrow().is_empty(), "a disabled button acted: {:?}", out.borrow());
}

#[test]
fn quitting_with_an_eval_running_asks_first() {
    let (h, _out) = open("quit-confirm", 760.0);
    assert!(h.query_by_label_contains("Quit while work is running").is_some());
    assert!(h.query_by_label_contains("Running now: a running job").is_some());
}

/// Passive splatting: a switch with one status line; turning it on asks first (GPU), turning it off does not.
#[test]
fn passive_splatting_asks_before_it_turns_on_and_not_before_it_turns_off() {
    let (mut h, out) = open("idle", 760.0);
    assert!(h.query_by_label_contains("Off: splats are made only when you queue them").is_some());
    h.get_by_label("Passive splatting").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [Action::OpenBackfillConfirm]);
    let (mut h, out) = open("passive-splatting-confirm", 760.0);
    assert!(h.query_by_label_contains("Turn on passive splatting on this PC").is_some());
    assert!(h.query_by_label_contains("this PC's GPU makes one missing splat").is_some());
    h.get_by_label("Turn on").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [Action::SetBackfill(true)]);
    let (mut h, out) = open("passive-splatting-on", 760.0);
    assert!(h.query_by_label_contains("On: making brig-at-sunrise-fable (running) · 41 left · 3 made this session · 1 skipped").is_some());
    h.get_by_label("Passive splatting").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [Action::SetBackfill(false)], "off needs no question");
}

#[test]
fn a_runner_block_shows_its_passive_splatting_read_only() {
    let (h, _out) = open("passive-splatting-on", 760.0);
    assert!(h.query_by_label_contains("Passive splatting: waiting: the queue is busy · 120 left").is_some());
    assert_eq!(h.query_all_by_label("Passive splatting").count(), 1, "the runner's line is text, not a second switch");
}

#[test]
fn a_console_without_passive_splatting_says_so_and_offers_no_switch() {
    let (h, out) = open("passive-splatting-unavailable", 760.0);
    assert!(h.query_by_label_contains("this console does not have passive splatting").is_some());
    assert!(h.query_by_label_contains("Unavailable: not read from the console yet").is_some());
    assert!(out.borrow().is_empty());
}

/// R3: a runner block shows what runs, the queue, the last finished job and the agent version.
#[test]
fn a_busy_runner_shows_its_job_queue_and_last_result() {
    let (h, _out) = open("runner-busy", 760.0);
    assert!(h.query_by_label("Renderbox").is_some());
    assert!(h.query_by_label_contains("1 running · 3 queued").is_some());
    assert!(h.query_all_by_label_contains("brig-at-sunrise · fable").count() >= 2, "the running job and the last result");
    assert!(h.query_by_label_contains("3 queued: eval goldfish · sonnet-5, splat abandoned-village +1").is_some());
    assert!(h.query_by_label_contains("last: eval brig-at-sunrise · fable ok 12 min ago").is_some());
    assert!(h.query_by_label_contains("agent 0.5.2").is_some());
}

#[test]
fn offline_runners_say_why() {
    for (name, words) in [
        ("runner-offline", "no answer in 8 s"),
        ("runner-token-rejected", "token rejected: fix it in Eval Lab, RUNNER CONNECTION"),
        ("runner-relay-down", "agent connected, console not answering"),
    ] {
        let (h, _out) = open(name, 760.0);
        assert!(h.query_all_by_label_contains(words).count() >= 1, "{name}: {words}");
    }
    let (h, _out) = open("hub-down", 760.0);
    assert!(h.query_by_label_contains("status unknown: the hub is not answering").is_some());
    assert_eq!(h.query_all_by_label("The hub is not answering").count(), 1, "one notice, not one per runner");
}

#[test]
fn a_runner_behind_the_published_version_says_it_updates_when_idle() {
    let (h, _out) = open("runner-behind-published", 760.0);
    assert!(h.query_by_label_contains("agent 0.5.2, published 0.5.3: updates when its queue is idle").is_some());
}

#[test]
fn zoom_buttons_send_zoom_actions() {
    let (mut h, out) = open("idle", 760.0);
    assert!(h.query_by_label("150%").is_some());
    h.get_by_label("Zoom +").click();
    h.run();
    h.get_by_label("Zoom -").click();
    h.run();
    assert_eq!(out.borrow().as_slice(), [Action::Zoom(ZoomStep::In), Action::Zoom(ZoomStep::Out)]);
}

/// The page is one column below 1000 pt and two from there on: Runners sits to the right of This PC.
#[test]
fn the_page_has_two_columns_from_a_thousand_points() {
    let x_of = |h: &egui_kittest::Harness<'_>, label: &str| h.get_by_label(label).rect().min.x;
    let (narrow, _) = open("idle", 760.0);
    assert!((x_of(&narrow, "RUNNERS") - x_of(&narrow, "THIS PC")).abs() < 1.0, "one column");
    let (wide, _) = open("idle", 1100.0);
    assert!(x_of(&wide, "RUNNERS") > x_of(&wide, "THIS PC") + 300.0, "two columns");
}

/// R2: every button in every state is 32 or 26 points high.
#[test]
fn every_button_is_one_of_two_heights() {
    let mut checked = 0;
    for f in fixtures::all() {
        let (h, _out) = open(f.name, 760.0);
        for node in h.query_all_by_role(Role::Button) {
            let height = node.rect().height();
            let label = node.accesskit_node().label().unwrap_or_default().to_owned();
            assert!((height - HEIGHT_MD).abs() < 0.6 || (height - HEIGHT_SM).abs() < 0.6, "{}: button {label:?} is {height} high", f.name);
            checked += 1;
        }
    }
    assert!(checked > 60, "only {checked} buttons found");
}

/// R7: a disabled button never stands without its reason printed on screen.
#[test]
fn every_disabled_button_has_a_printed_reason() {
    for f in fixtures::all() {
        let (_h, _out) = open(f.name, 760.0);
        let bare = bench_runner::ui::take_unexplained_disabled();
        assert!(bare.is_empty(), "{}: disabled without a reason: {bare:?}", f.name);
    }
}

/// The walk: a stale console with an eval running. Read the header, press Restart console in Needs you, read the confirm
/// panel, cancel it, press again and confirm. Each click changes the screen in the same frame (R7).
#[test]
fn walk_the_stale_console_restart_end_to_end() {
    let fixtures::Fixture { view, mut ui, .. } = fixture("console-stale-one-eval");
    let applied = Rc::new(RefCell::new(Vec::new()));
    let sink = applied.clone();
    let mut h = harness_headless(760.0, 900.0, move |u| {
        for a in draw(u, &view, &mut ui, false) {
            // What apply does to the window's own state; the station-side effects are not needed here.
            match &a {
                Action::OpenConsoleConfirm(op) => ui.console_confirm = Some(*op),
                Action::CancelConsole => ui.console_confirm = None,
                Action::ConfirmConsole => ui.console_confirm = None,
                _ => {}
            }
            sink.borrow_mut().push(a);
        }
    });
    assert!(h.query_by_label("1 needs you").is_some(), "the header says something needs the operator");
    h.query_all_by_label("Restart console").next().unwrap().click();
    h.run();
    assert!(h.query_by_label("Restart the console while work is running").is_some(), "the confirm panel opened in the same frame");
    assert!(h.query_by_label_contains("1 job running now will end").is_some());
    h.get_by_label("Cancel").click();
    h.run();
    assert!(h.query_by_label("Restart the console while work is running").is_none(), "cancel closed it");
    h.query_all_by_label("Restart console").next().unwrap().click();
    h.run();
    h.get_by_label("Restart now").click();
    h.run();
    assert_eq!(
        applied.borrow().as_slice(),
        [Action::OpenConsoleConfirm(ConsoleOp::Restart), Action::CancelConsole, Action::OpenConsoleConfirm(ConsoleOp::Restart), Action::ConfirmConsole]
    );
}

/// The station's default zoom (150%): pictures are taken at it, so they show what the operator sees.
const SNAP_PPP: f32 = 1.5;

/// States that change the page's layout or content a lot also get the two-column picture.
const WIDE_ALSO: &[&str] = &["idle", "console-stale-one-eval", "runner-busy", "hub-down", "needs-you-many"];

#[test]
#[ignore = "renders through wgpu; run with --ignored"]
fn snapshots() {
    let mut results = egui_kittest::SnapshotResults::new();
    for f in fixtures::all() {
        let widths: &[f32] = if WIDE_ALSO.contains(&f.name) { &[760.0, 1100.0] } else { &[760.0] };
        for &width in widths {
            let fixtures::Fixture { view, mut ui, .. } = fixture(f.name);
            let mut h = harness(width, 900.0, SNAP_PPP, move |u| {
                draw(u, &view, &mut ui, false);
            });
            snap(&mut h, &format!("station-{}-{}", f.name, width as u32), &mut results);
        }
    }
    results.unwrap();
}
