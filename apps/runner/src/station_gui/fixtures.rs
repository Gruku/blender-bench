// User intent: named station-window states (idle, building, failing, stale, blocked, confirming...) as plain data, so
// every state can be photographed and clicked offscreen and reviewed in a diff before it ships.
use super::{actions::*, view::*, Pane};
use crate::station::backfill::{Backfill, Making};
use crate::station::console_code::ConsoleCode;
use crate::progress::{Chip, ChipState, JobRow};
use crate::station::{
    publish::PublishPlan,
    self_update::Failure,
    status::{DoneJob, Health, HubRunner, HubStatus, Published, Route, RunnerStatus},
};
use crate::ui::Tone;
use std::time::Duration;

pub struct Fixture {
    pub name: &'static str,
    pub view: StationView,
    pub ui: UiState,
}

fn fresh_ui() -> UiState {
    UiState::new("C:\\bench".into(), true)
}

/// The moment every fixture's "ago" is measured from.
pub const NOW: u64 = 1_796_072_651;

pub const HUB_BASE: &str = "https://runner.example.invalid/hub";

/// The Renderbox runner, online and idle.
pub fn renderbox() -> RunnerStatus {
    let mut r = RunnerStatus::blank("renderbox-hub", "Renderbox", &format!("{HUB_BASE}/r/renderbox"), true, true, Route::Hub);
    r.health = Health::Online;
    r.reachable = Some(true);
    r.ms = 142;
    r.agent_version = Some("0.5.2".into());
    r.last_ok_ago = Some(Duration::from_secs(4));
    r
}

/// Passive splatting switched off, nothing made yet.
pub fn backfill_off() -> Backfill {
    Backfill { enabled: false, state: "off".into(), remaining: Some(293), ..Default::default() }
}

/// Passive splatting on and making one splat.
pub fn backfill_making() -> Backfill {
    Backfill {
        enabled: true,
        state: "making".into(),
        making: Some(Making { run_id: Some("brig-at-sunrise-fable".into()), state: "running".into() }),
        remaining: Some(41),
        done_this_session: 3,
        skipped_count: 1,
        ..Default::default()
    }
}

/// The hub, answering (or not, with the reason).
pub fn hub(ok: bool, error: Option<&str>) -> HubStatus {
    HubStatus {
        base: HUB_BASE.into(),
        ok: Some(ok),
        runners: if ok { vec![HubRunner { id: "renderbox".into(), online: true, version: Some("0.5.2".into()) }] } else { Vec::new() },
        error: error.map(str::to_owned),
        ms: 88,
        published: ok.then(|| Published { version: "0.5.2".into(), package_revision: Some("4d2d018".into()) }),
    }
}

