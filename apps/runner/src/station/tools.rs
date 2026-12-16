// User intent: the dev PC's station installs the runner tools (portable Node, GLB optimizer, Brush, splat-transform)
// itself, through the same scripts/install-runner-tools.ps1 the runner setup uses, so evals run here get their splat
// child jobs like on a remote runner (2026-11-30). Advisory: a failed or slow install never stops the console.
use super::job::{self, JobEnd, JobSpec};
use crate::agent::Shared;
use std::{
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// A first install downloads Node and Brush and runs npm ci twice; nothing legitimate takes longer than this.
pub const INSTALL_TIMEOUT: Duration = Duration::from_secs(30 * 60);
#[derive(Debug, Clone, PartialEq)]
pub struct ToolsOutcome {
    pub ok: bool,
    /// Unix seconds.
    pub finished: u64,
    pub took: Duration,
    /// One line for the window: "ok", "ok, 2 warnings: ...", or why it failed.
    pub message: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ToolsView {
    pub enabled: bool,
    pub running: Option<Instant>,
    pub last: Option<ToolsOutcome>,
}

impl ToolsView {
    /// The window's one-line status.
    pub fn summary(&self) -> String {
        if !self.enabled {
            return "off (tools = false in station.toml)".into();
        }
        if let Some(since) = self.running {
            return format!("installing runner tools ({} s)", since.elapsed().as_secs());
        }
        match &self.last {
            None => "waiting to install".into(),
            Some(o) => o.message.clone(),
        }
    }
}

pub struct Tools {
    spec: Option<JobSpec>,
    view: Mutex<ToolsView>,
    pid: Mutex<Option<u32>>,
}

impl Tools {
    pub fn new(spec: Option<JobSpec>) -> Self {
        let view = ToolsView { enabled: spec.is_some(), ..Default::default() };
        Self { spec, view: Mutex::new(view), pid: Mutex::new(None) }
    }

    pub fn view(&self) -> ToolsView {
        self.view.lock().unwrap().clone()
    }

    pub fn running(&self) -> bool {
        self.view.lock().unwrap().running.is_some()
    }

    /// Kills the installer if it is running (the station is quitting).
    pub fn kill(&self) {
        job::kill(&self.pid);
    }

    /// Runs the installer once, forwarding its output to the station log. None when tools are off or an install is
    /// already running. Never fails the caller: the outcome carries the failure.
    pub async fn run(&self, log: &Shared) -> Option<ToolsOutcome> {
        let spec = self.spec.as_ref()?;
        {
            let mut v = self.view.lock().unwrap();
            if v.running.is_some() {
                return None;
            }
            v.running = Some(Instant::now());
        }
        log.log(format!("installing the runner tools: {} {}", spec.program.display(), spec.args.join(" ")));
        let started = Instant::now();
        let (ok, message, warnings) = self.execute(spec, log).await;
        let outcome = ToolsOutcome { ok, finished: unix_now(), took: started.elapsed(), message, warnings };
        log.log(format!("runner tools: {} ({} s)", outcome.message, outcome.took.as_secs()));
        let mut v = self.view.lock().unwrap();
        v.running = None;
        v.last = Some(outcome.clone());
        Some(outcome)
    }

    async fn execute(&self, spec: &JobSpec, log: &Shared) -> (bool, String, Vec<String>) {
        let mut warnings = Vec::new();
        let end = job::run_streaming(spec, log, "tools", INSTALL_TIMEOUT, &self.pid, |line| {
            if is_warning(line) {
                warnings.push(line.trim().trim_start_matches("WARNING:").trim().to_owned());
            }
        })
        .await;
        match end {
            JobEnd::Exited(s) if s.success() => (true, ok_message(&warnings), warnings),
            JobEnd::Exited(s) => (false, format!("the installer failed ({s})"), warnings),
            JobEnd::TimedOut(_) => (false, format!("the installer ran longer than {} minutes and was stopped", INSTALL_TIMEOUT.as_secs() / 60), warnings),
            JobEnd::SpawnFailed(e) => (false, format!("could not start the installer ({e})"), warnings),
            JobEnd::WaitFailed(e) => (false, format!("the installer could not be waited for: {e}"), warnings),
        }
    }
}

fn is_warning(line: &str) -> bool {
    line.trim_start().starts_with("WARNING:")
}

fn ok_message(warnings: &[String]) -> String {
    match warnings {
        [] => "ok".into(),
        [one] => format!("ok, 1 warning: {one}"),
        many => format!("ok, {} warnings; first: {}", many.len(), many[0]),
    }
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warnings_are_summarised_for_the_window() {
        assert_eq!(ok_message(&[]), "ok");
        assert_eq!(ok_message(&["Brush setup failed".into()]), "ok, 1 warning: Brush setup failed");
        assert_eq!(ok_message(&["a".into(), "b".into()]), "ok, 2 warnings; first: a");
        assert!(is_warning("WARNING: Brush setup failed: x") && !is_warning("tool brush: pinned 0.3"));
        assert!(ToolsView::default().summary().starts_with("off"));
    }

    #[cfg(windows)]
    fn cmd_spec(script: &str) -> JobSpec {
        JobSpec { program: "cmd".into(), args: vec!["/C".into(), script.into()], cwd: std::env::temp_dir(), env_remove: vec![], low_priority: false }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_run_forwards_output_and_reports_warnings_and_failures() {
        let log = Shared::new();
        let ok = Tools::new(Some(cmd_spec("echo tool brush ok&& echo WARNING: splat-transform setup failed: boom 1>&2")));
        assert!(ok.view().enabled && ok.view().last.is_none());
        let out = ok.run(&log).await.unwrap();
        assert!(out.ok, "{out:?}");
        assert_eq!(out.warnings.len(), 1);
        assert!(out.message.contains("splat-transform setup failed"), "{}", out.message);
        assert!(log.log_lines().iter().any(|l| l.contains("tool brush ok")));
        assert!(!ok.running() && ok.view().last == Some(out));

        let bad = Tools::new(Some(cmd_spec("exit 3")));
        let out = bad.run(&log).await.unwrap();
        assert!(!out.ok && out.message.contains("failed"), "{out:?}");

        let missing = Tools::new(Some(JobSpec { program: "definitely-not-a-program-7731".into(), args: vec![], cwd: std::env::temp_dir(), env_remove: vec![], low_priority: false }));
        assert!(!missing.run(&log).await.unwrap().ok);
    }

    #[tokio::test]
    async fn a_disabled_installer_never_runs() {
        let t = Tools::new(None);
        assert!(t.run(&Shared::new()).await.is_none());
        assert!(!t.view().enabled);
    }
}
