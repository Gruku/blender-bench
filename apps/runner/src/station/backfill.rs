// User intent: passive splatting (a console making missing splats one by one while idle) shown in the station window as
// one honest status line per console -- this PC's with a switch, each runner's read-only -- from the console's own
// /api/splat-backfill answer.
use serde::Deserialize;

/// The run the console is making a splat for right now.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct Making {
    #[serde(default)]
    pub run_id: Option<String>,
    /// "pending" | "running".
    #[serde(default)]
    pub state: String,
}

/// `GET /api/splat-backfill`: on/off plus what it is doing. Every field is optional so a console that adds or drops
/// one never breaks the window.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct Backfill {
    #[serde(default)]
    pub enabled: bool,
    /// "off" | "making" | "waiting" | "done".
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub making: Option<Making>,
    #[serde(default)]
    pub finishing_after_off: bool,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub remaining: Option<u64>,
    #[serde(default)]
    pub done_this_session: u64,
    #[serde(default)]
    pub skipped_count: u64,
}

/// The status body as a Backfill; None when it is not one (an older console answers 404 or something else).
pub fn parse(body: &serde_json::Value) -> Option<Backfill> {
    if !body.is_object() || body.get("enabled").is_none() {
        return None;
    }
    serde_json::from_value(body.clone()).ok()
}

impl Backfill {
    /// One line: "making brig-at-sunrise (running) · 12 left", "waiting: the queue is busy · 12 left", "off"...
    pub fn line(&self) -> String {
        let run = |m: &Making| m.run_id.clone().unwrap_or_else(|| "a run".into());
        let mut parts = Vec::new();
        match (self.state.as_str(), &self.making) {
            (_, Some(m)) if self.finishing_after_off => parts.push(format!("off, finishing {} ({})", run(m), m.state)),
            ("making", Some(m)) => parts.push(format!("making {} ({})", run(m), m.state)),
            ("waiting", _) => parts.push(format!("waiting: {}", self.reason.clone().unwrap_or_else(|| "not now".into()))),
            ("done", _) => parts.push("nothing left to splat".into()),
            _ if !self.enabled => parts.push("off".into()),
            (other, _) => parts.push(other.to_owned()),
        }
        if self.enabled {
            if let Some(n) = self.remaining.filter(|n| *n > 0) {
                parts.push(format!("{n} left"));
            }
            if self.done_this_session > 0 {
                parts.push(format!("{} made this session", self.done_this_session));
            }
        }
        if self.skipped_count > 0 {
            parts.push(format!("{} skipped", self.skipped_count));
        }
        parts.join(" · ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_status_reads_into_one_line_per_state() {
        let off = parse(&json!({"enabled": false, "state": "off", "making": null, "remaining": 12, "skipped_count": 0})).unwrap();
        assert_eq!(off.line(), "off");
        let making = parse(&json!({"enabled": true, "state": "making", "making": {"job_id": "j1", "run_id": "brig", "state": "running"}, "remaining": 12, "done_this_session": 3, "skipped_count": 1})).unwrap();
        assert_eq!(making.line(), "making brig (running) · 12 left · 3 made this session · 1 skipped");
        let waiting = parse(&json!({"enabled": true, "state": "waiting", "reason": "the queue is busy", "remaining": 7})).unwrap();
        assert_eq!(waiting.line(), "waiting: the queue is busy · 7 left");
        let done = parse(&json!({"enabled": true, "state": "done", "reason": "nothing left to splat", "remaining": 0})).unwrap();
        assert_eq!(done.line(), "nothing left to splat");
        let finishing = parse(&json!({"enabled": false, "state": "making", "finishing_after_off": true, "making": {"run_id": "brig", "state": "running"}})).unwrap();
        assert_eq!(finishing.line(), "off, finishing brig (running)");
    }

    #[test]
    fn an_answer_that_is_not_a_status_is_none() {
        assert!(parse(&json!({"detail": "Not Found"})).is_none());
        assert!(parse(&json!([1, 2])).is_none());
    }
}