/// Everything running and up to date: the picture the operator wants to see most of the time.
pub fn idle() -> StationView {
    StationView {
        version: "0.5.2".into(),
        setup: None,
        site: SiteBlock {
            enabled: true,
            live: Some(LiveBuild { head: Some("9be01d4a".into()), slot: "a".into(), port: 3002, built_ago: "12 min ago".into() }),
            phase: "serving".into(),
            building: None,
            last_build: Some(LastBuild { ok: true, ago: "12 min ago".into(), took: Duration::from_secs(95), message: String::new() }),
            rebuild_suggested: None,
            branch: Some("master".into()),
            web_port: 3001,
        },
        console: ConsoleBlock { enabled: true, up: true, running: 0, pending: 0, port: 8766, tools_installing: false, jobs: Vec::new(), code: CodeState::Fresh, code_lines: Vec::new(), backfill: Some(backfill_off()), backfill_error: None },
        tools: Line::new(Tone::Ok, "installed"),
        lan: LanBlock {
            enabled: true,
            url: Some("http://192.0.2.135:3001/dev/evals".into()),
            firewall: Some(true),
            port: 3001,
            local_url: "http://127.0.0.1:3001/dev/evals".into(),
            listen_problem: None,
        },
        station: StationBlock {
            running_line: "bench-runner 0.5.2 built from 4d2d018".into(),
            status: Line::new(Tone::Ok, "up to date with the checkout"),
            outdated: false,
            updating: None,
            failure: None,
            note: None,
            blockers: Vec::new(),
            problem: None,
            confirm_lines: vec![
                "Builds bench-runner 0.6.0 from master (apps/runner at 4d2d018), installs it over bench-runner.exe and restarts into it.".into(),
                "The console and the site server keep running through the restart and the new station adopts them; the :3001 address is unreachable for a few seconds while it starts.".into(),
                "A failed build changes nothing. If the new exe does not come up, the old one is put back.".into(),
            ],
        },
        publish: PublishBlock { status: Line::new(Tone::Idle, "idle"), running: None, failed_tail: Vec::new() },
        runners: RunnersBlock {
            registry_error: None,
            checked_secs_ago: Some(4),
            runners: vec![renderbox()],
            hub: Some(hub(true, None)),
        },
        updating_station: false,
        quit_busy: Vec::new(),
        config_path: "C:\\Users\\op\\.blender-bench\\station.toml".into(),
        state_dir: "C:\\Users\\op\\AppData\\Local\\BlenderBench\\station".into(),
        log_lines: vec![
            "21:02:11 station 0.5.2 started".into(),
            "21:02:13 site: serving build 9be01d4a from slot a".into(),
            "21:02:14 console: up on :8766".into(),
            "21:04:40 runners: 1 of 1 answering".into(),
        ],
        zoom: crate::station::DEFAULT_ZOOM,
        uptime_secs: 3600,
        now_unix: NOW,
    }
}

pub fn eval_job() -> JobRow {
    JobRow {
        id: "j1".into(),
        kind: "EVAL".into(),
        run_id: "goldfish-sonnet-5".into(),
        title: "goldfish · sonnet-5".into(),
        stage: "turn 14 · running execute_blender_code".into(),
        chips: vec![
            Chip { label: "brief".into(), state: ChipState::Done },
            Chip { label: "build".into(), state: ChipState::Running },
            Chip { label: "render".into(), state: ChipState::Pending },
        ],
        bar: Some(0.4),
        bar_text: "turn 14 of ~35".into(),
        detail: "6 min elapsed".into(),
        ..Default::default()
    }
}

