// User intent: the station updates itself from its own window -- build the release exe from the checkout, swap it over
// the running one and restart into it -- so I never quit it and run install-station.ps1 by hand (2026-11-30). The
// restart is the same handover the station already does after a window crash (the new process adopts the running
// console and site, so a running eval is never interrupted), with a guard that puts the old exe back if the new one
// does not come up.
use super::job::{self, JobEnd, JobSpec};
use super::publish::cargo_version;
use super::web::{git_output, short_rev};
use crate::agent::Shared;
use crate::update;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// Written next to the installed exe: what source it was built from. The running station compares it with the checkout.
pub const BUILD_INFO_FILE: &str = "bench-runner.build.json";
/// The new station writes this file once it is up; the guard waits for it (path passed in OK_ENV).
pub const OK_ENV: &str = "BENCH_STATION_UPDATE_OK";
pub const OK_FILE: &str = "update-ok";
/// Left in the state dir by the guard when it had to put the old exe back; the next station shows it once.
pub const NOTE_FILE: &str = "update-note.txt";
/// A release build from scratch takes a few minutes; nothing legitimate takes longer.
pub const BUILD_TIMEOUT: Duration = Duration::from_secs(45 * 60);
/// A new station that is still running this long after it started has come up.
pub const CONFIRM_AFTER: Duration = Duration::from_secs(6);
/// The guard rolls back when nothing answers on the station's port this long after the hand-off, and no confirmation came.
pub const GUARD_DEAD_AFTER: Duration = Duration::from_secs(25);
/// The guard stops watching: a station that is up but never confirmed is left alone.
pub const GUARD_GIVE_UP: Duration = Duration::from_secs(180);
const TAIL_LINES: usize = 10;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// What a station exe was built from. `source_rev` is the last commit that touched apps/runner: a commit elsewhere
/// (site, tasks, docs) does not make the station out of date, a change to its own source does.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct BuildInfo {
    pub version: String,
    pub source_rev: Option<String>,
    /// apps/runner had uncommitted changes when this was read or built.
    #[serde(default)]
    pub dirty: bool,
    pub branch: Option<String>,
    /// Unix seconds.
    #[serde(default)]
    pub built_at: u64,
}

/// The checkout's runner source right now: Cargo version, last commit touching apps/runner, uncommitted changes.
pub fn checkout_info(checkout: &Path) -> Option<BuildInfo> {
    let version = std::fs::read_to_string(checkout.join("apps").join("runner").join("Cargo.toml")).ok().and_then(|t| cargo_version(&t))?;
    let source_rev = git_output(checkout, &["log", "-1", "--format=%H", "--", "apps/runner"]).filter(|r| !r.is_empty());
    let dirty = git_output(checkout, &["status", "--porcelain", "--untracked-files=all", "--", "apps/runner"]).is_some_and(|t| !t.trim().is_empty());
    let branch = git_output(checkout, &["rev-parse", "--abbrev-ref", "HEAD"]).filter(|b| b != "HEAD");
    Some(BuildInfo { version, source_rev, dirty, branch, built_at: unix_now() })
}

pub fn read_build_info(exe_dir: &Path) -> Option<BuildInfo> {
    serde_json::from_slice(&std::fs::read(exe_dir.join(BUILD_INFO_FILE)).ok()?).ok()
}

fn write_build_info(exe_dir: &Path, info: &BuildInfo) -> std::io::Result<()> {
    std::fs::write(exe_dir.join(BUILD_INFO_FILE), serde_json::to_string_pretty(info).unwrap_or_default())
}

/// What the running station was built from, if the installer recorded it next to the exe.
pub fn running_build_info() -> Option<BuildInfo> {
    read_build_info(std::env::current_exe().ok()?.parent()?)
}

#[derive(Debug, Clone, PartialEq)]
pub enum Staleness {
    UpToDate,
    /// The checkout's runner source differs from what this station runs; the text says how.
    Outdated(String),
    /// Nothing recorded to compare with (an exe that was not installed by the installer).
    Unknown(String),
}

