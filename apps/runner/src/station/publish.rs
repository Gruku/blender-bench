// User intent: ship the checkout to the remote runners from the station window instead of a hand-typed
// scripts/publish-runner.ps1. Publishing leaves the machine, so the window first shows exactly what will ship (branch,
// revision, version) and refuses what the script itself refuses (uncommitted runner code); it runs the script itself,
// never a reimplementation, through the station's shared job runner (2026-11-30).
use super::job::{self, JobEnd, JobSpec};
use super::web::{git_output, short_rev};
use crate::agent::Shared;
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const SCRIPT: &str = "publish-runner.ps1";
/// The branch runners are normally published from.
pub const MAIN_BRANCH: &str = "master";
/// A first publish builds the exe in release mode; nothing legitimate takes longer.
pub const PUBLISH_TIMEOUT: Duration = Duration::from_secs(60 * 60);
/// Output lines kept for the failure summary.
const TAIL_LINES: usize = 10;

/// What a publish would ship, read from the checkout right before the confirm step and again when it starts.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct PublishPlan {
    /// None: detached HEAD (or git could not say).
    pub branch: Option<String>,
    /// Short HEAD revision.
    pub rev: Option<String>,
    /// apps/runner/Cargo.toml's version; a newer one than the hub's makes a full exe release.
    pub version: Option<String>,
    /// `git status --porcelain` lines for the runner-shipped paths (the script refuses these).
    pub dirty: Vec<String>,
    /// Why the checkout could not be read, or the script is missing.
    pub problem: Option<String>,
}

impl PublishPlan {
    pub fn off_main(&self) -> bool {
        self.branch.as_deref() != Some(MAIN_BRANCH)
    }

    /// What stops a publish (or a dry run) outright. The script itself throws on uncommitted runner code.
    pub fn blocking_reason(&self) -> Option<String> {
        if let Some(p) = &self.problem {
            return Some(p.clone());
        }
        if !self.dirty.is_empty() {
            return Some(format!(
                "{} runner file{} {} uncommitted; commit first (the script refuses to publish them).",
                self.dirty.len(),
                if self.dirty.len() == 1 { "" } else { "s" },
                if self.dirty.len() == 1 { "is" } else { "are" }
            ));
        }
        None
    }

    /// A real publish from anything but master needs an explicit tick; a dry run uploads nothing.
    pub fn needs_ack(&self, dry_run: bool) -> bool {
        !dry_run && self.off_main()
    }

    /// The lines the confirm step shows: what ships, then what to be careful about.
    pub fn confirm_lines(&self, dry_run: bool) -> Vec<String> {
        let branch = self.branch.clone().unwrap_or_else(|| "(detached HEAD)".into());
        let rev = self.rev.clone().unwrap_or_else(|| "unknown revision".into());
        let mut lines = Vec::new();
        if dry_run {
            lines.push(format!("Dry run: builds and stages {branch} at {rev}; nothing is uploaded and no runner is told."));
        } else {
            lines.push(format!("Ships {branch} at {rev} to every runner."));
            lines.push(format!(
                "Package update for that revision{}.",
                self.version.as_ref().map(|v| format!("; a full exe release instead if Cargo.toml's {v} is newer than the hub's")).unwrap_or_default()
            ));
        }
        if self.off_main() {
            lines.push(format!("Not {MAIN_BRANCH}: this branch is {branch}."));
        }
        if let Some(why) = self.blocking_reason() {
            lines.push(why);
            lines.extend(self.dirty.iter().take(6).map(|d| format!("  {d}")));
            if self.dirty.len() > 6 {
                lines.push(format!("  ... and {} more", self.dirty.len() - 6));
            }
        }
        lines
    }
}

