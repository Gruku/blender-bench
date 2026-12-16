// User intent: a runner agent that dies must say why in its own log folder -- the 0.3.0 crash on Renderbox left
// nothing behind because a windowed exe has no stderr and panics/aborts went nowhere (runner-agent-015).
use std::{
    backtrace::Backtrace,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Once,
    },
};

/// Where the agent's own stderr goes when it has none (the window app): std's fatal runtime errors and aborts
/// print there, never through the panic hook.
pub const STDERR_LOG: &str = "bench-runner.stderr.log";
/// What the previous process left in the stderr log is replayed into the agent log at startup, up to this much.
const STDERR_REPLAY_BYTES: usize = 8 << 10;

static STDERR_REDIRECTED: AtomicBool = AtomicBool::new(false);
static WINDOW_APP: AtomicBool = AtomicBool::new(false);
static INSTALL: Once = Once::new();

/// Called by the window app before the agent starts. Its stderr always goes to the stderr log: an inherited
/// handle (say, the previous agent's stderr log after a self-update relaunch) must never be written to forever.
pub fn mark_window_app() {
    WINDOW_APP.store(true, Ordering::Relaxed);
}

pub fn is_window_app() -> bool {
    WINDOW_APP.load(Ordering::Relaxed)
}

/// True once stderr points at the stderr log (so the agent shouldn't echo every log line there too).
pub fn stderr_redirected() -> bool {
    STDERR_REDIRECTED.load(Ordering::Relaxed)
}

/// Installs a panic hook that appends the panic and a backtrace to `log_file` before anything else runs, and, if
/// this process has no stderr (or `force_stderr`), points stderr at `<dir>/bench-runner.stderr.log`. Returns what
/// the previous process left in that stderr log, so the caller can log it. Only the first call does anything.
pub fn install(dir: &Path, log_file: PathBuf, force_stderr: bool) -> Option<String> {
    let mut previous = None;
    INSTALL.call_once(|| {
        let prev_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let thread = std::thread::current();
            let entry = format!(
                "PANIC in thread '{}': {info}\n{}",
                thread.name().unwrap_or("<unnamed>"),
                Backtrace::force_capture()
            );
            crate::agent::append_log_file(&log_file, &entry);
            prev_hook(info);
        }));
        if force_stderr || !has_stderr() {
            let path = dir.join(STDERR_LOG);
            previous = read_previous(&path);
            if redirect_stderr(&path) {
                STDERR_REDIRECTED.store(true, Ordering::Relaxed);
            }
        }
    });
    previous
}

fn read_previous(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let tail = &bytes[bytes.len().saturating_sub(STDERR_REPLAY_BYTES)..];
    // The first line is the header every start writes; only what came after it says anything.
    let text = String::from_utf8_lossy(tail);
    let text = text.lines().filter(|l| !(l.starts_with("bench-runner ") && l.ends_with(" stderr"))).collect::<Vec<_>>().join("\n");
    let text = text.trim().to_owned();
    (!text.is_empty()).then_some(text)
}

#[cfg(windows)]
fn has_stderr() -> bool {
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE};
    // SAFETY: plain Win32 query.
    let h = unsafe { GetStdHandle(STD_ERROR_HANDLE) };
    !h.is_null() && h != windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE
}

#[cfg(not(windows))]
fn has_stderr() -> bool {
    true
}

/// Truncates `path` and makes it this process's stderr. The handle is leaked on purpose: it must outlive everything.
#[cfg(windows)]
fn redirect_stderr(path: &Path) -> bool {
    use std::os::windows::io::IntoRawHandle;
    use windows_sys::Win32::System::Console::{SetStdHandle, STD_ERROR_HANDLE};
    let Ok(mut file) = std::fs::OpenOptions::new().create(true).write(true).truncate(true).open(path) else {
        return false;
    };
    let _ = writeln!(file, "bench-runner {} stderr", crate::update::VERSION);
    let handle = file.into_raw_handle();
    // SAFETY: `handle` is a valid, owned file handle that is never closed.
    unsafe { SetStdHandle(STD_ERROR_HANDLE, handle as _) != 0 }
}

#[cfg(not(windows))]
fn redirect_stderr(_path: &Path) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bench-runner-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Runs in a child process (see `abort_message_reaches_the_next_start`): stands in for the window app, whose
    /// stderr goes nowhere, dying the way std's fatal runtime errors do: a message on stderr, then an abort.
    #[test]
    #[ignore = "child process of abort_message_reaches_the_next_start"]
    fn abort_child() {
        let Some(dir) = std::env::var_os("BENCH_RUNNER_CRASH_DIR") else { return };
        let dir = PathBuf::from(dir);
        install(&dir, dir.join("bench-runner.log"), true);
        assert!(stderr_redirected());
        let _ = writeln!(std::io::stderr(), "fatal runtime error: simulated abort for runner-agent-015");
        std::process::abort();
    }

    #[test]
    fn abort_message_reaches_the_next_start() {
        let dir = temp_dir("crash-abort");
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["crash::tests::abort_child", "--exact", "--ignored", "--nocapture"])
            .env("BENCH_RUNNER_CRASH_DIR", &dir)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(!status.success(), "the child was supposed to abort");
        if cfg!(windows) {
            let text = read_previous(&dir.join(STDERR_LOG)).expect("the abort left nothing behind");
            assert!(text.contains("simulated abort for runner-agent-015"), "{text}");
            assert!(!text.contains(&format!("bench-runner {} stderr", crate::update::VERSION)), "the header is not news: {text}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn panic_hook_writes_the_panic_to_the_agent_log() {
        let dir = temp_dir("crash-panic");
        let log = dir.join("bench-runner.log");
        install(&dir, log.clone(), false);
        let joined = std::thread::Builder::new()
            .name("relay".into())
            .spawn(|| panic!("simulated panic for runner-agent-015"))
            .unwrap()
            .join();
        assert!(joined.is_err());
        let text = std::fs::read_to_string(&log).unwrap();
        assert!(text.contains("PANIC in thread 'relay': "), "{text}");
        assert!(text.contains("simulated panic for runner-agent-015"), "{text}");
        assert!(text.contains("crash.rs"), "no location: {text}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
