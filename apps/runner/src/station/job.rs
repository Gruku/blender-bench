// User intent: one place that runs a script for the station -- hidden window, output streamed line by line into the
// station log, a time cap, killable on quit -- so the runner-tools installer and "Publish to runners" share the same
// supervision instead of each growing its own process plumbing.
use crate::agent::Shared;
use std::{path::PathBuf, process::Stdio, sync::Mutex, time::Duration};
use tokio::io::{AsyncBufReadExt, BufReader};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

/// What to run. Production: Windows PowerShell on a script from the checkout; tests: a fake program.
#[derive(Debug, Clone, PartialEq)]
pub struct JobSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// Environment variables the child must not inherit. Windows PowerShell 5.1 started from a PowerShell 7
    /// parent inherits its PSModulePath and then cannot find its own utility cmdlets (Get-FileHash).
    pub env_remove: Vec<String>,
    /// Run below normal priority (a cargo build must not make the PC sluggish while the user works).
    pub low_priority: bool,
}

#[derive(Debug)]
pub enum JobEnd {
    Exited(std::process::ExitStatus),
    TimedOut(Duration),
    SpawnFailed(String),
    WaitFailed(String),
}

/// Runs the job to its end. Every non-empty output line (stdout and stderr) goes to the station log as
/// "  <prefix>: <line>" and to `on_line`. `pid` holds the child's pid while it runs, for a kill on quit.
pub async fn run_streaming(spec: &JobSpec, log: &Shared, prefix: &str, timeout: Duration, pid: &Mutex<Option<u32>>, mut on_line: impl FnMut(&str)) -> JobEnd {
    let mut cmd = tokio::process::Command::new(&spec.program);
    crate::env_path::apply_tokio(&mut cmd);
    cmd.args(&spec.args).current_dir(&spec.cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    for key in &spec.env_remove {
        cmd.env_remove(key);
    }
    #[cfg(windows)]
    cmd.creation_flags(if spec.low_priority { CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS } else { CREATE_NO_WINDOW });
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return JobEnd::SpawnFailed(format!("{}: {e}", spec.program.display())),
    };
    *pid.lock().unwrap() = child.id();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    if let Some(s) = child.stdout.take() {
        tokio::spawn(forward(s, tx.clone()));
    }
    if let Some(s) = child.stderr.take() {
        tokio::spawn(forward(s, tx.clone()));
    }
    drop(tx);
    let deadline = tokio::time::Instant::now() + timeout;
    let end = loop {
        tokio::select! {
            line = rx.recv() => match line {
                Some(line) => {
                    on_line(&line);
                    log.log(format!("  {prefix}: {line}"));
                }
                None => break match child.wait().await {
                    Ok(s) => JobEnd::Exited(s),
                    Err(e) => JobEnd::WaitFailed(e.to_string()),
                },
            },
            _ = tokio::time::sleep_until(deadline) => {
                if let Some(id) = child.id() {
                    crate::agent::kill_tree(id);
                }
                let _ = child.wait().await;
                break JobEnd::TimedOut(timeout);
            }
        }
    };
    *pid.lock().unwrap() = None;
    end
}

async fn forward(stream: impl tokio::io::AsyncRead + Unpin, tx: tokio::sync::mpsc::UnboundedSender<String>) {
    let mut lines = BufReader::new(stream).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if !line.trim().is_empty() && tx.send(line).is_err() {
            break;
        }
    }
}

/// Kills the job's process tree if it is running.
pub fn kill(pid: &Mutex<Option<u32>>) {
    if let Some(id) = pid.lock().unwrap().take() {
        crate::agent::kill_tree(id);
    }
}