pub fn splat_job() -> JobRow {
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

fn queued(kind: &str, title: &str) -> JobRow {
    JobRow { id: format!("q-{title}"), kind: kind.into(), title: title.into(), queued: true, ..Default::default() }
}

fn fx(name: &'static str, view: StationView) -> Fixture {
    Fixture { name, view, ui: fresh_ui() }
}

/// Every named state, in the order the snapshot gallery shows them.
pub fn all() -> Vec<Fixture> {
    let mut out = Vec::new();
    out.push(fx("idle", idle()));

    let mut v = StationView::setup("0.5.2", None);
    v.log_lines.clear();
    out.push(fx("setup", v));

    let mut v = idle();
    v.site.building = Some(BuildingNow { slot: "b".into(), head: Some("c3f9a21e".into()), elapsed: Duration::from_secs(83), last_line: "Creating an optimized production build ...".into() });
    v.site.rebuild_suggested = None;
    out.push(fx("site-building", v));

    let mut v = idle();
    v.site.last_build = Some(LastBuild { ok: false, ago: "3 min ago".into(), took: Duration::from_secs(41), message: "next build failed: Type error in apps/web/pages/dev/evals.tsx".into() });
    v.site.rebuild_suggested = Some(("9be01d4a".into(), "c3f9a21e".into()));
    out.push(fx("build-failed", v));

    let mut v = idle();
    v.console.running = 1;
    v.console.jobs = vec![eval_job()];
    v.console.code = CodeState::Stale("started on 3f2a9c1, checkout has 9be01d4: 3 commits touch the console or harness".into());
    v.console.code_lines = vec![
        (true, "Console runs older code (started on 3f2a9c1, checkout has 9be01d4: 3 commits touch the console or harness). Restart it to load the checkout.".into()),
        (true, "1 eval running: restarting interrupts it.".into()),
    ];
    out.push(fx("console-stale-one-eval", v));

    let mut v = idle();
    v.runners.runners[0].reachable = Some(false);
    v.runners.runners[0].health = Health::NoAnswer;
    v.runners.runners[0].error = Some("no answer in 8 s".into());
    v.runners.runners[0].offline_for = Some(Duration::from_secs(190));
    out.push(fx("runner-offline", v));

    let mut v = idle();
    {
        let r = &mut v.runners.runners[0];
        r.running = 1;
        r.pending = 3;
        r.jobs = vec![splat_job(), queued("EVAL", "goldfish · sonnet-5"), queued("SPLAT", "abandoned-village"), queued("EVAL", "robotic-arm · gemini-3")];
        r.last_done = Some(DoneJob { kind: "eval".into(), title: "brig-at-sunrise · fable".into(), status: "ok".into(), finished_unix: Some(NOW - 12 * 60) });
    }
    out.push(fx("runner-busy", v));

    let mut v = idle();
    {
        let r = &mut v.runners.runners[0];
        r.agent_version = Some("0.5.2".into());
        r.code = Some(ConsoleCode { state: "stale".into(), reason: Some("started on 3f2a9c1, checkout has 9be01d4: 3 commits touch the console or harness".into()), ..Default::default() });
    }
    v.runners.hub.as_mut().unwrap().published = Some(Published { version: "0.5.3".into(), package_revision: Some("9be01d4".into()) });
    out.push(fx("runner-behind-published", v));

    let mut v = idle();
    v.console.running = 1;
    v.console.jobs = vec![eval_job()];
    v.console.code = CodeState::Stale("started on 3f2a9c1, checkout has 9be01d4: 3 commits touch the console or harness".into());
    v.console.code_lines = vec![(true, "Console runs older code (started on 3f2a9c1, checkout has 9be01d4). Restart it to load the checkout.".into())];
    v.site.last_build = Some(LastBuild { ok: false, ago: "3 min ago".into(), took: Duration::from_secs(41), message: "next build failed: Type error in apps/web/pages/dev/evals.tsx".into() });
    v.site.rebuild_suggested = Some(("9be01d4a".into(), "c3f9a21e".into()));
    v.station.outdated = true;
    v.station.status = Line::new(Tone::Warning, "out of date: the checkout has bench-runner 0.6.0, this station is 0.5.2");
    v.lan.firewall = Some(false);
    v.runners.runners[0].health = Health::TokenRejected;
    v.runners.runners[0].reachable = Some(false);
    v.runners.runners[0].error = Some("token rejected: fix it in Eval Lab, RUNNER CONNECTION".into());
    out.push(fx("needs-you-many", v));

    let mut v = idle();
    v.runners.runners[0].health = Health::RelayDown;
    v.runners.runners[0].reachable = Some(false);
    v.runners.runners[0].error = Some("agent connected, console not answering".into());
    v.runners.runners[0].offline_for = Some(Duration::from_secs(95));
    out.push(fx("runner-relay-down", v));

    let mut v = idle();
    v.console.running = 1;
    v.console.pending = 2;
    v.console.jobs = vec![eval_job()];
    let mut f = fx("console-restart-confirm", v);
    f.ui.console_confirm = Some(ConsoleOp::Restart);
    out.push(f);

    let mut v = idle();
    v.runners.hub = Some(hub(false, Some("connection refused")));
    v.runners.runners[0].reachable = Some(false);
    v.runners.runners[0].health = Health::HubDown;
    v.runners.runners[0].error = Some("hub not answering".into());
    out.push(fx("hub-down", v));

    let mut v = idle();
    v.runners.runners[0].reachable = Some(false);
    v.runners.runners[0].health = Health::TokenRejected;
    v.runners.runners[0].error = Some("token rejected: fix it in Eval Lab, RUNNER CONNECTION".into());
    out.push(fx("runner-token-rejected", v));

    let mut v = idle();
    v.console.backfill = Some(backfill_making());
    v.runners.runners[0].backfill = Some(Backfill { enabled: true, state: "waiting".into(), reason: Some("the queue is busy".into()), remaining: Some(120), ..Default::default() });
    out.push(fx("passive-splatting-on", v));

    let mut f = fx("passive-splatting-confirm", idle());
    f.ui.backfill_confirm = true;
    out.push(f);

    let mut v = idle();
    v.console.backfill = None;
    v.console.backfill_error = Some("this console does not have passive splatting (restart it on newer code)".into());
    out.push(fx("passive-splatting-unavailable", v));

    let mut f = fx("publish-confirm-off-master", idle());
    f.ui.publish_confirm = Some(PublishConfirm {
        plan: PublishPlan { branch: Some("feature/station-ui-overhaul".into()), rev: Some("f2abc2a".into()), version: Some("0.5.2".into()), dirty: Vec::new(), problem: None },
        dry_run: false,
        ack: false,
    });
    out.push(f);

    let mut f = fx("publish-confirm-dirty", idle());
    f.ui.publish_confirm = Some(PublishConfirm {
        plan: PublishPlan { branch: Some("master".into()), rev: Some("4d2d018".into()), version: Some("0.5.2".into()), dirty: vec![" M apps/runner/src/gui.rs".into(), "?? apps/runner/src/ui/".into()], problem: None },
        dry_run: false,
        ack: false,
    });
    out.push(f);

    let mut v = idle();
    v.publish.status = Line::new(Tone::Busy, "publishing master at 4d2d018 (40 s)");
    v.publish.running = Some(PublishRunning { dry_run: false, branch: "master".into(), rev: "4d2d018".into(), elapsed: Duration::from_secs(40) });
    out.push(fx("publish-running", v));

    let mut v = idle();
    v.publish.status = Line::new(Tone::Critical, "failed: the hub rejected the upload (HTTP 413)");
    v.publish.failed_tail = vec!["uploading runner-package.zip (84 MB)".into(), "error: 413 Request Entity Too Large".into()];
    out.push(fx("publish-failed", v));

    let mut v = idle();
    v.station.outdated = true;
    v.station.status = Line::new(Tone::Warning, "out of date: the checkout has bench-runner 0.6.0, this station is 0.5.2");
    v.station.blockers = vec!["the site is being rebuilt or switched; wait until it is serving".into()];
    v.site.building = Some(BuildingNow { slot: "b".into(), head: Some("c3f9a21e".into()), elapsed: Duration::from_secs(20), last_line: String::new() });
    let mut f = fx("update-confirm-blocked", v);
    f.ui.update_confirm = true;
    out.push(f);

    let mut v = idle();
    v.station.outdated = true;
    v.station.status = Line::new(Tone::Busy, "updating: building the new exe (125 s)");
    v.station.updating = Some(("building the new exe".into(), Duration::from_secs(125)));
    v.updating_station = true;
    out.push(fx("update-running", v));

    let mut v = idle();
    v.station.failure = Some(Failure { message: "cargo build failed".into(), tail: vec!["error[E0308]: mismatched types".into()] });
    out.push(fx("update-failed", v));

    let mut v = idle();
    v.console.running = 1;
    v.console.jobs = vec![eval_job()];
    v.quit_busy = vec!["a running job".into()];
    let mut f = fx("quit-confirm", v);
    f.ui.quit_confirm = true;
    out.push(f);

    let mut v = idle();
    v.lan.firewall = Some(false);
    out.push(fx("lan-no-firewall-rule", v));

    let mut v = idle();
    v.lan.enabled = false;
    v.lan.url = None;
    out.push(fx("lan-off", v));

    let mut f = fx("logs-build", idle());
    f.ui.pane = Pane::Build;
    f.view.log_lines = vec!["> next build".into(), "Creating an optimized production build ...".into(), "Compiled successfully".into()];
    out.push(f);

    out
}
