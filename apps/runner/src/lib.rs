// User intent: shared library behind the bench-runner exe so the hub/agent relay can be tested end to end.
pub mod agent;
pub mod crash;
pub mod env_path;
#[cfg(windows)]
pub mod gui;
pub mod hub;
pub mod instance;
pub mod progress;
pub mod proto;
pub mod station;
#[cfg(windows)]
pub mod runner_view;
#[cfg(windows)]
pub mod station_gui;
#[cfg(windows)]
pub mod ui;
pub mod update;
