// User intent: runners update themselves from the hub, so I never copy files to them by hand again.
// The exe updates only when its version bumps; the runner package (harness, console, tasks) follows the git revision.
use crate::proto;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Set on a process started by relaunch(), so it waits for the old one to release the single-instance lock.
pub const RELAUNCH_ENV: &str = "BENCH_RUNNER_RELAUNCH";
/// The running exe can't be overwritten in place, so a package-only update leaves it out.
const EXE_NAME: &str = "bench-runner.exe";
/// Written into the runner folder by every package (scripts/build-runner-archive.ps1).
const PACKAGE_MANIFEST: &str = "manifest.json";

/// The hub's latest.json. Agents 0.1.x ignore fields they don't know (serde's default), so adding fields is safe.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub version: String,
    /// File name under the hub's /updates/.
    pub file: String,
    pub sha256: String,
    /// Optional runner package zip (console, harness, tasks, scripts) extracted over the runner folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_sha256: Option<String>,
    /// Git revision the package was built from (its manifest.json `source_revision`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_revision: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Update {
    /// Newer exe: swap it, extract the package, relaunch.
    Full,
    /// Same exe, different package revision: extract the package only.
    PackageOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    None,
    Apply(Update),
    /// An update is due but evals are running or queued; never interrupt them.
    WaitForIdle(Update),
}

/// What to do with the hub's manifest, given this exe's version, the installed package revision
/// (`<runner_dir>/manifest.json`), whether a runner folder is configured, and whether the queue is idle.
pub fn decide(m: &Manifest, current_version: &str, installed_rev: Option<&str>, has_runner_dir: bool, idle: bool) -> Decision {
    let update = if proto::version_newer(&m.version, current_version) {
        Update::Full
    } else {
        let package_ready = m.package.is_some() && m.package_sha256.is_some() && has_runner_dir;
        match &m.package_revision {
            Some(rev) if package_ready && !installed_rev.is_some_and(|i| i.trim().eq_ignore_ascii_case(rev.trim())) => {
                Update::PackageOnly
            }
            _ => return Decision::None,
        }
    };
    if idle {
        Decision::Apply(update)
    } else {
        Decision::WaitForIdle(update)
    }
}

/// `source_revision` of the package extracted in `runner_dir`, if any.
pub fn installed_revision(runner_dir: &Path) -> Option<String> {
    let json: serde_json::Value = serde_json::from_slice(&std::fs::read(runner_dir.join(PACKAGE_MANIFEST)).ok()?).ok()?;
    Some(json.get("source_revision")?.as_str()?.trim().to_owned())
}

async fn fetch_verified(client: &reqwest::Client, hub_url: &str, token: &str, file: &str, sha256: &str) -> Result<Vec<u8>> {
    let bytes = client
        .get(format!("{}/updates/{}", http_base(hub_url), file))
        .bearer_auth(token)
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    let got = hex::encode(Sha256::digest(&bytes));
    if !got.eq_ignore_ascii_case(sha256) {
        bail!("sha256 mismatch for {file}: expected {sha256}, got {got}");
    }
    Ok(bytes.to_vec())
}

fn http_base(hub_url: &str) -> String {
    hub_url.trim_end_matches('/').replacen("wss://", "https://", 1).replacen("ws://", "http://", 1)
}

/// The hub's latest.json, or None when the hub publishes none.
pub async fn latest(client: &reqwest::Client, hub_url: &str, token: &str) -> Result<Option<Manifest>> {
    let resp = client
        .get(format!("{}/updates/latest.json", http_base(hub_url)))
        .bearer_auth(token)
        .send()
        .await?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    Ok(Some(resp.error_for_status()?.json().await?))
}

/// Puts `new` in place of `exe` while `exe` may be running: Windows allows renaming a running exe, not overwriting
/// it, so the old one moves aside to `<exe>.old` (cleaned up by the next start, see `cleanup_old`) and `new` (on the
/// same volume) is renamed into its place. A failure puts the old one back. Shared by the runner's hub update and the
/// station's self-update.
pub fn swap_exe(new: &Path, exe: &Path) -> Result<()> {
    let old = exe.with_extension("old");
    if old.exists() {
        std::fs::remove_file(&old).with_context(|| format!("removing {} (still in use by an earlier update?)", old.display()))?;
    }
    let had_exe = exe.exists();
    if had_exe {
        std::fs::rename(exe, &old).context("moving current exe aside")?;
    }
    if let Err(e) = std::fs::rename(new, exe) {
        if had_exe {
            let _ = std::fs::rename(&old, exe);
        }
        return Err(e).context("installing new exe");
    }
    Ok(())
}