/// Compares what runs with what the checkout has. The Cargo version is compared first (a bump is the deliberate
/// signal and works even for an exe with no build record), then the last commit touching apps/runner.
pub fn staleness(running_version: &str, built: Option<&BuildInfo>, checkout: &BuildInfo) -> Staleness {
    if checkout.version != running_version {
        return Staleness::Outdated(format!("the checkout has bench-runner {}, this station is {running_version}", checkout.version));
    }
    let Some(built) = built else {
        return Staleness::Unknown("this exe has no build record (it was not put here by the installer), so it can't be compared with the checkout".into());
    };
    match (&built.source_rev, &checkout.source_rev) {
        (Some(b), Some(c)) if b != c => Staleness::Outdated(format!("apps/runner changed: this station was built from {}, the checkout is at {}", short_rev(b), short_rev(c))),
        (None, Some(_)) => Staleness::Unknown("the build record has no source revision".into()),
        _ => Staleness::UpToDate,
    }
}

/// Everything the window shows before an update: what runs, what the checkout has, whether they differ.
#[derive(Debug, Clone)]
pub struct UpdatePlan {
    pub running_version: String,
    pub built: Option<BuildInfo>,
    pub checkout: Option<BuildInfo>,
    pub staleness: Staleness,
    /// The exe that gets replaced (this process's).
    pub exe: PathBuf,
    pub problem: Option<String>,
}

impl UpdatePlan {
    pub fn read(checkout_dir: &Path, build_script: &Path) -> Self {
        let built = running_build_info();
        let checkout = checkout_info(checkout_dir);
        let exe = std::env::current_exe().unwrap_or_default();
        let problem = if checkout.is_none() {
            Some(format!("{} has no apps/runner/Cargo.toml", checkout_dir.display()))
        } else if !build_script.is_file() {
            Some(format!("{} not found", build_script.display()))
        } else {
            None
        };
        let staleness = match &checkout {
            Some(c) => staleness(update::VERSION, built.as_ref(), c),
            None => Staleness::Unknown("the checkout's runner source could not be read".into()),
        };
        Self { running_version: update::VERSION.to_owned(), built, checkout, staleness, exe, problem }
    }

    /// One line: what this station is.
    pub fn running_line(&self) -> String {
        match &self.built {
            Some(b) => format!(
                "bench-runner {} built from {}{}",
                self.running_version,
                b.source_rev.as_deref().map_or("an unknown revision".to_owned(), short_rev),
                if b.dirty { " plus uncommitted changes" } else { "" }
            ),
            None => format!("bench-runner {} (no build record)", self.running_version),
        }
    }

    /// What the confirm step shows: what will be built, where it goes, what happens to the console and site.
    pub fn confirm_lines(&self, eval_running: bool) -> Vec<String> {
        let mut lines = Vec::new();
        match &self.checkout {
            Some(c) => lines.push(format!(
                "Builds bench-runner {} from {} (apps/runner at {}), installs it over {} and restarts into it.",
                c.version,
                c.branch.as_deref().unwrap_or("a detached HEAD"),
                c.source_rev.as_deref().map_or("an unknown revision".to_owned(), short_rev),
                self.exe.display()
            )),
            None => lines.push("The checkout's runner source could not be read.".into()),
        }
        if self.checkout.as_ref().is_some_and(|c| c.dirty) {
            lines.push("apps/runner has uncommitted changes; they are built in too.".into());
        }
        lines.push("The console and the site server keep running through the restart and the new station adopts them; the :3001 address is unreachable for a few seconds while it starts.".into());
        if eval_running {
            lines.push("An eval is running: it continues (the console is not restarted).".into());
        }
        lines.push("A failed build changes nothing. If the new exe does not come up, the old one is put back.".into());
        if let Some(p) = &self.problem {
            lines.push(p.clone());
        }
        lines
    }
}

/// The build command: the checkout's install-station.ps1 in build-only mode, leaving bench-runner.exe in `out`.
/// `update_command` replaces it ("{script}", "{out}" and "{checkout}" are filled in), which is also the test seam.
pub fn build_spec(checkout: &Path, out: &Path, update_command: &[String]) -> JobSpec {
    let script = checkout.join("scripts").join("install-station.ps1").display().to_string();
    let mut words: Vec<String> = if update_command.is_empty() {
        ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "{script}", "-BuildOnly", "-OutDir", "{out}"].iter().map(|s| s.to_string()).collect()
    } else {
        update_command.to_vec()
    };
    for w in &mut words {
        *w = w.replace("{script}", &script).replace("{out}", &out.display().to_string()).replace("{checkout}", &checkout.display().to_string());
    }
    let program = words.remove(0);
    let program = super::which(&program).unwrap_or_else(|| program.into());
    JobSpec { program, args: words, cwd: checkout.to_path_buf(), env_remove: vec!["PSModulePath".into()], low_priority: true }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Building,
    Checking,
    Installing,
    /// Installed; waiting for a site build, a publish or a tools install to finish before the hand-over.
    Waiting,
    Restarting,
}

