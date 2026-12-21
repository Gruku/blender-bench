// User intent: one exe, double-click to open the runner window; `hub` mode for the VPS; `station` for the dev PC's
// own stack; `update`, `make-release` and `publish-package` for shipping new versions (publish-package ships code
// without a new exe).
// No console window when double-clicked; subcommands reattach to the calling terminal.
#![cfg_attr(windows, windows_subsystem = "windows")]
use anyhow::{Context, Result};
use bench_runner::{agent::AgentConfig, hub::HubConfig, update};
use clap::{Parser, Subcommand};
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Parser)]
#[command(name = "bench-runner", version, about = "Blender-Bench runner agent and hub")]
struct Cli {
    #[command(subcommand)]
    cmd: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run as a runner without the window (prompts in the terminal on first run).
    Agent {
        #[arg(long)]
        config: Option<PathBuf>,
    },
    /// Run the hub (VPS side).
    Hub {
        #[arg(long, default_value = "hub.toml")]
        config: PathBuf,
    },
    /// Check the hub for a newer agent and install it.
    Update {
        #[arg(long)]
        config: Option<PathBuf>,
    },
    /// Copy a built exe into an updates folder and write latest.json.
    MakeRelease {
        exe: PathBuf,
        updates_dir: PathBuf,
        /// Runner package zip (scripts/build-runner-archive.ps1) to ship with this release.
        #[arg(long)]
        package: Option<PathBuf>,
    },
    /// Copy a runner package zip into an updates folder and point the existing latest.json's package fields at it
    /// (exe fields untouched): runners on the current exe pick it up as a package-only update.
    PublishPackage { zip: PathBuf, updates_dir: PathBuf },
    /// Print a random token for hub.toml.
    GenToken,
    /// The dev PC's station: keeps the local console and a production build of the site running, with a window.
    Station {
        /// Default: ~/.blender-bench/station.toml (created on first start).
        #[arg(long)]
        config: Option<PathBuf>,
        /// Start minimized (Start with Windows uses this).
        #[arg(long)]
        minimized: bool,
        /// No window: run the services in this terminal until Ctrl+C.
        #[arg(long)]
        no_window: bool,
        /// Ask the running station to rebuild the site now, then exit.
        #[arg(long)]
        rebuild: bool,
        /// Ask the running station to update itself from the checkout (build, install, restart into it), then exit.
        #[arg(long)]
        update: bool,
    },
    /// Install this exe as the station's exe at <to> (the old one moves aside, so it works while the station runs) and
    /// record which checkout it was built from. Used by scripts/install-station.ps1.
    StationInstall {
        /// The exe to replace, e.g. %LOCALAPPDATA%\BlenderBench\station\bench-runner.exe
        #[arg(long)]
        to: PathBuf,
        /// The checkout this exe was built from.
        #[arg(long)]
        checkout: PathBuf,
    },
    /// Watches a station that was just updated and puts the previous exe back if the new one does not come up
    /// (started by the station itself, from the old exe).
    #[command(hide = true)]
    StationGuard {
        #[arg(long)]
        exe: PathBuf,
        #[arg(long)]
        old: PathBuf,
        #[arg(long)]
        ok: PathBuf,
        #[arg(long)]
        state_dir: PathBuf,
        /// The station's arguments, for restarting the old one.
        #[arg(last = true)]
        args: Vec<String>,
    },
}

fn default_agent_config() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("bench-runner.toml")))
        .unwrap_or_else(|| "bench-runner.toml".into())
}

fn ask(prompt: &str, default: &str) -> Result<String> {
    if default.is_empty() {
        print!("{prompt}: ");
    } else {
        print!("{prompt} [{default}]: ");
    }
    std::io::stdout().flush()?;
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    let line = line.trim();
    Ok(if line.is_empty() { default.to_owned() } else { line.to_owned() })
}

