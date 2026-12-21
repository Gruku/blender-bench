use std::{
    io::{self, Write},
    sync::mpsc,
    time::{Duration, Instant},
};

pub const RUNNER: &str = "blender-bench-runner";
pub const STATION: &str = "blender-bench-station";
/// Test seam (like BENCH_RUNNER_UV): another name, so a scratch station never meets the live one.
pub const STATION_ENV: &str = "BENCH_STATION_INSTANCE";
const RELAUNCH_TRIES: u32 = 40;
const RETRY_EVERY: Duration = Duration::from_millis(250);
const CLIENT_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_WORD_BYTES: u64 = 256;

pub fn station_name() -> String {
    std::env::var(STATION_ENV).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()).unwrap_or_else(|| STATION.to_owned())
}

pub enum Claim {
    Held(Instance),
    Taken,
    Failed(io::Error),
}

pub struct Instance {
    words: mpsc::Receiver<String>,
    _release: tokio::sync::oneshot::Sender<()>,
}

impl Instance {
    pub fn listen(self, on_word: impl Fn(&str) + Send + 'static) {
        std::thread::spawn(move || {
            let held = self;
            while let Ok(word) = held.words.recv() {
                on_word(&word);
            }
        });
    }
}

pub fn claim(name: &str) -> Claim {
    let relaunched = std::env::var_os(crate::update::RELAUNCH_ENV).is_some();
    claim_within(name, if relaunched { RELAUNCH_TRIES } else { 1 })
}

fn claim_within(name: &str, tries: u32) -> Claim {
    let mut tried = 1;
    loop {
        match pipe::hold(name) {
            Ok(instance) => return Claim::Held(instance),
            Err(_) if tried < tries => {
                tried += 1;
                std::thread::sleep(RETRY_EVERY);
            }
            Err(_) if is_up(name) => return Claim::Taken,
            Err(e) => return Claim::Failed(e),
        }
    }
}

pub fn send(name: &str, word: &str) -> bool {
    connect(name).and_then(|mut client| client.write_all(word.as_bytes())).is_ok()
}

pub fn is_up(name: &str) -> bool {
    match open_client(name) {
        Ok(_) => true,
        Err(e) => is_busy(&e),
    }
}

fn path(name: &str) -> String {
    format!(r"\\.\pipe\{name}")
}

fn open_client(name: &str) -> io::Result<std::fs::File> {
    std::fs::OpenOptions::new().write(true).open(path(name))
}

fn is_busy(e: &io::Error) -> bool {
    const ERROR_PIPE_BUSY: i32 = 231;
    cfg!(windows) && e.raw_os_error() == Some(ERROR_PIPE_BUSY)
}

fn connect(name: &str) -> io::Result<std::fs::File> {
    let started = Instant::now();
    loop {
        match open_client(name) {
            Err(e) if is_busy(&e) && started.elapsed() < CLIENT_TIMEOUT => std::thread::sleep(Duration::from_millis(20)),
            other => return other,
        }
    }
}

#[cfg(windows)]
mod pipe {
    use super::*;
    use tokio::{
        io::AsyncReadExt,
        net::windows::named_pipe::{NamedPipeServer, ServerOptions},
        sync::oneshot,
    };

    fn create(name: &str, first: bool) -> io::Result<NamedPipeServer> {
        ServerOptions::new().access_outbound(false).first_pipe_instance(first).create(path(name))
    }

    pub fn hold(name: &str) -> io::Result<Instance> {
        let (words_tx, words) = mpsc::channel();
        let (release, released) = oneshot::channel();
        let (ready_tx, ready) = mpsc::channel();
        let name = name.to_owned();
        std::thread::spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
                Ok(runtime) => runtime,
                Err(e) => return drop(ready_tx.send(Err(e))),
            };
            runtime.block_on(async {
                match create(&name, true) {
                    Err(e) => drop(ready_tx.send(Err(e))),
                    Ok(first) => {
                        let _ = ready_tx.send(Ok(()));
                        tokio::select! {
                            _ = released => {}
                            _ = serve(&name, first, words_tx) => {}
                        }
                    }
                }
            });
        });
        ready.recv().map_err(io::Error::other)??;
        Ok(Instance { words, _release: release })
    }

    async fn serve(name: &str, mut waiting: NamedPipeServer, words: mpsc::Sender<String>) {
        loop {
            if waiting.connect().await.is_err() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            // The next pipe exists before this one closes, so the name is never free while the app runs.
            let next = loop {
                match create(name, false) {
                    Ok(next) => break next,
                    Err(_) => tokio::time::sleep(RETRY_EVERY).await,
                }
            };
            let client = std::mem::replace(&mut waiting, next);
            let mut bytes = Vec::new();
            let _ = tokio::time::timeout(CLIENT_TIMEOUT, client.take(MAX_WORD_BYTES).read_to_end(&mut bytes)).await;
            let word = String::from_utf8_lossy(&bytes).trim().to_owned();
            if !word.is_empty() && words.send(word).is_err() {
                return;
            }
        }
    }
}

#[cfg(not(windows))]
mod pipe {
    use super::*;

    pub fn hold(_name: &str) -> io::Result<Instance> {
        Err(io::Error::new(io::ErrorKind::Unsupported, "the runner and station windows run on Windows only"))
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn unique(tag: &str) -> String {
        format!("blender-bench-test-{tag}-{}", std::process::id())
    }

    fn held(name: &str) -> Instance {
        match claim_within(name, RELAUNCH_TRIES) {
            Claim::Held(instance) => instance,
            Claim::Taken => panic!("{name} is taken"),
            Claim::Failed(e) => panic!("{name}: {e}"),
        }
    }

    #[test]
    fn a_second_claim_is_taken_until_the_first_lets_go() {
        let name = unique("claim");
        assert!(!is_up(&name) && !send(&name, "show"));
        let first = held(&name);
        assert!(is_up(&name));
        assert!(matches!(claim_within(&name, 1), Claim::Taken));
        drop(first);
        drop(held(&name));
    }

    #[test]
    fn every_word_arrives_even_in_a_burst_and_an_empty_probe_is_silent() {
        let name = unique("words");
        let (tx, rx) = mpsc::channel();
        held(&name).listen(move |word| tx.send(word.to_owned()).unwrap());
        let sent: Vec<String> = (0..50).map(|i| format!("runner-start r{i}")).collect();
        for word in &sent {
            assert!(is_up(&name));
            assert!(send(&name, word), "{word}");
        }
        let got: Vec<String> = sent.iter().map(|_| rx.recv_timeout(Duration::from_secs(10)).unwrap()).collect();
        assert_eq!(got, sent);
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
        assert!(matches!(claim_within(&name, 1), Claim::Taken), "a listening instance still holds its name");
    }

    #[test]
    fn a_name_windows_refuses_is_a_failure_not_another_instance() {
        assert!(matches!(claim_within(&"x".repeat(300), 1), Claim::Failed(_)));
    }

    #[tokio::test]
    async fn claiming_works_inside_a_runtime() {
        drop(held(&unique("async")));
    }
}
