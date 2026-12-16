// User intent: the station window says "console runs older code" when the checkout's console or harness moved on
// after the console started, and what a restart would interrupt, instead of leaving the operator with a 500 on
// /api/runs and a splat job refused for a config key the old code does not know (2026-11-30). The console decides
// (its own /api/health "code" field, so a console that outlived a station update is judged by what it loaded); this
// maps its verdict onto the same Staleness the station's own self-update uses.
use super::self_update::Staleness;
use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct CodeRev {
    pub rev: Option<String>,
    #[serde(default)]
    pub dirty: bool,
}

/// `code` in the console's /api/health: what it loaded, what the checkout has now, and its verdict.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct ConsoleCode {
    /// "fresh" | "stale" | "unknown".
    #[serde(default)]
    pub state: String,
    /// "started on abc, checkout has def: 3 commits touch the console or harness".
    pub reason: Option<String>,
    pub commits_behind: Option<u64>,
    pub started: Option<CodeRev>,
    pub checkout: Option<CodeRev>,
    #[serde(default)]
    pub files: Vec<String>,
}

/// The `code` object of a health body; None for a console that predates the field.
pub fn parse_health(health: &Value) -> Option<ConsoleCode> {
    serde_json::from_value(health.get("code")?.clone()).ok()
}

/// The console's verdict in the station's own vocabulary. A console with no `code` field is older than this check.
pub fn console_staleness(code: Option<&ConsoleCode>) -> Staleness {
    let Some(code) = code else {
        return Staleness::Unknown("this console predates the code check; restart it once to get it".into());
    };
    match code.state.as_str() {
        "fresh" => Staleness::UpToDate,
        "stale" => Staleness::Outdated(code.reason.clone().unwrap_or_else(|| "the checkout changed since it started".into())),
        _ => Staleness::Unknown(code.reason.clone().unwrap_or_else(|| "the code check has no answer".into())),
    }
}

/// What the Console card shows under its status row when the code is not up to date: the sentence, then what a
/// restart interrupts. Empty when there is nothing to say.
pub fn card_lines(code: Option<&ConsoleCode>, running: u64, pending: u64) -> Vec<(bool, String)> {
    match console_staleness(code) {
        Staleness::Outdated(why) => {
            let mut lines = vec![(true, format!("Console runs older code ({why}). Restart it to load the checkout."))];
            lines.extend(interrupt_line(running, pending).map(|l| (true, l)));
            lines
        }
        Staleness::Unknown(why) => vec![(false, format!("Code check: {why}"))],
        Staleness::UpToDate => Vec::new(),
    }
}

fn interrupt_line(running: u64, pending: u64) -> Option<String> {
    match (running, pending) {
        (0, 0) => None,
        (r, 0) => Some(format!("{r} eval running: restarting interrupts it.")),
        (0, p) => Some(format!("{p} eval queued: restarting drops the queue and interrupts what starts next.")),
        (r, p) => Some(format!("{r} running and {p} queued: restarting interrupts the running eval and drops the queue.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn stale() -> Value {
        json!({"code": {"state": "stale", "reason": "started on aaa, checkout has bbb: 3 commits touch the console or harness",
            "commits_behind": 3, "started": {"rev": "aaa", "dirty": false}, "checkout": {"rev": "bbb", "dirty": true}, "files": ["harness/config.toml"]}})
    }

    #[test]
    fn maps_the_consoles_verdict_onto_staleness() {
        let code = parse_health(&stale()).unwrap();
        assert_eq!(code.commits_behind, Some(3));
        assert_eq!(code.files, vec!["harness/config.toml"]);
        assert!(matches!(console_staleness(Some(&code)), Staleness::Outdated(w) if w.contains("3 commits")));
        let fresh = parse_health(&json!({"code": {"state": "fresh"}})).unwrap();
        assert_eq!(console_staleness(Some(&fresh)), Staleness::UpToDate);
        let unknown = parse_health(&json!({"code": {"state": "unknown", "reason": "no git"}})).unwrap();
        assert_eq!(console_staleness(Some(&unknown)), Staleness::Unknown("no git".into()));
    }

    #[test]
    fn a_console_without_the_field_is_unknown_not_an_error() {
        assert!(parse_health(&json!({"service": "blender-bench-runner"})).is_none());
        assert!(matches!(console_staleness(None), Staleness::Unknown(_)));
        // A shape we don't understand is treated as no field.
        assert!(parse_health(&json!({"code": "x"})).is_none());
    }

    #[test]
    fn the_card_names_the_restart_cost_only_when_a_job_would_be_hit() {
        let code = parse_health(&stale()).unwrap();
        let idle = card_lines(Some(&code), 0, 0);
        assert_eq!(idle.len(), 1);
        assert!(idle[0].1.starts_with("Console runs older code (started on aaa, checkout has bbb: 3 commits touch the console or harness)"));
        let busy = card_lines(Some(&code), 1, 2);
        assert_eq!(busy.len(), 2);
        assert!(busy[1].1.contains("interrupts the running eval"));
        assert!(card_lines(Some(&code), 0, 4)[1].1.contains("4 eval queued"));
        assert!(card_lines(Some(&parse_health(&json!({"code": {"state": "fresh"}})).unwrap()), 1, 1).is_empty());
    }
}