/// Reads the plan from the checkout: branch, revision, version, and uncommitted runner-shipped files (the same
/// paths, from scripts/runner-package-paths.json, the script checks).
pub fn inspect(checkout: &Path) -> PublishPlan {
    let mut plan = PublishPlan::default();
    if !script_path(checkout).is_file() {
        plan.problem = Some(format!("{} not found in this checkout.", script_path(checkout).display()));
        return plan;
    }
    let branch = git_output(checkout, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let rev = git_output(checkout, &["rev-parse", "HEAD"]);
    if branch.is_none() || rev.is_none() {
        plan.problem = Some(format!("git could not read {}.", checkout.display()));
        return plan;
    }
    plan.branch = branch.filter(|b| b != "HEAD");
    plan.rev = rev.map(|r| short_rev(&r));
    plan.version = std::fs::read_to_string(checkout.join("apps").join("runner").join("Cargo.toml")).ok().and_then(|t| cargo_version(&t));
    let paths = match shipped_paths(checkout) {
        Ok(p) => p,
        Err(e) => {
            plan.problem = Some(e);
            return plan;
        }
    };
    let mut args = vec!["status", "--porcelain", "--untracked-files=all", "--"];
    args.extend(paths.iter().map(String::as_str));
    match git_output(checkout, &args) {
        Some(text) => plan.dirty = text.lines().filter(|l| !l.trim().is_empty()).map(str::to_owned).collect(),
        None => plan.problem = Some("git status failed.".into()),
    }
    plan
}

pub fn script_path(checkout: &Path) -> PathBuf {
    checkout.join("scripts").join(SCRIPT)
}

fn shipped_paths(checkout: &Path) -> Result<Vec<String>, String> {
    let file = checkout.join("scripts").join("runner-package-paths.json");
    let text = std::fs::read_to_string(&file).map_err(|e| format!("could not read {}: {e}", file.display()))?;
    shipped_paths_from(&text)
}

/// code + exe + control, the sets publish-runner.ps1 checks for uncommitted changes.
pub(crate) fn shipped_paths_from(json: &str) -> Result<Vec<String>, String> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(|e| format!("runner-package-paths.json is not valid: {e}"))?;
    let mut paths = Vec::new();
    for key in ["code", "exe", "control"] {
        if let Some(list) = v.get(key).and_then(|l| l.as_array()) {
            paths.extend(list.iter().filter_map(|p| p.as_str().map(str::to_owned)));
        }
    }
    if paths.is_empty() {
        return Err("runner-package-paths.json lists no paths.".into());
    }
    Ok(paths)
}

pub(crate) fn cargo_version(cargo_toml: &str) -> Option<String> {
    cargo_toml.lines().find_map(|l| {
        let rest = l.trim_start().strip_prefix("version")?.trim_start().strip_prefix('=')?.trim();
        rest.strip_prefix('"')?.split('"').next().map(str::to_owned)
    })
}

/// Why a publish may not start now, or Ok. Checked again at start, since the checkout can change under an open confirm step.
pub fn check_start(plan: &PublishPlan, dry_run: bool, off_main_ack: bool) -> Result<(), String> {
    if let Some(why) = plan.blocking_reason() {
        return Err(why);
    }
    if plan.needs_ack(dry_run) && !off_main_ack {
        return Err(format!("The checkout is on {}, not {MAIN_BRANCH}; tick the box to publish it anyway.", plan.branch.as_deref().unwrap_or("a detached HEAD")));
    }
    Ok(())
}