fn load_or_create_agent_config(path: &Path) -> Result<AgentConfig> {
    if path.exists() {
        let text = std::fs::read_to_string(path)?;
        return toml::from_str(&text).with_context(|| format!("reading {}", path.display()));
    }
    println!("First run: no {} yet.", path.display());
    let hub_url = ask("Hub URL", "https://runner.example.invalid/hub")?;
    let runner_token = ask("Runner token (from hub.toml)", "")?;
    let here = path.parent().map(|d| d.display().to_string()).unwrap_or_default();
    let dir = ask("Runner package folder (blank = console is started some other way)", &here)?;
    let runner_dir = (!dir.is_empty() && Path::new(&dir).join("setup-and-start-runner.ps1").exists()).then(|| dir.into());
    let cfg = AgentConfig {
        hub_url,
        runner_token,
        console_url: bench_runner::agent::default_console_url(),
        console_token: None,
        runner_dir,
        auto_update: true,
    };
    std::fs::write(path, toml::to_string_pretty(&cfg)?)?;
    println!("Saved {}", path.display());
    Ok(cfg)
}

fn main() -> Result<()> {
    #[cfg(windows)]
    if std::env::args_os().len() > 1 {
        // SAFETY: plain Win32 call; failing just means there is no parent console to print to.
        unsafe { windows_sys::Win32::System::Console::AttachConsole(windows_sys::Win32::System::Console::ATTACH_PARENT_PROCESS) };
    }
    let cli = Cli::parse();
    #[cfg(windows)]
    if cli.cmd.is_none() {
        return bench_runner::gui::run(default_agent_config());
    }
    #[cfg(windows)]
    if let Some(Cmd::Station { rebuild: true, .. }) = &cli.cmd {
        return bench_runner::station_gui::ask_instance("rebuild", "rebuild");
    }
    #[cfg(windows)]
    if let Some(Cmd::Station { update: true, .. }) = &cli.cmd {
        return bench_runner::station_gui::ask_instance("update", "update");
    }
    #[cfg(windows)]
    if let Some(Cmd::Station { config, minimized, no_window: false, .. }) = &cli.cmd {
        let path = config.clone().unwrap_or_else(bench_runner::station::default_config_path);
        return bench_runner::station_gui::run(path, *minimized);
    }
    tokio::runtime::Runtime::new()?.block_on(cli_main(cli.cmd.unwrap_or(Cmd::Agent { config: None })))
}

