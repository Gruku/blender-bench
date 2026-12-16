// User intent: the station window's "Needs you" list -- every problem that wants the operator, worst first, each with the
// one click that fixes it -- computed from the view alone so each kind is unit-tested and the header can say "All running".
use super::{
    actions::{Action, ConsoleOp},
    view::{ago_at, clock, CodeState, Line, StationView},
    Pane,
};
use crate::station::{
    status::{health_words, Health, RunnerStatus},
    web::SiteCmd,
};
use crate::ui::{Kind, Tone};

/// What a Needs-you item offers: a button label and what it does.
#[derive(Debug, Clone, PartialEq)]
pub struct Fix {
    pub label: String,
    pub kind: Kind,
    pub action: Action,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Attention {
    /// Stable name, used by tests and to place a confirm panel under its item.
    pub id: String,
    pub tone: Tone,
    pub title: String,
    pub lines: Vec<String>,
    pub fix: Option<Fix>,
}

impl Attention {
    fn new(id: impl Into<String>, tone: Tone, title: impl Into<String>, lines: Vec<String>, fix: Option<Fix>) -> Self {
        Self { id: id.into(), tone, title: title.into(), lines, fix }
    }
}

fn fix(label: &str, kind: Kind, action: Action) -> Option<Fix> {
    Some(Fix { label: label.to_owned(), kind, action })
}

/// "1.2.3" (or "v1.2.3+build") as numbers; None for anything else.
fn version_parts(v: &str) -> Option<Vec<u64>> {
    let core = v.trim().trim_start_matches('v').split(['+', '-']).next()?;
    let parts: Option<Vec<u64>> = core.split('.').map(|p| p.parse().ok()).collect();
    parts.filter(|p| !p.is_empty())
}

/// True only when both versions are numbers and "have" is older: a version this cannot read is never "behind".
pub fn version_behind(have: &str, published: &str) -> bool {
    match (version_parts(have), version_parts(published)) {
        (Some(a), Some(b)) => a < b,
        _ => false,
    }
}

/// "1 job", "3 jobs" (the console's counts cover every job class, evals and splats alike).
pub fn jobs(n: u64) -> String {
    if n == 1 {
        "1 job".into()
    } else {
        format!("{n} jobs")
    }
}

fn runner_items(v: &StationView, out: &mut Vec<Attention>) {
    let hub = v.runners.hub.as_ref();
    let hub_down = hub.is_some_and(|h| h.ok == Some(false));
    if let Some(h) = hub.filter(|h| h.ok == Some(false)) {
        let why = h.error.clone().unwrap_or_else(|| "no answer".into());
        out.push(Attention::new("hub-down", Tone::Critical, "The hub is not answering", vec![format!("{why}. Runners reached through it are unknown until it answers.")], None));
    }
    let published = hub.and_then(|h| h.published.as_ref());
    for r in &v.runners.runners {
        let who = &r.name;
        match &r.health {
            Health::Checking | Health::Online => {}
            Health::HubDown if hub_down => {}
            h => {
                let tone = if *h == Health::RelayDown { Tone::Warning } else { Tone::Critical };
                let mut lines = vec![health_words(h)];
                if let Some(off) = r.offline_for.filter(|d| d.as_secs() >= 20) {
                    lines.push(format!("Not answering for {}.", clock(off)));
                }
                let open = (*h == Health::TokenRejected).then(|| fix("Open Eval Lab", Kind::Secondary, Action::OpenUrl(v.lan.local_url.clone()))).flatten();
                out.push(Attention::new(format!("runner-{}", r.id), tone, format!("Runner {who} is not reachable"), lines, open));
            }
        }
        if let Some(code) = r.code.as_ref().filter(|c| c.state == "stale") {
            out.push(Attention::new(
                format!("runner-code-{}", r.id),
                Tone::Warning,
                format!("Runner {who}: its console runs older code"),
                vec![code.reason.clone().unwrap_or_else(|| "its checkout changed since it started".into()), "Restarting it is done on that runner.".into()],
                None,
            ));
        }
        if let (Some(have), Some(p)) = (r.agent_version.as_deref(), published) {
            if r.health == Health::Online && version_behind(have, &p.version) {
                out.push(Attention::new(
                    format!("runner-agent-{}", r.id),
                    Tone::Warning,
                    format!("Runner {who}: agent {have}, published {}", p.version),
                    vec!["It updates itself when its queue is idle.".into()],
                    None,
                ));
            }
        }
    }
}

/// Everything that needs the operator, critical before warning (and in a fixed order within a tone).
pub fn attention(v: &StationView) -> Vec<Attention> {
    let mut out = Vec::new();
    if v.setup.is_some() {
        return out;
    }
    let c = &v.console;
    if let (CodeState::Stale(why), true) = (&c.code, c.enabled && c.up) {
        let mut lines = vec![why.clone()];
        if c.running > 0 {
            lines.push(format!("Restarting ends {} running.", jobs(c.running)));
        }
        out.push(Attention::new("console-stale", Tone::Warning, "Console runs older code", lines, fix("Restart console", Kind::Primary, Action::RestartConsole)));
    }
    if c.enabled && !c.up && !c.tools_installing && v.uptime_secs > 60 {
        out.push(Attention::new(
            "console-down",
            Tone::Warning,
            format!("Console is not answering on :{}", c.port),
            vec!["It was started but does not answer. The Console log says why.".into()],
            fix("Restart console", Kind::Primary, Action::RestartConsole),
        ));
    }
    if let Some(b) = v.site.last_build.as_ref().filter(|b| !b.ok && v.site.building.is_none()) {
        out.push(Attention::new("site-build-failed", Tone::Critical, format!("The last site build failed {}", b.ago), vec![b.message.clone()], fix("Show build log", Kind::Secondary, Action::ShowLog(Pane::Build))));
    }
    if let (Some((built, head)), true) = (&v.site.rebuild_suggested, v.site.building.is_none()) {
        let branch = v.site.branch.as_deref().unwrap_or("HEAD");
        out.push(Attention::new(
            "site-behind",
            Tone::Warning,
            "The site is behind the checkout",
            vec![format!("{branch} moved to {head}; the site serves {built}.")],
            fix("Rebuild site", Kind::Primary, Action::Site(SiteCmd::Rebuild)),
        ));
    }
    let st = &v.station;
    if let Some(f) = st.failure.as_ref().filter(|_| st.updating.is_none()) {
        out.push(Attention::new("station-update-failed", Tone::Critical, format!("The last station update failed: {}", f.message), vec!["The running station is unchanged.".into()], fix("Show station log", Kind::Secondary, Action::ShowLog(Pane::Station))));
    }
    if st.outdated && st.updating.is_none() && st.failure.is_none() {
        out.push(Attention::new("station-outdated", Tone::Warning, "This station is out of date", vec![st.status.text.clone()], fix("Update station...", Kind::Primary, Action::OpenUpdateConfirm)));
    }
    if v.tools.tone == Tone::Critical {
        out.push(Attention::new("tools-failed", Tone::Critical, "The runner tools install failed", vec![v.tools.text.clone()], None));
    }
    if let Some(e) = &v.runners.registry_error {
        out.push(Attention::new("registry", Tone::Critical, "The runner registry cannot be read", vec![e.clone()], None));
    }
    runner_items(v, &mut out);
    if v.publish.status.tone == Tone::Critical && v.publish.running.is_none() {
        out.push(Attention::new("publish-failed", Tone::Critical, "The last publish to the runners failed", vec![v.publish.status.text.clone()], fix("Show station log", Kind::Secondary, Action::ShowLog(Pane::Station))));
    }
    let l = &v.lan;
    if l.enabled && l.url.is_none() {
        out.push(Attention::new("lan-no-address", Tone::Warning, "Open to the LAN, but no network address was found", vec!["Is Wi-Fi off? Phones cannot open the site until this PC has an address.".into()], None));
    }
    if l.enabled && l.url.is_some() && l.firewall == Some(false) {
        out.push(Attention::new(
            "lan-firewall",
            Tone::Warning,
            format!("No inbound firewall rule for port {}", l.port),
            vec!["Other devices cannot connect yet. Windows asks for administrator approval.".into()],
            fix("Add firewall rule", Kind::Primary, Action::AddFirewallRule),
        ));
    }
    if let Some(p) = &l.listen_problem {
        out.push(Attention::new("lan-listen", Tone::Warning, "The site proxy is not listening", vec![p.clone()], None));
    }
    // Critical first; the sort is stable, so the order above holds inside a tone.
    out.sort_by_key(|a| u8::from(a.tone != Tone::Critical));
    out
}

/// The header's one-line state.
pub fn overall(v: &StationView, items: &[Attention]) -> Line {
    if v.setup.is_some() {
        return Line::new(Tone::Idle, "Choose a checkout to start");
    }
    if !items.is_empty() {
        let worst = if items.iter().any(|a| a.tone == Tone::Critical) { Tone::Critical } else { Tone::Warning };
        let n = items.len();
        return Line::new(worst, if n == 1 { "1 needs you".to_owned() } else { format!("{n} need you") });
    }
    let starting = (v.site.enabled && v.site.live.is_none()) || (v.console.enabled && !v.console.up);
    if starting {
        Line::new(Tone::Busy, "Starting")
    } else {
        Line::new(Tone::Ok, "All running")
    }
}

/// How long ago a runner's last finished job ended.
pub fn finished_ago(v: &StationView, r: &RunnerStatus) -> Option<String> {
    r.last_done.as_ref().and_then(|d| d.finished_unix).map(|t| ago_at(v.now_unix, t))
}

/// Restart and Stop ask first while anything runs or waits in the console's queue.
pub fn console_busy(v: &StationView) -> bool {
    v.console.running > 0 || v.console.pending > 0
}

/// Sends a console action through the confirm step when it would interrupt work.
pub fn route(v: &StationView, a: Action) -> Action {
    match a {
        Action::RestartConsole if console_busy(v) => Action::OpenConsoleConfirm(ConsoleOp::Restart),
        Action::StopConsole if console_busy(v) => Action::OpenConsoleConfirm(ConsoleOp::Stop),
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::station_gui::{fixtures, view::LastBuild};
    use std::time::Duration;

    fn ids(v: &StationView) -> Vec<String> {
        attention(v).into_iter().map(|a| a.id).collect()
    }

    fn find(name: &str) -> StationView {
        fixtures::all().into_iter().find(|f| f.name == name).unwrap_or_else(|| panic!("no fixture {name}")).view
    }

    #[test]
    fn an_idle_station_needs_nobody() {
        let v = fixtures::idle();
        assert!(attention(&v).is_empty());
        assert_eq!(overall(&v, &[]), Line::new(Tone::Ok, "All running"));
    }

    #[test]
    fn a_stale_console_asks_for_a_restart_and_says_what_it_ends() {
        let v = find("console-stale-one-eval");
        let a = attention(&v);
        assert_eq!(a[0].id, "console-stale");
        assert_eq!(a[0].fix.as_ref().map(|f| f.label.as_str()), Some("Restart console"));
        assert!(a[0].lines.iter().any(|l| l == "Restarting ends 1 job running."));
        assert_eq!(route(&v, Action::RestartConsole), Action::OpenConsoleConfirm(ConsoleOp::Restart), "a busy console asks first");
        assert_eq!(route(&fixtures::idle(), Action::RestartConsole), Action::RestartConsole);
    }

    #[test]
    fn a_console_that_is_down_after_the_grace_period_is_flagged() {
        let mut v = fixtures::idle();
        v.console.up = false;
        v.uptime_secs = 20;
        assert!(ids(&v).is_empty(), "still starting");
        v.uptime_secs = 120;
        assert_eq!(ids(&v), ["console-down"]);
        v.console.tools_installing = true;
        assert!(ids(&v).is_empty(), "waiting for the tools install is not a fault");
    }

    #[test]
    fn site_items_are_a_failed_build_and_a_site_behind_its_branch() {
        let mut v = fixtures::idle();
        v.site.last_build = Some(LastBuild { ok: false, ago: "3 min ago".into(), took: Duration::from_secs(4), message: "boom".into() });
        v.site.rebuild_suggested = Some(("aaa".into(), "bbb".into()));
        assert_eq!(ids(&v), ["site-build-failed", "site-behind"]);
        let a = attention(&v);
        assert_eq!(a[1].fix.as_ref().map(|f| f.action.clone()), Some(Action::Site(SiteCmd::Rebuild)));
        v.site.building = Some(crate::station_gui::view::BuildingNow { slot: "b".into(), head: None, elapsed: Duration::ZERO, last_line: String::new() });
        assert!(ids(&v).is_empty(), "a build in progress answers both");
    }

    #[test]
    fn station_items_are_out_of_date_and_a_failed_update() {
        assert_eq!(ids(&find("update-confirm-blocked")), ["station-outdated"]);
        assert_eq!(ids(&find("update-failed")), ["station-update-failed"]);
        assert!(ids(&find("update-running")).is_empty(), "an update in progress needs nobody");
    }

    #[test]
    fn runner_problems_are_named_per_state() {
        let a = attention(&find("runner-offline"));
        assert_eq!(a.len(), 1);
        assert_eq!((a[0].tone, a[0].id.as_str()), (Tone::Critical, "runner-renderbox-hub"));
        let a = attention(&find("runner-token-rejected"));
        assert_eq!(a[0].fix.as_ref().map(|f| f.label.as_str()), Some("Open Eval Lab"));
        let a = attention(&find("runner-relay-down"));
        assert_eq!(a[0].tone, Tone::Warning);
    }

    #[test]
    fn a_dead_hub_is_one_item_not_one_per_runner() {
        assert_eq!(ids(&find("hub-down")), ["hub-down"]);
    }

    #[test]
    fn runner_code_and_agent_versions_are_text_only_warnings() {
        let a = attention(&find("runner-behind-published"));
        let ids: Vec<&str> = a.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, ["runner-code-renderbox-hub", "runner-agent-renderbox-hub"]);
        assert!(a.iter().all(|a| a.fix.is_none() && a.tone == Tone::Warning));
        assert!(version_behind("0.5.2", "0.5.10") && !version_behind("0.6.0", "0.5.9") && !version_behind("0.5.3", "0.5.3"));
        assert!(!version_behind("dev", "0.5.3") && !version_behind("0.5", "x") && version_behind("v0.5.2+abc", "0.5.3"), "unreadable versions are never behind");
    }

    #[test]
    fn publish_lan_registry_and_tools_items() {
        assert_eq!(ids(&find("publish-failed")), ["publish-failed"]);
        assert_eq!(ids(&find("lan-no-firewall-rule")), ["lan-firewall"]);
        let mut v = fixtures::idle();
        v.lan.url = None;
        v.runners.registry_error = Some("cannot read x".into());
        v.tools = Line::new(Tone::Critical, "the installer failed");
        v.lan.listen_problem = Some("port 3001 in use".into());
        assert_eq!(ids(&v), ["tools-failed", "registry", "lan-no-address", "lan-listen"]);
    }

    #[test]
    fn critical_comes_before_warning() {
        let mut v = find("console-stale-one-eval");
        v.site.last_build = Some(LastBuild { ok: false, ago: "1 min ago".into(), took: Duration::ZERO, message: "x".into() });
        let a = attention(&v);
        assert_eq!(a[0].id, "site-build-failed");
        assert_eq!(a[1].id, "console-stale");
        assert_eq!(overall(&v, &a), Line::new(Tone::Critical, "2 need you"));
    }

    #[test]
    fn a_station_still_starting_says_so() {
        let mut v = fixtures::idle();
        v.site.live = None;
        assert_eq!(overall(&v, &[]), Line::new(Tone::Busy, "Starting"));
    }
}