/// Undoes `swap_exe`: the exe now in place moves to `<exe>.bad` and `<exe>.old` comes back. False when there is no
/// `.old` to restore.
pub fn rollback_swap(exe: &Path) -> Result<bool> {
    let old = exe.with_extension("old");
    if !old.exists() {
        return Ok(false);
    }
    let bad = exe.with_extension("bad");
    let _ = std::fs::remove_file(&bad);
    if exe.exists() {
        std::fs::rename(exe, &bad).context("moving the failed exe aside")?;
    }
    std::fs::rename(&old, exe).context("restoring the previous exe")?;
    Ok(true)
}

/// Downloads and verifies everything first, then swaps in the new exe and (when the release has one and a
/// runner folder is set) extracts the runner package over that folder; `.runner/` state isn't in the package,
/// so tokens, keys and Python envs survive. The running process keeps going; relaunch to use it.
pub async fn apply(
    client: &reqwest::Client,
    hub_url: &str,
    token: &str,
    manifest: &Manifest,
    runner_dir: Option<&Path>,
) -> Result<PathBuf> {
    let bytes = fetch_verified(client, hub_url, token, &manifest.file, &manifest.sha256).await?;
    let package = match (&manifest.package, &manifest.package_sha256, runner_dir) {
        (Some(file), Some(sha), Some(_)) => Some(fetch_verified(client, hub_url, token, file, sha).await?),
        _ => None,
    };
    let exe = std::env::current_exe()?;
    let new = exe.with_extension("new");
    let old = exe.with_extension("old");
    std::fs::write(&new, &bytes)?;
    swap_exe(&new, &exe)?;
    // The package may contain bench-runner.exe; extracting after the swap overwrites the
    // (not running) new exe with the same bytes. On failure, put the old exe back so the
    // version number never claims a package that didn't land.
    if let (Some(zip), Some(dir)) = (package, runner_dir) {
        if let Err(e) = extract_package(&zip, dir, &[]) {
            let _ = std::fs::remove_file(&exe);
            let _ = std::fs::rename(&old, &exe);
            return Err(e).context("extracting runner package (exe rolled back)");
        }
    }
    Ok(exe)
}

/// Package-only update: verifies and extracts the manifest's package over `runner_dir`, leaving the running exe
/// alone. The caller stops the console first and restarts it after.
pub async fn apply_package(client: &reqwest::Client, hub_url: &str, token: &str, manifest: &Manifest, runner_dir: &Path) -> Result<()> {
    let (Some(file), Some(sha)) = (&manifest.package, &manifest.package_sha256) else {
        bail!("latest.json has no package");
    };
    let zip = fetch_verified(client, hub_url, token, file, sha).await?;
    extract_package(&zip, runner_dir, &[EXE_NAME])
}

/// System32 tar.exe (bsdtar, Windows 10+): reads zip and overwrites in place; no PowerShell module quirks.
fn tar() -> std::process::Command {
    let path = std::env::var_os("SystemRoot")
        .map(|r| PathBuf::from(r).join("System32").join("tar.exe"))
        .filter(|p| p.exists())
        .unwrap_or_else(|| PathBuf::from("tar"));
    #[allow(unused_mut)]
    let mut cmd = std::process::Command::new(path);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
    cmd
}