async fn cli_main(cmd: Cmd) -> Result<()> {
    match cmd {
        Cmd::Agent { config } => {
            let cfg = load_or_create_agent_config(&config.unwrap_or_else(default_agent_config))?;
            bench_runner::agent::run(cfg, bench_runner::agent::Shared::new()).await
        }
        Cmd::Hub { config } => {
            let text = std::fs::read_to_string(&config).with_context(|| format!("reading {}", config.display()))?;
            let cfg: HubConfig = toml::from_str(&text)?;
            bench_runner::hub::serve(cfg).await
        }
        Cmd::Update { config } => {
            let cfg = load_or_create_agent_config(&config.unwrap_or_else(default_agent_config))?;
            let http = reqwest::Client::new();
            let Some(m) = update::latest(&http, &cfg.hub_url, &cfg.runner_token).await? else {
                println!("the hub publishes no update");
                return Ok(());
            };
            let installed = cfg.runner_dir.as_deref().and_then(update::installed_revision);
            // A manual update is the operator's call, so it doesn't wait for the queue.
            match update::decide(&m, update::VERSION, installed.as_deref(), cfg.runner_dir.is_some(), true) {
                update::Decision::Apply(update::Update::Full) => {
                    let shared = bench_runner::agent::Shared::new();
                    if m.package.is_some() && cfg.runner_dir.is_some() {
                        shared.stop_console_port(&cfg).await;
                    }
                    update::apply(&http, &cfg.hub_url, &cfg.runner_token, &m, cfg.runner_dir.as_deref()).await?;
                    println!("installed {}; restart bench-runner to use it", m.version);
                }
                update::Decision::Apply(update::Update::PackageOnly) => {
                    let dir = cfg.runner_dir.as_deref().context("no runner_dir")?;
                    bench_runner::agent::Shared::new().stop_console_port(&cfg).await;
                    update::apply_package(&http, &cfg.hub_url, &cfg.runner_token, &m, dir).await?;
                    println!("installed runner package {}; the agent restarts the console", m.package_revision.unwrap_or_default());
                }
                _ => println!("bench-runner {} is up to date", update::VERSION),
            }
            Ok(())
        }
        Cmd::MakeRelease { exe, updates_dir, package } => {
            let m = update::make_release(&exe, &updates_dir, package.as_deref())?;
            println!("{} -> {} (sha256 {})", m.version, updates_dir.join(&m.file).display(), m.sha256);
            if let (Some(p), Some(rev)) = (&m.package, &m.package_revision) {
                println!("package {} -> {}", rev, updates_dir.join(p).display());
            }
            Ok(())
        }
        Cmd::PublishPackage { zip, updates_dir } => {
            let m = update::publish_package(&zip, &updates_dir)?;
            println!(
                "package {} -> {} (sha256 {}); exe stays {}",
                m.package_revision.as_deref().unwrap_or_default(),
                updates_dir.join(m.package.as_deref().unwrap_or_default()).display(),
                m.package_sha256.as_deref().unwrap_or_default(),
                m.version
            );
            Ok(())
        }
        Cmd::GenToken => {
            println!("{}", hex::encode(rand::random::<[u8; 32]>()));
            Ok(())
        }
        Cmd::Station { rebuild: true, .. } | Cmd::Station { update: true, .. } => anyhow::bail!("--rebuild and --update talk to the station window, which runs on Windows only"),
        Cmd::StationInstall { to, checkout } => {
            use bench_runner::station::self_update;
            let mut info = self_update::checkout_info(&checkout).unwrap_or_default();
            info.version = update::VERSION.to_owned();
            info.built_at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
            self_update::install_exe(&std::env::current_exe()?, &to, &info)?;
            println!("installed bench-runner {} (apps/runner at {}) -> {}", info.version, info.source_rev.as_deref().unwrap_or("unknown"), to.display());
            Ok(())
        }
        Cmd::StationGuard { exe, old, ok, state_dir, args } => {
            std::process::exit(bench_runner::station::self_update::run_guard(&exe, &old, &ok, &state_dir, &args));
        }
        Cmd::Station { config, .. } => {
            use bench_runner::instance;
            use bench_runner::station::{self, StationConfig};
            let path = config.unwrap_or_else(station::default_config_path);
            let cfg = match station::load_config(&path) {
                Some(cfg) => cfg,
                None => {
                    let checkout = station::find_checkout().context("no Blender-Bench checkout found; write the config with checkout = ...")?;
                    let cfg = StationConfig::for_checkout(checkout);
                    station::save_config(&path, &cfg).map_err(anyhow::Error::msg)?;
                    println!("Saved {}", path.display());
                    cfg
                }
            };
            cfg.check().map_err(anyhow::Error::msg)?;
            // One station per machine, window or not: a second one would adopt the first one's console and site,
            // and its Ctrl+C would stop them.
            let instance = match instance::claim(&instance::station_name()) {
                instance::Claim::Held(instance) => instance,
                instance::Claim::Taken => anyhow::bail!("a station is already running on this PC"),
                instance::Claim::Failed(e) => return Err(anyhow::Error::new(e).context("could not take the station's single-instance pipe")),
            };
            let st = station::Station::start(cfg, path);
            {
                let st = st.clone();
                instance.listen(move |word| st.on_command(word));
            }
            tokio::signal::ctrl_c().await?;
            st.quit();
            Ok(())
        }
    }
}