impl Phase {
    pub fn text(self) -> &'static str {
        match self {
            Self::Building => "building the new exe",
            Self::Checking => "checking the new exe",
            Self::Installing => "installing it",
            Self::Waiting => "installed; waiting for running jobs to finish before restarting",
            Self::Restarting => "restarting into it",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Failure {
    pub message: String,
    pub tail: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct UpdateView {
    pub running: Option<(Phase, Instant)>,
    pub failure: Option<Failure>,
    /// Left by the guard of an earlier update that did not come up (shown once).
    pub note: Option<String>,
}

impl UpdateView {
    pub fn summary(&self) -> String {
        match (&self.running, &self.failure) {
            (Some((phase, since)), _) => format!("updating: {} ({} s)", phase.text(), since.elapsed().as_secs()),
            (None, Some(f)) => format!("the last update failed: {}", f.message),
            (None, None) => "idle".into(),
        }
    }
}

#[derive(Default)]
pub struct SelfUpdate {
    view: Mutex<UpdateView>,
    pid: Mutex<Option<u32>>,
}

/// Polls until `blockers` is empty (calling `on_wait` with what remains on every poll), or gives up after `limit` with
/// what was still blocking. The hand-over exits this process, which kills none of its children, so it must not start
/// while a site build, publish or tools install it supervises is still running.
pub async fn wait_until_free(
    blockers: impl Fn() -> Vec<String>,
    poll: std::time::Duration,
    limit: std::time::Duration,
    mut on_wait: impl FnMut(&[String]),
) -> Result<(), Vec<String>> {
    let start = Instant::now();
    loop {
        let now = blockers();
        if now.is_empty() {
            return Ok(());
        }
        if start.elapsed() >= limit {
            return Err(now);
        }
        on_wait(&now);
        tokio::time::sleep(poll).await;
    }
}

/// A finished install: the new exe is in place, the old one is beside it.
#[derive(Debug, Clone)]
pub struct Installed {
    pub exe: PathBuf,
    pub info: BuildInfo,
}

impl SelfUpdate {
    pub fn view(&self) -> UpdateView {
        self.view.lock().unwrap().clone()
    }

    pub fn running(&self) -> bool {
        self.view.lock().unwrap().running.is_some()
    }

    pub fn set_note(&self, note: Option<String>) {
        self.view.lock().unwrap().note = note;
    }

    pub fn begin(&self) -> Result<(), String> {
        let mut v = self.view.lock().unwrap();
        if v.running.is_some() {
            return Err("an update is already running".into());
        }
        v.running = Some((Phase::Building, Instant::now()));
        v.failure = None;
        Ok(())
    }

    pub fn phase(&self, phase: Phase) {
        if let Some((p, _)) = self.view.lock().unwrap().running.as_mut() {
            *p = phase;
        }
    }

    pub fn fail(&self, message: impl Into<String>, tail: Vec<String>) {
        let mut v = self.view.lock().unwrap();
        v.running = None;
        v.failure = Some(Failure { message: message.into(), tail });
    }

    /// Kills the build if it is running (the station is quitting).
    pub fn kill(&self) {
        job::kill(&self.pid);
    }

    /// Builds, checks and installs. A failure at any step leaves the running exe exactly as it was (the build writes
    /// elsewhere; the swap rolls itself back) and is recorded in the view. Evals, console and site are not touched.
    pub async fn build_and_install(&self, spec: &JobSpec, staged: &Path, checkout: Option<BuildInfo>, exe: &Path, log: &Shared) -> Result<Installed, String> {
        self.phase(Phase::Building);
        let _ = std::fs::remove_file(staged);
        let mut tail: VecDeque<String> = VecDeque::new();
        let end = job::run_streaming(spec, log, "update", BUILD_TIMEOUT, &self.pid, |line| {
            tail.push_back(line.trim_end().to_owned());
            if tail.len() > TAIL_LINES {
                tail.pop_front();
            }
        })
        .await;
        let tail: Vec<String> = tail.into_iter().collect();
        let fail = |me: &Self, why: String| -> Result<Installed, String> {
            me.fail(why.clone(), tail.clone());
            log.log(format!("station update failed: {why}; the running station is unchanged"));
            Err(why)
        };
        match end {
            JobEnd::Exited(s) if s.success() => {}
            JobEnd::Exited(s) => return fail(self, format!("the build failed ({s})")),
            JobEnd::TimedOut(t) => return fail(self, format!("the build ran longer than {} minutes and was stopped", t.as_secs() / 60)),
            JobEnd::SpawnFailed(e) => return fail(self, format!("could not start the build ({e})")),
            JobEnd::WaitFailed(e) => return fail(self, format!("the build could not be waited for: {e}")),
        }
        if !staged.is_file() {
            return fail(self, format!("the build finished but {} is missing", staged.display()));
        }
        self.phase(Phase::Checking);
        let version = match staged_version(staged) {
            Ok(v) => v,
            Err(e) => return fail(self, format!("the new exe does not run: {e}")),
        };
        if let Some(c) = checkout.as_ref().filter(|c| c.version != version) {
            return fail(self, format!("the new exe is bench-runner {version} but the checkout says {}", c.version));
        }
        let mut info = checkout.unwrap_or_default();
        info.version = version;
        info.built_at = unix_now();
        self.phase(Phase::Installing);
        if let Err(e) = install_exe(staged, exe, &info) {
            return fail(self, format!("installing failed: {e:#}"));
        }
        log.log(format!("installed bench-runner {} over {}", info.version, exe.display()));
        Ok(Installed { exe: exe.to_path_buf(), info })
    }
}

/// The version a built exe reports (`bench-runner --version`), which also proves it starts at all.
pub fn staged_version(staged: &Path) -> Result<String, String> {
    let mut cmd = std::process::Command::new(staged);
    cmd.arg("--version").stdin(std::process::Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
    let out = cmd.output().map_err(|e| format!("{}: {e}", staged.display()))?;
    if !out.status.success() {
        return Err(format!("{} --version exited with {}", staged.display(), out.status));
    }
    String::from_utf8_lossy(&out.stdout).split_whitespace().last().map(str::to_owned).ok_or_else(|| "it printed no version".into())
}

/// Copies `staged` next to `dest`, swaps it in (the old one moves to `.old`) and records `info` as the build record.
/// The shared install used by the in-app update and `bench-runner station-install` (install-station.ps1).
pub fn install_exe(staged: &Path, dest: &Path, info: &BuildInfo) -> anyhow::Result<()> {
    use anyhow::Context;
    let dir = dest.parent().context("the install path has no folder")?;
    std::fs::create_dir_all(dir)?;
    let new = dest.with_extension("new");
    std::fs::copy(staged, &new).with_context(|| format!("copying {} to {}", staged.display(), new.display()))?;
    if let Err(e) = update::swap_exe(&new, dest) {
        let _ = std::fs::remove_file(&new);
        return Err(e);
    }
    let record = dir.join(BUILD_INFO_FILE);
    let previous = dir.join(format!("{BUILD_INFO_FILE}.old"));
    let _ = std::fs::remove_file(&previous);
    if record.exists() {
        let _ = std::fs::rename(&record, &previous);
    }
    if let Err(e) = write_build_info(dir, info) {
        // The exe is in; a missing record only means the next compare says "unknown".
        return Err(anyhow::anyhow!("installed, but the build record could not be written: {e}"));
    }
    Ok(())
}

/// Undoes `install_exe`: the previous exe and build record come back, the new ones move aside as `.bad`.
pub fn undo_install(dest: &Path) -> anyhow::Result<bool> {
    let restored = update::rollback_swap(dest)?;
    if let Some(dir) = dest.parent() {
        let (record, previous) = (dir.join(BUILD_INFO_FILE), dir.join(format!("{BUILD_INFO_FILE}.old")));
        if restored {
            let _ = std::fs::remove_file(&record);
            if previous.exists() {
                let _ = std::fs::rename(&previous, &record);
            }
        }
    }
    Ok(restored)
}

/// The arguments the new station starts with: this one's, but with its window shown again (a user who clicked Update
/// is looking at it; the new window still never takes focus).
pub fn relaunch_args(args: impl IntoIterator<Item = String>) -> Vec<String> {
    args.into_iter().filter(|a| a != "--minimized").collect()
}

/// Hands the station over: starts the guard (from the old exe, now at `<exe>.old`) and then the new station, which
/// waits for this process to release the single-instance port. The caller exits right after, without stopping the
/// console or the site.
pub fn hand_over(exe: &Path, state_dir: &Path, args: &[String]) -> anyhow::Result<()> {
    let old = exe.with_extension("old");
    let ok = state_dir.join(OK_FILE);
    let _ = std::fs::remove_file(&ok);
    let mut guard = std::process::Command::new(&old);
    guard
        .arg("station-guard")
        .arg("--exe")
        .arg(exe)
        .arg("--old")
        .arg(&old)
        .arg("--ok")
        .arg(&ok)
        .arg("--state-dir")
        .arg(state_dir)
        .arg("--")
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut guard, CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    guard.spawn().map_err(|e| anyhow::anyhow!("could not start the guard ({}): {e}", old.display()))?;
    let mut new = std::process::Command::new(exe);
    new.args(args)
        .env(update::RELAUNCH_ENV, "1")
        .env(OK_ENV, &ok)
        .env_remove("BENCH_STATION_TEST_WINDOW_PANIC")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut new, CREATE_NO_WINDOW);
    if let Err(e) = new.spawn() {
        // The caller puts the old exe back and keeps running; the guard must not restart a station beside it.
        let _ = std::fs::write(&ok, "ok");
        return Err(anyhow::anyhow!("could not start {}: {e}", exe.display()));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardAction {
    Wait,
    /// The new station confirmed it is up.
    Confirmed,
    /// It never came up: put the old exe back.
    RollBack,
    /// Up but never confirmed after a long time: leave it alone.
    GiveUp,
}

pub fn guard_action(elapsed: Duration, confirmed: bool, station_up: bool) -> GuardAction {
    if confirmed {
        GuardAction::Confirmed
    } else if elapsed >= GUARD_GIVE_UP {
        if station_up {
            GuardAction::GiveUp
        } else {
            GuardAction::RollBack
        }
    } else if elapsed >= GUARD_DEAD_AFTER && !station_up {
        GuardAction::RollBack
    } else {
        GuardAction::Wait
    }
}

fn station_up() -> bool {
    use std::net::{Ipv4Addr, SocketAddr, TcpStream};
    TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, super::instance_port())), Duration::from_millis(400)).is_ok()
}

/// `bench-runner station-guard`: watches a station that was just updated, and puts the previous exe back (and starts it)
/// when the new one never comes up. Runs from the old exe, which `install_exe` moved to `.old`.
pub fn run_guard(exe: &Path, old: &Path, ok: &Path, state_dir: &Path, args: &[String]) -> i32 {
    let started = Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(500));
        match guard_action(started.elapsed(), ok.exists(), station_up()) {
            GuardAction::Wait => {}
            GuardAction::Confirmed | GuardAction::GiveUp => return 0,
            GuardAction::RollBack => {
                let new_version = exe.parent().and_then(read_build_info).map(|i| i.version).unwrap_or_else(|| "the new version".into());
                let note = match undo_install(exe) {
                    Ok(true) => format!("The update to bench-runner {new_version} did not start (nothing answered on the station port after {} s). The previous exe was put back and started; the failed one is {}.", started.elapsed().as_secs(), exe.with_extension("bad").display()),
                    Ok(false) => format!("The update to bench-runner {new_version} did not start, and there was no previous exe at {} to put back.", old.display()),
                    Err(e) => format!("The update to bench-runner {new_version} did not start, and putting the previous exe back failed: {e:#}"),
                };
                let _ = std::fs::create_dir_all(state_dir);
                let _ = std::fs::write(state_dir.join(NOTE_FILE), &note);
                let mut cmd = std::process::Command::new(exe);
                cmd.args(args).env(update::RELAUNCH_ENV, "1").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
                #[cfg(windows)]
                std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
                let _ = cmd.spawn();
                return 1;
            }
        }
    }
}