/// Windows PowerShell on the checkout's publish script (the script says 5.1 or 7, never Git Bash). PSModulePath is
/// dropped for the 5.1 reason in job.rs.
pub fn spec(checkout: &Path, dry_run: bool) -> JobSpec {
    let mut args: Vec<String> = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"].iter().map(|s| s.to_string()).collect();
    args.push(script_path(checkout).display().to_string());
    if dry_run {
        args.push("-DryRun".into());
    }
    let program = super::which("powershell").unwrap_or_else(|| "powershell".into());
    JobSpec { program, args, cwd: checkout.to_path_buf(), env_remove: vec!["PSModulePath".into()], low_priority: false }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PublishOutcome {
    pub ok: bool,
    pub dry_run: bool,
    /// Unix seconds.
    pub finished: u64,
    pub took: Duration,
    /// One line: "published abc (package only, exe stays 0.5.0)", "dry run ok ...", or why it failed.
    pub summary: String,
    /// The last output lines, shown with a failure.
    pub tail: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Running {
    pub since: Instant,
    pub dry_run: bool,
    pub branch: String,
    pub rev: String,
}

#[derive(Debug, Clone, Default)]
pub struct PublishView {
    pub running: Option<Running>,
    pub last: Option<PublishOutcome>,
}

impl PublishView {
    /// The window's one-line state: idle, running, succeeded (what shipped), failed.
    pub fn summary(&self) -> String {
        if let Some(r) = &self.running {
            return format!("{} {} at {} ({} s)", if r.dry_run { "dry run of" } else { "publishing" }, r.branch, r.rev, r.since.elapsed().as_secs());
        }
        match &self.last {
            None => "idle".into(),
            Some(o) => format!("{}: {}", if o.ok { "succeeded" } else { "failed" }, o.summary),
        }
    }
}

pub struct Publish {
    view: Mutex<PublishView>,
    pid: Mutex<Option<u32>>,
}

impl Default for Publish {
    fn default() -> Self {
        Self::new()
    }
}

impl Publish {
    pub fn new() -> Self {
        Self { view: Mutex::new(PublishView::default()), pid: Mutex::new(None) }
    }

    pub fn view(&self) -> PublishView {
        self.view.lock().unwrap().clone()
    }

    pub fn running(&self) -> bool {
        self.view.lock().unwrap().running.is_some()
    }

    /// Marks a publish as running; Err when one already does (one at a time).
    pub fn begin(&self, plan: &PublishPlan, dry_run: bool) -> Result<(), String> {
        let mut v = self.view.lock().unwrap();
        if v.running.is_some() {
            return Err("a publish is already running".into());
        }
        v.running = Some(Running {
            since: Instant::now(),
            dry_run,
            branch: plan.branch.clone().unwrap_or_else(|| "detached HEAD".into()),
            rev: plan.rev.clone().unwrap_or_else(|| "unknown".into()),
        });
        Ok(())
    }

    /// Kills a running publish (the station is quitting). The script uploads the zip before latest.json, so a kill
    /// never leaves a manifest pointing at a missing file.
    pub fn kill(&self) {
        job::kill(&self.pid);
    }

    /// Runs the script for a publish that `begin` accepted, streaming its output to the station log, and records the outcome.
    pub async fn run(&self, spec: &JobSpec, dry_run: bool, log: &Shared) -> PublishOutcome {
        let started = Instant::now();
        let mut tail: VecDeque<String> = VecDeque::new();
        let mut progress = Progress::default();
        let end = job::run_streaming(spec, log, "publish", PUBLISH_TIMEOUT, &self.pid, |line| {
            progress.see(line);
            tail.push_back(line.trim_end().to_owned());
            if tail.len() > TAIL_LINES {
                tail.pop_front();
            }
        })
        .await;
        let (ok, summary) = match end {
            JobEnd::Exited(s) if s.success() => (true, progress.success_summary(dry_run)),
            JobEnd::Exited(s) => (false, format!("the script failed ({s})")),
            JobEnd::TimedOut(t) => (false, format!("the script ran longer than {} minutes and was stopped", t.as_secs() / 60)),
            JobEnd::SpawnFailed(e) => (false, format!("could not start PowerShell ({e})")),
            JobEnd::WaitFailed(e) => (false, format!("the script could not be waited for: {e}")),
        };
        let outcome = PublishOutcome { ok, dry_run, finished: unix_now(), took: started.elapsed(), summary, tail: tail.into_iter().collect() };
        log.log(format!("publish {}: {} ({} s)", if ok { "succeeded" } else { "failed" }, outcome.summary, outcome.took.as_secs()));
        let mut v = self.view.lock().unwrap();
        v.running = None;
        v.last = Some(outcome.clone());
        outcome
    }
}

/// What the script's output says it did: the step headings and the final "Published <rev>".
#[derive(Debug, Default)]
struct Progress {
    kind: Option<String>,
    published: Option<String>,
}

impl Progress {
    fn see(&mut self, line: &str) {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("== full release: exe ") {
            let version = rest.split_whitespace().next().unwrap_or("");
            self.kind = Some(format!("full release, exe {version}"));
        } else if let Some(rest) = line.strip_prefix("== package-only:") {
            let stays = rest.split("(exe stays ").nth(1).and_then(|s| s.split(')').next());
            self.kind = Some(match stays {
                Some(v) => format!("package only, exe stays {v}"),
                None => "package only".into(),
            });
        } else if let Some(rev) = line.strip_prefix("Published ") {
            self.published = Some(rev.trim().to_owned());
        }
    }

    fn success_summary(&self, dry_run: bool) -> String {
        let kind = self.kind.as_deref().unwrap_or("unknown kind");
        match (dry_run, &self.published) {
            (true, _) => format!("dry run ok, would ship a {kind}; nothing uploaded"),
            (false, Some(rev)) => format!("published {rev} ({kind})"),
            (false, None) => format!("the script finished ({kind}) without saying what it published"),
        }
    }
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(branch: Option<&str>, dirty: &[&str]) -> PublishPlan {
        PublishPlan { branch: branch.map(str::to_owned), rev: Some("3f55a68c1234".into()), version: Some("0.5.1".into()), dirty: dirty.iter().map(|s| s.to_string()).collect(), problem: None }
    }

    #[test]
    fn the_command_runs_the_checkouts_script_in_powershell_never_a_shell_string() {
        let s = spec(Path::new("C:/bb"), false);
        assert_eq!(s.args[..5], ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
        assert!(s.args[5].replace('\\', "/").ends_with("C:/bb/scripts/publish-runner.ps1"), "{:?}", s.args);
        assert_eq!(s.args.len(), 6);
        assert_eq!(s.cwd, PathBuf::from("C:/bb"));
        assert_eq!(s.env_remove, ["PSModulePath"]);
        assert_eq!(spec(Path::new("C:/bb"), true).args.last().unwrap(), "-DryRun");
    }

    #[test]
    fn a_dirty_tree_blocks_and_another_branch_needs_a_tick() {
        let clean = plan(Some("master"), &[]);
        assert_eq!(check_start(&clean, false, false), Ok(()));
        assert!(clean.confirm_lines(false)[0].contains("master at 3f55a68c1234"));

        let dirty = plan(Some("master"), &[" M apps/runner/src/main.rs"]);
        assert!(check_start(&dirty, true, true).unwrap_err().contains("1 runner file is uncommitted"));
        let lines = dirty.confirm_lines(false).join("\n");
        assert!(lines.contains("uncommitted") && lines.contains("apps/runner/src/main.rs"), "{lines}");

        let feature = plan(Some("feature/x"), &[]);
        assert!(feature.needs_ack(false) && !feature.needs_ack(true));
        assert!(check_start(&feature, false, false).unwrap_err().contains("feature/x, not master"));
        assert_eq!(check_start(&feature, false, true), Ok(()));
        assert_eq!(check_start(&feature, true, false), Ok(()));
        assert!(feature.confirm_lines(false).iter().any(|l| l.contains("Not master")));

        let detached = plan(None, &[]);
        assert!(detached.off_main() && detached.confirm_lines(false)[0].contains("(detached HEAD)"));
        assert!(plan(Some("master"), &[]).confirm_lines(true)[0].starts_with("Dry run"));
        let many: Vec<&str> = vec!["?? a"; 9];
        assert!(plan(Some("master"), &many).confirm_lines(false).iter().any(|l| l.contains("and 3 more")));
        let broken = PublishPlan { problem: Some("git could not read x.".into()), ..Default::default() };
        assert_eq!(check_start(&broken, true, true), Err("git could not read x.".into()));
    }

    #[test]
    fn shipped_paths_and_version_are_read_like_the_script_does() {
        let paths = shipped_paths_from(r#"{"code":["a","b"],"content":["tasks"],"exe":["apps/runner"],"control":["scripts/x.ps1"],"secret_globs":[]}"#).unwrap();
        assert_eq!(paths, ["a", "b", "apps/runner", "scripts/x.ps1"]);
        assert!(shipped_paths_from("{}").is_err() && shipped_paths_from("nope").is_err());
        assert_eq!(cargo_version("[package]\nname = \"bench-runner\"\nversion = \"0.5.1\"\n"), Some("0.5.1".into()));
        assert_eq!(cargo_version("[package]\nname = \"x\"\n"), None);
    }

    #[test]
    fn the_script_output_becomes_a_one_line_result() {
        let mut p = Progress::default();
        for l in ["== cargo build --release (bench-runner 0.5.0)", "== package-only: 3f55a68c1234 (exe stays 0.5.0)", "Published 3f55a68c1234"] {
            p.see(l);
        }
        assert_eq!(p.success_summary(false), "published 3f55a68c1234 (package only, exe stays 0.5.0)");
        assert!(p.success_summary(true).starts_with("dry run ok, would ship a package only"));
        let mut full = Progress::default();
        full.see("== full release: exe 0.5.1 + package 3f55a68c1234");
        full.see("Published 3f55a68c1234");
        assert_eq!(full.success_summary(false), "published 3f55a68c1234 (full release, exe 0.5.1)");
        assert!(Progress::default().success_summary(false).contains("without saying"));
    }

    #[test]
    fn one_publish_at_a_time_and_the_state_reads_plainly() {
        let p = Publish::new();
        assert_eq!(p.view().summary(), "idle");
        let plan = plan(Some("master"), &[]);
        assert!(p.begin(&plan, false).is_ok());
        assert!(p.running() && p.begin(&plan, true).is_err());
        assert!(p.view().summary().starts_with("publishing master at 3f55a68c1234"));
    }

    #[cfg(windows)]
    fn cmd_spec(script: &str) -> JobSpec {
        JobSpec { program: "cmd".into(), args: vec!["/C".into(), script.into()], cwd: std::env::temp_dir(), env_remove: vec![], low_priority: false }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_run_records_success_and_failure_with_the_last_lines() {
        let log = Shared::new();
        let plan = plan(Some("master"), &[]);
        let p = Publish::new();
        p.begin(&plan, false).unwrap();
        let ok = p.run(&cmd_spec("echo == package-only: abc (exe stays 0.5.0)&& echo Published abc"), false, &log).await;
        assert!(ok.ok && ok.summary == "published abc (package only, exe stays 0.5.0)", "{ok:?}");
        assert!(!p.running() && p.view().summary().starts_with("succeeded: published abc"));
        assert!(log.log_lines().iter().any(|l| l.contains("publish: Published abc")));

        p.begin(&plan, true).unwrap();
        let bad = p.run(&cmd_spec("echo building&& echo scp failed for x 1>&2&& exit 1"), true, &log).await;
        assert!(!bad.ok && bad.summary.contains("failed") && bad.tail.iter().any(|l| l.contains("scp failed")), "{bad:?}");
        assert!(p.view().summary().starts_with("failed:"));
        assert!(p.begin(&plan, false).is_ok(), "a failed publish leaves the button free");
    }

    #[test]
    fn inspect_reads_a_real_repo_and_flags_uncommitted_runner_files() {
        let dir = std::env::temp_dir().join(format!("bench-publish-inspect-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("scripts")).unwrap();
        std::fs::create_dir_all(dir.join("apps").join("runner")).unwrap();
        std::fs::write(dir.join("scripts").join(SCRIPT), "# fixture\n").unwrap();
        std::fs::write(dir.join("scripts").join("runner-package-paths.json"), r#"{"code":["scripts/keep.txt"],"exe":["apps/runner"],"control":[]}"#).unwrap();
        std::fs::write(dir.join("apps").join("runner").join("Cargo.toml"), "[package]\nversion = \"0.9.9\"\n").unwrap();
        std::fs::write(dir.join("scripts").join("keep.txt"), "a").unwrap();
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git").arg("-C").arg(&dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args).output().unwrap().status.success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q", "-b", "trunk"]);
        git(&["add", "-A"]);
        git(&["commit", "-q", "-m", "x"]);
        let clean = inspect(&dir);
        assert_eq!((clean.branch.as_deref(), clean.version.as_deref()), (Some("trunk"), Some("0.9.9")), "{clean:?}");
        assert!(clean.dirty.is_empty() && clean.problem.is_none() && clean.off_main());
        // an unrelated untracked file never counts; a runner-shipped one does
        std::fs::write(dir.join("notes.txt"), "n").unwrap();
        assert!(inspect(&dir).dirty.is_empty());
        std::fs::write(dir.join("scripts").join("keep.txt"), "changed").unwrap();
        let dirty = inspect(&dir);
        assert_eq!(dirty.dirty.len(), 1, "{dirty:?}");
        assert!(dirty.blocking_reason().is_some());
        let _ = std::fs::remove_dir_all(&dir);
        assert!(inspect(&dir).problem.is_some());
    }
}
