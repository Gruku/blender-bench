// User intent: everything the station window shows, captured once per frame as plain data, so the window can be
// drawn (and photographed offscreen) without a running station and without the clock leaking into the picture.
use super::{FileTail, Pane};
use crate::progress::{self, JobRow};
use crate::station::{
    self,
    publish::PublishPlan,
    self_update::{Failure, Staleness, UpdatePlan},
    backfill::Backfill,
    status::{HubStatus, RunnerStatus},
    web::{self, SiteView},
    Station,
};
use crate::ui::Tone;
use std::{
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// A status line: tone and words.
#[derive(Debug, Clone, PartialEq)]
pub struct Line {
    pub tone: Tone,
    pub text: String,
}

impl Line {
    pub fn new(tone: Tone, text: impl Into<String>) -> Self {
        Self { tone, text: text.into() }
    }
}

#[derive(Debug, Clone)]
pub struct LiveBuild {
    pub head: Option<String>,
    pub slot: String,
    pub port: u16,
    pub built_ago: String,
}

#[derive(Debug, Clone)]
pub struct BuildingNow {
    pub slot: String,
    pub head: Option<String>,
    pub elapsed: Duration,
    /// The last non-empty line of the build log.
    pub last_line: String,
}

#[derive(Debug, Clone)]
pub struct LastBuild {
    pub ok: bool,
    pub ago: String,
    pub took: Duration,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct SiteBlock {
    pub enabled: bool,
    pub live: Option<LiveBuild>,
    pub phase: String,
    pub building: Option<BuildingNow>,
    pub last_build: Option<LastBuild>,
    /// (live build's commit, checkout's commit) when the checkout moved on.
    pub rebuild_suggested: Option<(String, String)>,
    pub branch: Option<String>,
    pub web_port: u16,
}

/// What the console's own code check says (from /api/health, console-stale branch).
#[derive(Debug, Clone, PartialEq)]
pub enum CodeState {
    Unknown(String),
    Fresh,
    Stale(String),
}

#[derive(Debug, Clone)]
pub struct ConsoleBlock {
    pub enabled: bool,
    pub up: bool,
    pub running: u64,
    pub pending: u64,
    pub port: u16,
    pub tools_installing: bool,
    pub jobs: Vec<JobRow>,
    pub code: CodeState,
    /// What the Console row says about its code (warn?, sentence), from console_code::card_lines.
    pub code_lines: Vec<(bool, String)>,
    /// Passive splatting on this PC's console (None while unread or on a console without it).
    pub backfill: Option<Backfill>,
    /// Why the last switch failed.
    pub backfill_error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct LanBlock {
    pub enabled: bool,
    pub url: Option<String>,
    /// None while the rule is being checked.
    pub firewall: Option<bool>,
    pub port: u16,
    pub local_url: String,
    /// Why the proxy is not listening, when it is not.
    pub listen_problem: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StationBlock {
    pub running_line: String,
    pub status: Line,
    pub outdated: bool,
    /// The phase text and elapsed time of a running update.
    pub updating: Option<(String, Duration)>,
    pub failure: Option<Failure>,
    pub note: Option<String>,
    /// What stops an update now (plan problems come separately).
    pub blockers: Vec<String>,
    pub problem: Option<String>,
    pub confirm_lines: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct PublishRunning {
    pub dry_run: bool,
    pub branch: String,
    pub rev: String,
    pub elapsed: Duration,
}

#[derive(Debug, Clone)]
pub struct PublishBlock {
    pub status: Line,
    pub running: Option<PublishRunning>,
    /// The output tail of a failed publish.
    pub failed_tail: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct RunnersBlock {
    pub registry_error: Option<String>,
    pub checked_secs_ago: Option<u64>,
    pub runners: Vec<RunnerStatus>,
    pub hub: Option<HubStatus>,
}

#[derive(Debug, Clone)]
pub struct StationView {
    pub version: String,
    /// Some while no checkout is configured: the first-run form. The text is the error to show, if any.
    pub setup: Option<Option<String>>,
    pub site: SiteBlock,
    pub console: ConsoleBlock,
    pub tools: Line,
    pub lan: LanBlock,
    pub station: StationBlock,
    pub publish: PublishBlock,
    pub runners: RunnersBlock,
    /// The station is updating itself: site, publish and update buttons lock.
    pub updating_station: bool,
    /// What is running or waiting that Quit would stop ("a running job", "2 queued jobs", "a site build"...).
    pub quit_busy: Vec<String>,
    pub config_path: String,
    pub state_dir: String,
    /// The lines of the log pane the window shows.
    pub log_lines: Vec<String>,
    /// The window's zoom factor (the caller sets it from egui).
    pub zoom: f32,
    /// Seconds since this station started (a console that is not answering is only a problem after a grace period).
    pub uptime_secs: u64,
    /// "Now" in Unix seconds, so every "ago" in one picture is measured from the same moment.
    pub now_unix: u64,
}

impl StationView {
    pub fn setup(version: &str, error: Option<String>) -> Self {
        let _ = started();
        let mut v = super::fixtures::idle();
        v.version = version.to_owned();
        v.setup = Some(error);
        v
    }
}

/// What capture keeps between frames: the file tails and the plan that runs git.
pub struct ViewCache {
    pub update_plan: Option<(Instant, UpdatePlan)>,
    pub build_tail: FileTail,
    pub site_tail: FileTail,
}

impl ViewCache {
    pub fn new() -> Self {
        let empty = || FileTail { path: std::path::PathBuf::new(), read_at: None, lines: Vec::new() };
        Self { update_plan: None, build_tail: empty(), site_tail: empty() }
    }
}

impl Default for ViewCache {
    fn default() -> Self {
        Self::new()
    }
}

pub fn clock(d: Duration) -> String {
    let s = d.as_secs();
    format!("{}:{:02}", s / 60, s % 60)
}

pub fn ago(unix: u64) -> String {
    if unix == 0 {
        return "an earlier station".into();
    }
    ago_at(now_unix(), unix)
}

pub fn now_unix() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// "12 min ago" for a Unix time, measured from "now".
pub fn ago_at(now: u64, unix: u64) -> String {
    let s = now.saturating_sub(unix);
    match s {
        0..=59 => "just now".into(),
        60..=3599 => format!("{} min ago", s / 60),
        3600..=86_399 => format!("{} h ago", s / 3600),
        _ => format!("{} days ago", s / 86_400),
    }
}

fn tools_line(t: &station::tools::ToolsView) -> Line {
    let text = progress::shorten(&t.summary(), 110);
    match (&t.running, &t.last) {
        _ if !t.enabled => Line::new(Tone::Idle, text),
        (Some(_), _) => Line::new(Tone::Busy, text),
        (None, Some(o)) if !o.ok => Line::new(Tone::Critical, progress::shorten(&o.message, 110)),
        (None, Some(o)) if !o.warnings.is_empty() => Line::new(Tone::Warning, progress::shorten(&o.message, 110)),
        (None, Some(_)) => Line::new(Tone::Ok, "installed"),
        (None, None) => Line::new(Tone::Warning, text),
    }
}

fn site_block(view: &SiteView, web_port: u16, build_last: String) -> SiteBlock {
    SiteBlock {
        enabled: view.enabled,
        live: view.live.as_ref().map(|l| LiveBuild { head: l.head.clone(), slot: l.slot.name().to_owned(), port: l.port, built_ago: ago(l.built_at) }),
        phase: view.phase.clone(),
        building: view.building.as_ref().map(|(slot, head, since)| BuildingNow { slot: slot.name().to_owned(), head: head.clone(), elapsed: since.elapsed(), last_line: build_last }),
        last_build: view.last_build.as_ref().map(|b| LastBuild { ok: b.ok, ago: ago(b.finished), took: b.took, message: b.message.clone() }),
        rebuild_suggested: view.rebuild_suggested().filter(|_| view.enabled),
        branch: view.branch.clone(),
        web_port,
    }
}

/// When this process first asked (close enough to when the station started).
fn started() -> Instant {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    *START.get_or_init(Instant::now)
}

/// Reads everything the window shows from the running station. Cheap except the update plan, which runs git and is
/// kept for 20 s.
pub fn capture(st: &Arc<Station>, cache: &mut ViewCache, pane: Pane, config_path: &std::path::Path) -> StationView {
    let cfg = st.config();
    super::refresh_tail(&mut cache.build_tail, st.site.spec().state_dir.join(web::BUILD_LOG));
    let site_view = st.site.view();
    let build_last = cache.build_tail.lines.iter().rev().find(|l| !l.trim().is_empty()).cloned().unwrap_or_default();
    let site = site_block(&site_view, cfg.web_port, progress::shorten(build_last.trim(), 90));

    let console = &st.console;
    let eval_running = console.evals_running.load(Ordering::Relaxed);
    let console_up = console.console_up.load(Ordering::Relaxed);
    let code = console.console_code();
    let (code_staleness, code_lines) = if console_up {
        (station::console_code::console_staleness(code.as_ref()), station::console_code::card_lines(code.as_ref(), eval_running, console.evals_pending.load(Ordering::Relaxed)))
    } else {
        (Staleness::Unknown("the console is not running".into()), Vec::new())
    };
    let console_block = ConsoleBlock {
        enabled: console.is_enabled(),
        up: console.console_up.load(Ordering::Relaxed),
        running: eval_running,
        pending: console.evals_pending.load(Ordering::Relaxed),
        port: cfg.console_port,
        tools_installing: st.tools.running(),
        jobs: console.jobs(),
        code: match code_staleness {
            Staleness::UpToDate => CodeState::Fresh,
            Staleness::Outdated(why) => CodeState::Stale(why),
            Staleness::Unknown(why) => CodeState::Unknown(why),
        },
        code_lines,
        backfill: console.backfill(),
        backfill_error: console.backfill_error(),
    };

    if cache.update_plan.as_ref().is_none_or(|(at, _)| at.elapsed() > Duration::from_secs(20)) {
        cache.update_plan = Some((Instant::now(), st.update_plan()));
    }
    let plan = cache.update_plan.as_ref().map(|(_, p)| p.clone()).unwrap();
    let uview = st.update.view();
    let status = match (&uview.running, &plan.staleness) {
        (Some(_), _) => Line::new(Tone::Busy, progress::shorten(&uview.summary(), 110)),
        (None, Staleness::Outdated(why)) => Line::new(Tone::Warning, format!("out of date: {why}")),
        (None, Staleness::UpToDate) => Line::new(Tone::Ok, "up to date with the checkout"),
        (None, Staleness::Unknown(why)) => Line::new(Tone::Idle, why.clone()),
    };
    let station_block = StationBlock {
        running_line: progress::shorten(&plan.running_line(), 110),
        status,
        outdated: matches!(plan.staleness, Staleness::Outdated(_)),
        updating: uview.running.as_ref().map(|(phase, since)| (phase.text().to_owned(), since.elapsed())),
        failure: uview.failure.clone(),
        note: uview.note.clone(),
        blockers: st.update_blockers(),
        problem: plan.problem.clone(),
        confirm_lines: plan.confirm_lines(eval_running > 0),
    };

    let pview = st.publish.view();
    let publish_status = match (&pview.running, &pview.last) {
        (Some(_), _) => Line::new(Tone::Busy, progress::shorten(&pview.summary(), 110)),
        (None, Some(o)) if o.ok => Line::new(Tone::Ok, progress::shorten(&pview.summary(), 110)),
        (None, Some(_)) => Line::new(Tone::Critical, progress::shorten(&pview.summary(), 110)),
        (None, None) => Line::new(Tone::Idle, pview.summary()),
    };
    let publish = PublishBlock {
        status: publish_status,
        running: pview.running.as_ref().map(|r| PublishRunning { dry_run: r.dry_run, branch: r.branch.clone(), rev: r.rev.clone(), elapsed: r.since.elapsed() }),
        failed_tail: if pview.running.is_none() { pview.last.as_ref().filter(|o| !o.ok).map(|o| o.tail.clone()).unwrap_or_default() } else { Vec::new() },
    };

    let runners = RunnersBlock {
        registry_error: st.board.registry_error(),
        checked_secs_ago: st.board.checked().map(|t| t.elapsed().as_secs()),
        runners: st.board.runners(),
        hub: st.board.hub(),
    };

    let listen = st.listen_status();
    let lan = LanBlock {
        enabled: cfg.lan,
        url: st.lan_url(),
        firewall: st.firewall_ok(),
        port: cfg.web_port,
        local_url: st.local_url(),
        listen_problem: (!listen.starts_with("listening")).then_some(listen),
    };

    let mut quit_busy = Vec::new();
    if eval_running > 0 {
        quit_busy.push(if eval_running == 1 { "a running job".to_owned() } else { format!("{eval_running} running jobs") });
    }
    let waiting = console.evals_pending.load(Ordering::Relaxed);
    if waiting > 0 {
        quit_busy.push(if waiting == 1 { "a queued job".to_owned() } else { format!("{waiting} queued jobs") });
    }
    if st.tools.running() {
        quit_busy.push("the runner tools install".to_owned());
    }
    if st.site.building() {
        quit_busy.push("a site build".to_owned());
    }
    if st.publish.running() {
        quit_busy.push("a publish to the runners".to_owned());
    }
    if st.update.running() {
        quit_busy.push("a station update".to_owned());
    }

    let log_lines = match pane {
        Pane::Station => st.log.log_lines(),
        Pane::Console => st.console.log_lines(),
        Pane::Site => {
            let slot = site_view.live.as_ref().map_or(web::Slot::A, |l| l.slot);
            super::refresh_tail(&mut cache.site_tail, st.site.server_log(slot));
            cache.site_tail.lines.clone()
        }
        Pane::Build => cache.build_tail.lines.clone(),
    };

    StationView {
        version: crate::update::VERSION.to_owned(),
        setup: None,
        site,
        console: console_block,
        tools: tools_line(&st.tools.view()),
        lan,
        station: station_block,
        publish,
        runners,
        updating_station: st.update.running(),
        quit_busy,
        config_path: config_path.display().to_string(),
        state_dir: cfg.state_dir().display().to_string(),
        log_lines,
        zoom: crate::station::DEFAULT_ZOOM,
        uptime_secs: started().elapsed().as_secs(),
        now_unix: now_unix(),
    }
}

/// The plan git would be asked for (kept for the publish confirm step).
pub type Plan = PublishPlan;