/// `exclude` are bsdtar patterns (they match the name in any folder). If extraction fails part way, the
/// installed manifest.json is removed so the revision no longer matches and the next check retries.
fn extract_package(zip: &[u8], dir: &Path, exclude: &[&str]) -> Result<()> {
    let tmp = std::env::temp_dir().join(format!("bench-runner-package-{}.zip", std::process::id()));
    std::fs::write(&tmp, zip)?;
    let mut cmd = tar();
    cmd.arg("-xf").arg(&tmp).arg("-C").arg(dir);
    for pattern in exclude {
        cmd.arg("--exclude").arg(pattern);
    }
    let out = cmd.output();
    let _ = std::fs::remove_file(&tmp);
    let out = out?;
    if !out.status.success() {
        let _ = std::fs::remove_file(dir.join(PACKAGE_MANIFEST));
        bail!("tar failed: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}

/// Starts the freshly installed exe with the same arguments; the caller exits.
pub fn relaunch() -> Result<()> {
    let exe = std::env::current_exe()?;
    let mut cmd = std::process::Command::new(exe);
    cmd.args(std::env::args().skip(1)).env(RELAUNCH_ENV, "1");
    if crate::crash::is_window_app() {
        // The window app's own stderr is its stderr log; the new process opens its own rather than inheriting
        // this one's (which would never be emptied again).
        cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    }
    cmd.spawn()?;
    Ok(())
}

pub fn cleanup_old() {
    if let Ok(exe) = std::env::current_exe() {
        let _ = std::fs::remove_file(exe.with_extension("old"));
    }
}

/// `source_revision` from a package zip's manifest.json.
pub fn package_revision(zip: &Path) -> Result<String> {
    let out = tar().arg("-xOf").arg(zip).arg(PACKAGE_MANIFEST).output().context("running tar")?;
    if !out.status.success() {
        bail!("{} has no {PACKAGE_MANIFEST}: {}", zip.display(), String::from_utf8_lossy(&out.stderr).trim());
    }
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).context("parsing package manifest.json")?;
    let rev = json.get("source_revision").and_then(|v| v.as_str()).unwrap_or("").trim().to_owned();
    if rev.is_empty() || rev == "unknown" {
        bail!("package manifest.json has no source_revision; build it from a git checkout");
    }
    Ok(rev)
}

/// Copies a package zip into `updates_dir` as blender-bench-runner-<rev12>.zip; returns (file, sha256, revision).
fn stage_package(zip: &Path, updates_dir: &Path) -> Result<(String, String, String)> {
    let rev = package_revision(zip)?;
    let bytes = std::fs::read(zip).context("reading runner package")?;
    let short: String = rev.chars().take(12).collect();
    let name = format!("blender-bench-runner-{short}.zip");
    std::fs::create_dir_all(updates_dir)?;
    std::fs::write(updates_dir.join(&name), &bytes)?;
    Ok((name, hex::encode(Sha256::digest(&bytes)), rev))
}

/// Copies a built exe into the hub's updates folder and writes latest.json for it.
pub fn make_release(exe: &Path, updates_dir: &Path, package: Option<&Path>) -> Result<Manifest> {
    let out = std::process::Command::new(exe).arg("--version").output().context("running exe --version")?;
    let version = String::from_utf8_lossy(&out.stdout)
        .split_whitespace()
        .last()
        .context("exe printed no version")?
        .to_owned();
    let bytes = std::fs::read(exe)?;
    let file = format!("bench-runner-{version}.exe");
    std::fs::create_dir_all(updates_dir)?;
    std::fs::write(updates_dir.join(&file), &bytes)?;
    let (package, package_sha256, package_revision) = match package {
        Some(zip) => {
            let (name, sha, rev) = stage_package(zip, updates_dir)?;
            (Some(name), Some(sha), Some(rev))
        }
        None => (None, None, None),
    };
    let manifest = Manifest { version, file, sha256: hex::encode(Sha256::digest(&bytes)), package, package_sha256, package_revision };
    std::fs::write(updates_dir.join("latest.json"), serde_json::to_string_pretty(&manifest)?)?;
    Ok(manifest)
}

/// Ships a new runner package without a new exe: stages the zip and rewrites only the package fields of the
/// existing latest.json, so agents on the current exe version apply it as a package-only update.
pub fn publish_package(zip: &Path, updates_dir: &Path) -> Result<Manifest> {
    let latest = updates_dir.join("latest.json");
    let text = std::fs::read_to_string(&latest)
        .with_context(|| format!("{} not found; publish a full release first (make-release --package)", latest.display()))?;
    let mut manifest: Manifest = serde_json::from_str(&text).context("parsing latest.json")?;
    let (name, sha, rev) = stage_package(zip, updates_dir)?;
    manifest.package = Some(name);
    manifest.package_sha256 = Some(sha);
    manifest.package_revision = Some(rev);
    std::fs::write(&latest, serde_json::to_string_pretty(&manifest)?)?;
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(version: &str, rev: Option<&str>) -> Manifest {
        Manifest {
            version: version.into(),
            file: format!("bench-runner-{version}.exe"),
            sha256: "00".into(),
            package: rev.map(|r| format!("blender-bench-runner-{r}.zip")),
            package_sha256: rev.map(|_| "11".into()),
            package_revision: rev.map(str::to_owned),
        }
    }

    #[test]
    fn latest_json_with_and_without_package_revision() {
        let old: Manifest = serde_json::from_str(r#"{"version":"0.1.1","file":"a.exe","sha256":"00"}"#).unwrap();
        assert!(old.package_revision.is_none() && old.package.is_none());
        let new: Manifest = serde_json::from_str(
            r#"{"version":"0.2.0","file":"a.exe","sha256":"00","package":"p.zip","package_sha256":"11","package_revision":"abc"}"#,
        )
        .unwrap();
        assert_eq!(new.package_revision.as_deref(), Some("abc"));
        // The 0.1.1 agent's Manifest has no package_revision; serde ignores unknown fields (no deny_unknown_fields).
        #[derive(Deserialize)]
        #[allow(dead_code)]
        struct OldManifest {
            version: String,
            file: String,
            sha256: String,
            #[serde(default)]
            package: Option<String>,
            #[serde(default)]
            package_sha256: Option<String>,
        }
        let parsed: OldManifest = serde_json::from_str(&serde_json::to_string(&new).unwrap()).unwrap();
        assert_eq!(parsed.version, "0.2.0");
        // An absent revision isn't written as null.
        assert!(!serde_json::to_string(&old).unwrap().contains("package_revision"));
    }

    #[test]
    fn decide_full_package_none_and_idle_gate() {
        // Newer exe wins regardless of package.
        assert_eq!(decide(&manifest("0.3.0", Some("abc")), "0.2.0", Some("abc"), true, true), Decision::Apply(Update::Full));
        assert_eq!(decide(&manifest("0.3.0", None), "0.2.0", None, false, true), Decision::Apply(Update::Full));
        // Same exe, different revision -> package only; no installed manifest counts as different.
        assert_eq!(decide(&manifest("0.2.0", Some("def")), "0.2.0", Some("abc"), true, true), Decision::Apply(Update::PackageOnly));
        assert_eq!(decide(&manifest("0.2.0", Some("def")), "0.2.0", None, true, true), Decision::Apply(Update::PackageOnly));
        // Same revision (case/whitespace-insensitive) -> nothing.
        assert_eq!(decide(&manifest("0.2.0", Some("ABC")), "0.2.0", Some("abc\n"), true, true), Decision::None);
        // No runner folder, or no revision published -> nothing.
        assert_eq!(decide(&manifest("0.2.0", Some("def")), "0.2.0", Some("abc"), false, true), Decision::None);
        assert_eq!(decide(&manifest("0.2.0", None), "0.2.0", Some("abc"), true, true), Decision::None);
        // An older hub exe is never a full update.
        assert_eq!(decide(&manifest("0.1.0", Some("abc")), "0.2.0", Some("abc"), true, true), Decision::None);
        // A busy queue defers either kind, and nothing stays nothing.
        assert_eq!(decide(&manifest("0.3.0", None), "0.2.0", None, true, false), Decision::WaitForIdle(Update::Full));
        assert_eq!(
            decide(&manifest("0.2.0", Some("def")), "0.2.0", Some("abc"), true, false),
            Decision::WaitForIdle(Update::PackageOnly)
        );
        assert_eq!(decide(&manifest("0.2.0", Some("abc")), "0.2.0", Some("abc"), true, false), Decision::None);
    }

    /// A zip shaped like build-runner-archive.ps1's (bsdtar picks zip from the .zip suffix with -a).
    fn make_zip(dir: &Path, rev: &str) -> PathBuf {
        let src = dir.join(format!("src-{rev}"));
        std::fs::create_dir_all(src.join("harness")).unwrap();
        std::fs::write(src.join("manifest.json"), format!(r#"{{"format":1,"source_revision":"{rev}"}}"#)).unwrap();
        std::fs::write(src.join("harness").join("x.py"), rev).unwrap();
        std::fs::write(src.join(EXE_NAME), "exe-bytes").unwrap();
        let zip = dir.join(format!("{rev}.zip"));
        let out = tar()
            .arg("-a")
            .arg("-cf")
            .arg(&zip)
            .arg("-C")
            .arg(&src)
            .args(["manifest.json", "harness", EXE_NAME])
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        zip
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("bench-runner-unit-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn publish_package_updates_only_package_fields() {
        let dir = scratch("publish");
        let updates = dir.join("updates");
        let zip = make_zip(&dir, "0123456789abcdef0123");
        // No latest.json yet -> error.
        assert!(publish_package(&zip, &updates).is_err());
        std::fs::create_dir_all(&updates).unwrap();
        std::fs::write(
            updates.join("latest.json"),
            r#"{"version":"0.2.0","file":"bench-runner-0.2.0.exe","sha256":"aa","package":"old.zip","package_sha256":"bb"}"#,
        )
        .unwrap();
        let m = publish_package(&zip, &updates).unwrap();
        assert_eq!((m.version.as_str(), m.file.as_str(), m.sha256.as_str()), ("0.2.0", "bench-runner-0.2.0.exe", "aa"));
        assert_eq!(m.package.as_deref(), Some("blender-bench-runner-0123456789ab.zip"));
        assert_eq!(m.package_revision.as_deref(), Some("0123456789abcdef0123"));
        let staged = std::fs::read(updates.join("blender-bench-runner-0123456789ab.zip")).unwrap();
        assert_eq!(m.package_sha256.as_deref(), Some(hex::encode(Sha256::digest(&staged)).as_str()));
        let on_disk: Manifest = serde_json::from_str(&std::fs::read_to_string(updates.join("latest.json")).unwrap()).unwrap();
        assert_eq!(on_disk.package_revision, m.package_revision);

        // Extracting it package-only installs the revision and leaves the existing exe alone.
        let runner = dir.join("runner");
        std::fs::create_dir_all(&runner).unwrap();
        std::fs::write(runner.join(EXE_NAME), "running").unwrap();
        extract_package(&staged, &runner, &[EXE_NAME]).unwrap();
        assert_eq!(installed_revision(&runner).as_deref(), Some("0123456789abcdef0123"));
        assert_eq!(std::fs::read_to_string(runner.join(EXE_NAME)).unwrap(), "running");
        assert_eq!(std::fs::read_to_string(runner.join("harness").join("x.py")).unwrap(), "0123456789abcdef0123");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn package_without_revision_is_refused() {
        let dir = scratch("norev");
        let zip = make_zip(&dir, "unknown");
        assert!(package_revision(&zip).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn swap_moves_the_old_exe_aside_and_rolls_back() {
        let dir = std::env::temp_dir().join(format!("bench-swap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (exe, new) = (dir.join("bench-runner.exe"), dir.join("bench-runner.new"));
        std::fs::write(&exe, "v1").unwrap();
        std::fs::write(&new, "v2").unwrap();
        swap_exe(&new, &exe).unwrap();
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "v2");
        assert_eq!(std::fs::read_to_string(exe.with_extension("old")).unwrap(), "v1");
        assert!(!new.exists());
        assert!(rollback_swap(&exe).unwrap());
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "v1");
        assert_eq!(std::fs::read_to_string(exe.with_extension("bad")).unwrap(), "v2");
        assert!(!rollback_swap(&exe).unwrap(), "nothing left to restore");
        // a missing new file leaves the current exe where it was
        assert!(swap_exe(&dir.join("missing.new"), &exe).is_err());
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "v1");
        // a first install has no exe to move aside
        let fresh = dir.join("fresh.exe");
        std::fs::write(dir.join("fresh.new"), "v1").unwrap();
        swap_exe(&dir.join("fresh.new"), &fresh).unwrap();
        assert_eq!(std::fs::read_to_string(&fresh).unwrap(), "v1");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