/// The note a guard left (shown once, then removed).
pub fn take_rollback_note(state_dir: &Path) -> Option<String> {
    let path = state_dir.join(NOTE_FILE);
    let text = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    Some(text.trim().to_owned()).filter(|t| !t.is_empty())
}

static CONFIRM_PATH: OnceLock<PathBuf> = OnceLock::new();

/// In a station started by an update (OK_ENV set): after CONFIRM_AFTER, or when it quits on purpose, tell the guard it
/// came up. The variable is removed so the console and the site don't inherit it.
pub fn arm_confirm() {
    let Some(path) = std::env::var_os(OK_ENV).map(PathBuf::from) else { return };
    std::env::remove_var(OK_ENV);
    let _ = CONFIRM_PATH.set(path);
    // Test seam: an update whose new station dies on start, to prove the guard puts the old exe back.
    if std::env::var_os("BENCH_STATION_TEST_DIE_ON_UPDATE").is_some() {
        std::process::exit(7);
    }
    std::thread::spawn(|| {
        std::thread::sleep(CONFIRM_AFTER);
        confirm_now();
    });
}

pub fn confirm_now() {
    if let Some(p) = CONFIRM_PATH.get() {
        let _ = std::fs::write(p, "ok");
    }
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(version: &str, rev: Option<&str>) -> BuildInfo {
        BuildInfo { version: version.into(), source_rev: rev.map(str::to_owned), dirty: false, branch: Some("master".into()), built_at: 1 }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bench-selfupdate-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_station_is_out_of_date_when_its_runner_source_or_version_moved() {
        let built = info("0.5.2", Some("aaaaaaaaaaaaaaaa"));
        assert_eq!(staleness("0.5.2", Some(&built), &info("0.5.2", Some("aaaaaaaaaaaaaaaa"))), Staleness::UpToDate);
        let Staleness::Outdated(why) = staleness("0.5.2", Some(&built), &info("0.5.2", Some("bbbbbbbbbbbbbbbb"))) else { panic!("not outdated") };
        assert!(why.contains("built from aaaaaaaaaaaa") && why.contains("checkout is at bbbbbbbbbbbb"), "{why}");
        // a version bump counts even for an exe with no build record
        let Staleness::Outdated(why) = staleness("0.5.2", None, &info("0.5.3", None)) else { panic!("not outdated") };
        assert!(why.contains("0.5.3") && why.contains("0.5.2"), "{why}");
        assert!(matches!(staleness("0.5.2", None, &info("0.5.2", Some("c"))), Staleness::Unknown(_)));
        assert!(matches!(staleness("0.5.2", Some(&info("0.5.2", None)), &info("0.5.2", Some("c"))), Staleness::Unknown(_)));
        // the site or tasks moving is not the station's business: same apps/runner revision, still up to date
        assert_eq!(staleness("0.5.2", Some(&built), &BuildInfo { dirty: true, ..info("0.5.2", Some("aaaaaaaaaaaaaaaa")) }), Staleness::UpToDate);
    }

    #[test]
    fn the_build_command_and_the_restart_arguments() {
        let spec = build_spec(Path::new("C:/bb"), Path::new("C:/bb/.runner/station/update"), &[]);
        assert_eq!(spec.args[..5], ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
        assert!(spec.args[5].replace('\\', "/").ends_with("C:/bb/scripts/install-station.ps1"), "{:?}", spec.args);
        assert_eq!(spec.args[6..], ["-BuildOnly", "-OutDir", "C:/bb/.runner/station/update"]);
        assert!(spec.low_priority && spec.env_remove == ["PSModulePath"] && spec.cwd == PathBuf::from("C:/bb"));
        let custom = build_spec(Path::new("C:/bb"), Path::new("D:/out"), &["mybuild".into(), "--into={out}".into(), "{checkout}".into()]);
        assert_eq!(custom.args, ["--into=D:/out", "C:/bb"]);
        assert!(custom.program.ends_with("mybuild"));
        assert_eq!(relaunch_args(["station".to_owned(), "--minimized".into(), "--config".into(), "x.toml".into()]), ["station", "--config", "x.toml"]);
    }

    #[test]
    fn the_guard_rolls_back_only_a_station_that_never_came_up() {
        let s = Duration::from_secs;
        assert_eq!(guard_action(s(1), false, false), GuardAction::Wait, "the old one is still letting go of the port");
        assert_eq!(guard_action(s(10), false, true), GuardAction::Wait);
        assert_eq!(guard_action(s(3), true, false), GuardAction::Confirmed);
        assert_eq!(guard_action(s(26), false, false), GuardAction::RollBack);
        assert_eq!(guard_action(s(26), false, true), GuardAction::Wait, "up but unconfirmed is waited for");
        assert_eq!(guard_action(s(181), false, true), GuardAction::GiveUp);
        assert_eq!(guard_action(s(181), false, false), GuardAction::RollBack);
    }

    #[test]
    fn install_swaps_the_exe_records_the_build_and_undo_puts_both_back() {
        let dir = scratch("install");
        let (staged, dest) = (dir.join("staged.exe"), dir.join("install").join("bench-runner.exe"));
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        std::fs::write(&dest, "v1").unwrap();
        write_build_info(dest.parent().unwrap(), &info("0.5.1", Some("old"))).unwrap();
        std::fs::write(&staged, "v2").unwrap();
        install_exe(&staged, &dest, &info("0.5.2", Some("new"))).unwrap();
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "v2");
        assert_eq!(std::fs::read_to_string(dest.with_extension("old")).unwrap(), "v1");
        assert_eq!(read_build_info(dest.parent().unwrap()).unwrap().source_rev.as_deref(), Some("new"));
        assert!(staged.exists(), "the staged copy is only copied, never consumed");
        assert!(undo_install(&dest).unwrap());
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "v1");
        assert_eq!(read_build_info(dest.parent().unwrap()).unwrap().source_rev.as_deref(), Some("old"));
        assert!(!undo_install(&dest).unwrap());
        // a first install into a folder that does not exist yet
        let fresh = dir.join("a").join("b").join("bench-runner.exe");
        install_exe(&staged, &fresh, &info("0.5.2", None)).unwrap();
        assert_eq!(std::fs::read_to_string(&fresh).unwrap(), "v2");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_rollback_note_is_shown_once() {
        let dir = scratch("note");
        assert_eq!(take_rollback_note(&dir), None);
        std::fs::write(dir.join(NOTE_FILE), "The update to bench-runner 0.5.3 did not start.\n").unwrap();
        assert!(take_rollback_note(&dir).unwrap().contains("0.5.3"));
        assert_eq!(take_rollback_note(&dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_checkout_is_read_from_cargo_toml_and_the_last_runner_commit() {
        let dir = scratch("checkout");
        std::fs::create_dir_all(dir.join("apps").join("runner")).unwrap();
        std::fs::write(dir.join("apps").join("runner").join("Cargo.toml"), "[package]\nversion = \"0.7.1\"\n").unwrap();
        std::fs::write(dir.join("README.md"), "x").unwrap();
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git").arg("-C").arg(&dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args).output().unwrap().status.success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["add", "-A"]);
        git(&["commit", "-q", "-m", "runner"]);
        let first = checkout_info(&dir).unwrap();
        assert_eq!((first.version.as_str(), first.branch.as_deref(), first.dirty), ("0.7.1", Some("main"), false));
        // a commit that doesn't touch apps/runner leaves the station's revision alone
        std::fs::write(dir.join("README.md"), "y").unwrap();
        git(&["commit", "-q", "-am", "docs"]);
        assert_eq!(checkout_info(&dir).unwrap().source_rev, first.source_rev);
        std::fs::write(dir.join("apps").join("runner").join("Cargo.toml"), "[package]\nversion = \"0.7.2\"\n").unwrap();
        let dirty = checkout_info(&dir).unwrap();
        assert!(dirty.dirty && dirty.version == "0.7.2");
        git(&["commit", "-q", "-am", "bump"]);
        let moved = checkout_info(&dir).unwrap();
        assert_ne!(moved.source_rev, first.source_rev);
        assert!(!moved.dirty);
        let plan = UpdatePlan { running_version: "0.7.1".into(), built: Some(first.clone()), checkout: Some(moved.clone()), staleness: staleness("0.7.1", Some(&first), &moved), exe: PathBuf::from("C:/x/bench-runner.exe"), problem: None };
        assert!(matches!(plan.staleness, Staleness::Outdated(_)));
        let text = plan.confirm_lines(true).join("\n");
        assert!(text.contains("Builds bench-runner 0.7.2 from main") && text.contains("C:/x/bench-runner.exe"), "{text}");
        assert!(text.contains("An eval is running: it continues") && text.contains("adopts them") && text.contains("old one is put back"), "{text}");
        assert!(!plan.confirm_lines(false).join("\n").contains("An eval is running"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    fn cmd_spec(script: &str) -> JobSpec {
        JobSpec { program: "cmd".into(), args: vec!["/C".into(), script.into()], cwd: std::env::temp_dir(), env_remove: vec![], low_priority: false }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_failed_build_leaves_the_running_exe_and_records_the_failure() {
        let dir = scratch("failedbuild");
        let (exe, staged) = (dir.join("bench-runner.exe"), dir.join("out").join("bench-runner.exe"));
        std::fs::write(&exe, "running").unwrap();
        let log = Shared::new();
        let update = SelfUpdate::default();
        update.begin().unwrap();
        assert!(update.begin().is_err(), "one update at a time");
        let r = update.build_and_install(&cmd_spec("echo compiling&& echo error: boom 1>&2&& exit 101"), &staged, None, &exe, &log).await;
        assert!(r.is_err());
        let v = update.view();
        assert!(v.running.is_none());
        let f = v.failure.unwrap();
        assert!(f.message.contains("the build failed") && f.tail.iter().any(|l| l.contains("error: boom")), "{f:?}");
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "running");
        assert!(!exe.with_extension("old").exists());
        assert!(log.log_lines().iter().any(|l| l.contains("the running station is unchanged")));
        assert!(update.begin().is_ok(), "a failed update leaves the button free");

        // a build that exits 0 without leaving the exe behind
        let r = update.build_and_install(&cmd_spec("echo nothing"), &staged, None, &exe, &log).await;
        assert!(r.unwrap_err().contains("is missing"));
        // a build that leaves something that is not a runnable exe
        update.begin().unwrap();
        std::fs::create_dir_all(staged.parent().unwrap()).unwrap();
        let r = update.build_and_install(&cmd_spec(&format!("echo not an exe> {}", staged.display())), &staged, None, &exe, &log).await;
        assert!(r.unwrap_err().contains("does not run"));
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "running");
        assert!(!exe.with_extension("old").exists() && !exe.with_extension("new").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn the_hand_over_waits_for_jobs_started_during_the_build() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;
        // a site build that began while cargo ran: busy for 3 polls, then done
        let polls = AtomicUsize::new(0);
        let mut seen: Vec<Vec<String>> = Vec::new();
        let r = wait_until_free(
            || if polls.fetch_add(1, Ordering::SeqCst) < 3 { vec!["the site is being rebuilt".to_owned()] } else { Vec::new() },
            Duration::from_millis(5),
            Duration::from_secs(5),
            |why| seen.push(why.to_vec()),
        )
        .await;
        assert!(r.is_ok());
        assert_eq!(seen.len(), 3, "told what it waits for on every poll");
        assert!(seen[0][0].contains("rebuilt"));
        // nothing running: hands over at once without waiting
        let mut waited = false;
        assert!(wait_until_free(Vec::new, Duration::from_secs(60), Duration::from_secs(60), |_| waited = true).await.is_ok());
        assert!(!waited);
        // a job that never ends: gives up and says what blocked
        let r = wait_until_free(|| vec!["a publish to the runners is running".to_owned()], Duration::from_millis(5), Duration::from_millis(30), |_| {}).await;
        assert_eq!(r.unwrap_err(), ["a publish to the runners is running"]);
    }

    #[test]
    fn waiting_for_jobs_keeps_the_update_marked_running() {
        let u = SelfUpdate::default();
        u.begin().unwrap();
        u.phase(Phase::Waiting);
        assert!(u.running(), "Rebuild, Publish and the tools check stay blocked while it waits");
        assert!(u.view().summary().contains("waiting for running jobs"));
    }
}
