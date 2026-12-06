//! Maintain the already-authorized desktop relay across ordinary app launches.
//! This never restarts Codex, starts a model, or changes a message's delivery mode.
use serde_json::{json, Value};
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const LABEL: &str = "local.blackbox.codex-desktop-relay";
const MARKER: &str = "# Managed by Black Box: persistent Codex relay\n";
static LAST_ERROR: OnceLock<Mutex<Option<String>>> = OnceLock::new();

struct Paths {
    root: PathBuf,
    runtime: PathBuf,
    profile: PathBuf,
    wrapper: PathBuf,
    agent: PathBuf,
    executable: PathBuf,
    domain: String,
}

impl Paths {
    fn current() -> Result<Self, String> {
        let root = crate::codex_bridge::home()?;
        let home = dirs::home_dir().ok_or("Missing home directory")?;
        let runtime = root.join("blackbox-bridge-runtime");
        Ok(Self {
            profile: runtime.join("desktop-relay-profile.json"),
            wrapper: runtime.join("codex-desktop-cli"),
            agent: home
                .join("Library/LaunchAgents")
                .join(format!("{LABEL}.plist")),
            root,
            runtime,
            executable: std::env::current_exe().map_err(|e| e.to_string())?,
            domain: format!("gui/{}", unsafe { libc::geteuid() }),
        })
    }
    fn service(&self) -> String {
        format!("{}/{LABEL}", self.domain)
    }
}

fn is_isolated() -> bool {
    cfg!(debug_assertions) || std::env::var_os("BLACKBOX_DEV_PROFILE_ROOT").is_some()
}

fn private(path: &Path, directory: bool) -> Result<(), String> {
    let m = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
        || if directory { !m.is_dir() } else { !m.is_file() }
    {
        return Err("Codex relay configuration must be private and user-owned".into());
    }
    Ok(())
}

fn read_profile(paths: &Paths) -> Result<Value, String> {
    private(&paths.runtime, true)?;
    private(&paths.profile, false)?;
    let value: Value =
        serde_json::from_slice(&std::fs::read(&paths.profile).map_err(|e| e.to_string())?)
            .map_err(|_| "Invalid Codex relay profile")?;
    if value["version"] != 1
        || value["codexHome"].as_str().map(Path::new) != Some(paths.root.as_path())
    {
        return Err("Codex relay profile does not match this Codex home".into());
    }
    Ok(value)
}

fn quote(path: &Path) -> Result<String, String> {
    let text = path.to_str().ok_or("Invalid relay path")?;
    Ok(format!("'{}'", text.replace('\'', "'\\''")))
}
fn wrapper(paths: &Paths, managed: bool) -> Result<String, String> {
    Ok(format!(
        "#!/bin/sh\n{}exec {} --codex-desktop-relay {} -- \"$@\"\n",
        if managed { MARKER } else { "" },
        quote(&paths.executable)?,
        quote(&paths.profile)?
    ))
}
fn xml(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
fn agent(paths: &Paths) -> String {
    format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n<key>Label</key><string>{LABEL}</string>\n<key>ProgramArguments</key><array><string>{}</string><string>--codex-relay-maintain</string></array>\n<key>RunAtLoad</key><true/>\n<key>StartInterval</key><integer>60</integer>\n<key>ProcessType</key><string>Background</string>\n<key>EnvironmentVariables</key><dict><key>CODEX_HOME</key><string>{}</string></dict>\n</dict></plist>\n",
        xml(&paths.executable.to_string_lossy()), xml(&paths.root.to_string_lossy()))
}

/// Preserve each replaced configuration before an atomic update. Do not delete
/// a user's profile or launcher when disconnecting.
pub(crate) fn write_changed(
    path: &Path,
    bytes: &[u8],
    mode: u32,
    runtime: &Path,
) -> Result<bool, String> {
    if let Ok(old) = std::fs::read(path) {
        let m = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        if !m.is_file() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o022 != 0 {
            return Err("Refusing to replace an unowned relay configuration".into());
        }
        if old == bytes {
            return Ok(false);
        }
        let backup = runtime.join(format!(
            "before-reconnect-{}-{}",
            uuid::Uuid::new_v4(),
            path.file_name().unwrap().to_string_lossy()
        ));
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(backup)
            .map_err(|e| e.to_string())?;
        f.write_all(&old)
            .and_then(|_| f.sync_all())
            .map_err(|e| e.to_string())?;
    }
    let parent = path.parent().ok_or("Missing configuration parent")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    tmp.as_file()
        .set_permissions(std::fs::Permissions::from_mode(mode))
        .map_err(|e| e.to_string())?;
    tmp.write_all(bytes)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    tmp.persist(path).map_err(|e| e.to_string())?;
    if std::fs::read(path).map_err(|e| e.to_string())? != bytes {
        return Err("Relay configuration read-back mismatch".into());
    }
    Ok(true)
}

trait LaunchCtl {
    fn call(&mut self, args: &[&str]) -> Result<(bool, String), String>;
    fn require(&mut self, args: &[&str]) -> Result<String, String> {
        let (ok, value) = self.call(args)?;
        if ok {
            Ok(value)
        } else {
            Err(format!(
                "Codex automatic connection: launchctl {} failed",
                args[0]
            ))
        }
    }
}
struct SystemCtl;
impl LaunchCtl for SystemCtl {
    fn call(&mut self, args: &[&str]) -> Result<(bool, String), String> {
        let out = std::process::Command::new("/bin/launchctl")
            .args(args)
            .output()
            .map_err(|e| e.to_string())?;
        Ok((
            out.status.success(),
            String::from_utf8_lossy(&out.stdout).trim().to_owned(),
        ))
    }
}

fn reconcile(paths: &Paths, ctl: &mut impl LaunchCtl) -> Result<(), String> {
    let desired = paths
        .wrapper
        .to_str()
        .ok_or("Invalid relay launcher path")?;
    let (_, current) = ctl.call(&["getenv", "CODEX_CLI_PATH"])?;
    if !current.is_empty() && current != desired {
        return Err("Another Codex CLI override is configured; it was preserved".into());
    }
    if let Ok(old) = std::fs::read_to_string(&paths.wrapper) {
        if old != wrapper(paths, false)? && !old.starts_with(&format!("#!/bin/sh\n{MARKER}")) {
            return Err("A custom Codex relay launcher was preserved".into());
        }
    }
    write_changed(
        &paths.wrapper,
        wrapper(paths, true)?.as_bytes(),
        0o700,
        &paths.runtime,
    )?;
    let changed = write_changed(&paths.agent, agent(paths).as_bytes(), 0o600, &paths.runtime)?;
    // The bridge's enabled setting is the owner's opt-in. Repair an OS-disabled
    // registration as well as a missing job; a plist on disk is not activation.
    ctl.require(&["enable", &paths.service()])?;
    let (loaded, registration) = ctl.call(&["print", &paths.service()])?;
    let needs_reload = changed || !registration.contains("--codex-relay-maintain");
    if loaded && needs_reload {
        ctl.require(&["bootout", &paths.service()])?;
    }
    if !loaded || needs_reload {
        ctl.require(&[
            "bootstrap",
            &paths.domain,
            paths.agent.to_str().ok_or("Invalid launch agent path")?,
        ])?;
    }
    ctl.require(&["setenv", "CODEX_CLI_PATH", desired])?;
    if ctl.require(&["getenv", "CODEX_CLI_PATH"])? != desired {
        return Err("Codex automatic connection environment did not persist".into());
    }
    ctl.require(&["print", &paths.service()])?;
    Ok(())
}

fn disconnect(paths: &Paths, ctl: &mut impl LaunchCtl) -> Result<(), String> {
    if !paths.profile.exists() {
        return Ok(());
    }
    let desired = paths
        .wrapper
        .to_str()
        .ok_or("Invalid relay launcher path")?;
    if ctl.call(&["getenv", "CODEX_CLI_PATH"])?.1 == desired {
        ctl.require(&["unsetenv", "CODEX_CLI_PATH"])?;
    }
    ctl.require(&["disable", &paths.service()])?;
    if ctl.call(&["print", &paths.service()])?.0 {
        ctl.require(&["bootout", &paths.service()])?;
    }
    Ok(())
}

fn maintenance_lock(paths: &Paths) -> Result<std::fs::File, String> {
    private(&paths.runtime, true)?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(paths.runtime.join("maintenance.lock"))
        .map_err(|e| e.to_string())?;
    // Disconnect waits for an in-flight repair, then removes only our override.
    // Skipping a busy lock could let that earlier repair re-enable a disconnect.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) } != 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(lock)
}

async fn maintain_inner() -> Result<(), String> {
    if is_isolated() {
        return Ok(());
    }
    let paths = Paths::current()?;
    // A plain bridge installation may only use the native queue. Never create
    // a relay profile by guessing the desktop's model/tool/runtime settings.
    if !paths.profile.exists() {
        return Ok(());
    }
    if !crate::desktop_bridge::enabled() {
        return tokio::task::spawn_blocking(move || {
            let _lock = maintenance_lock(&paths)?;
            if !crate::desktop_bridge::enabled() {
                disconnect(&paths, &mut SystemCtl)
            } else {
                Ok(())
            }
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    read_profile(&paths)?;
    crate::codex_compat::refresh_profile(&paths.profile).await?;
    let value = read_profile(&paths)?;
    let cli = PathBuf::from(value["cli"].as_str().ok_or("Missing Codex CLI identity")?);
    crate::codex_queue::verify_signature(&cli, None).await?;
    use sha2::{Digest, Sha256};
    let digest = format!(
        "{:x}",
        Sha256::digest(std::fs::read(&cli).map_err(|e| e.to_string())?)
    );
    if value["cliSha256"].as_str() != Some(&digest) {
        return Err(
            "Codex CLI changed; automatic steering needs compatibility verification".into(),
        );
    }
    tokio::task::spawn_blocking(move || {
        let _lock = maintenance_lock(&paths)?;
        if crate::desktop_bridge::enabled() {
            reconcile(&paths, &mut SystemCtl)
        } else {
            disconnect(&paths, &mut SystemCtl)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) async fn maintain() -> Result<(), String> {
    let result = maintain_inner().await;
    if let Ok(mut error) = LAST_ERROR.get_or_init(|| Mutex::new(None)).lock() {
        *error = result.as_ref().err().cloned();
    }
    result
}

pub(crate) fn status() -> Value {
    let Ok(paths) = Paths::current() else {
        return json!({"state":"unavailable"});
    };
    let desktops = crate::codex_queue::running_desktops().unwrap_or_default();
    let available = !desktops.is_empty();
    let profile = read_profile(&paths).ok();
    let direct = desktops.len() == 1
        && profile
            .as_ref()
            .and_then(|p| p["cli"].as_str())
            .is_some_and(|cli| {
                paths
                    .root
                    .join("app-server-control/app-server-control.sock")
                    .exists()
                    && crate::codex_relay::owns_executor(
                        &paths.root,
                        desktops[0].0,
                        Path::new(cli),
                        None,
                    )
            });
    let error = LAST_ERROR
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|e| e.clone())
        .or_else(|| {
            if direct {
                return None;
            }
            let profile = profile.as_ref()?;
            let cli = profile["cli"].as_str()?;
            match crate::codex_compat::cli_digest(Path::new(cli)) {
                Ok(digest) if profile["cliSha256"].as_str() == Some(&digest) => None,
                Ok(_) => Some(
                    "Codex was updated; automatic compatibility validation is pending".to_owned(),
                ),
                Err(_) => Some("The configured Codex CLI is unavailable".to_owned()),
            }
        });
    let persistent = paths.agent.is_file()
        && paths.wrapper.is_file()
        && profile.is_some()
        && SystemCtl
            .call(&["print", &paths.service()])
            .is_ok_and(|v| v.0)
        && SystemCtl
            .call(&["getenv", "CODEX_CLI_PATH"])
            .is_ok_and(|v| v.1 == paths.wrapper.to_string_lossy());
    let state = if !crate::desktop_bridge::enabled() {
        "disabled"
    } else if direct {
        "connected"
    } else if error.is_some() {
        "needsAttention"
    } else if profile.is_none() {
        "queueOnly"
    } else if persistent && available {
        "restartRequired"
    } else if persistent {
        "ready"
    } else {
        "repairing"
    };
    json!({"state":state,"codexAvailable":available,"steeringAvailable":direct,
        "automaticReconnect":persistent,"detail":error})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct FakeCtl {
        env: String,
        loaded: bool,
        disabled: bool,
        fail_bootstrap: bool,
        old_job: bool,
        calls: Vec<String>,
    }
    impl LaunchCtl for FakeCtl {
        fn call(&mut self, args: &[&str]) -> Result<(bool, String), String> {
            self.calls.push(args.join(" "));
            Ok(match args[0] {
                "getenv" => (true, self.env.clone()),
                "setenv" => {
                    self.env = args[2].into();
                    (true, String::new())
                }
                "unsetenv" => {
                    self.env.clear();
                    (true, String::new())
                }
                "enable" => {
                    self.disabled = false;
                    (true, String::new())
                }
                "disable" => {
                    self.disabled = true;
                    (true, String::new())
                }
                "print" => (
                    self.loaded,
                    if self.old_job {
                        "setenv"
                    } else {
                        "--codex-relay-maintain"
                    }
                    .into(),
                ),
                "bootout" => {
                    self.loaded = false;
                    (true, String::new())
                }
                "bootstrap" => {
                    self.loaded = !self.fail_bootstrap && !self.disabled;
                    self.old_job = false;
                    (self.loaded, String::new())
                }
                _ => panic!("Unexpected launchctl command"),
            })
        }
    }
    fn fixture(root: &Path) -> Paths {
        let runtime = root.join("runtime");
        std::fs::create_dir_all(&runtime).unwrap();
        let profile = runtime.join("profile.json");
        std::fs::write(&profile, b"{}").unwrap();
        Paths {
            root: root.into(),
            profile,
            wrapper: runtime.join("codex-desktop-cli"),
            runtime,
            agent: root.join("LaunchAgents/relay.plist"),
            executable: root.join("Black Box's & App/blackbox"),
            domain: "gui/501".into(),
        }
    }
    #[test]
    fn disabled_login_job_and_lost_environment_recover_without_restarting_apps() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = fixture(tmp.path());
        let mut ctl = FakeCtl {
            disabled: true,
            ..Default::default()
        };
        reconcile(&paths, &mut ctl).unwrap();
        assert!(ctl.loaded && !ctl.disabled);
        assert_eq!(ctl.env, paths.wrapper.to_string_lossy());
        ctl.calls.clear();
        reconcile(&paths, &mut ctl).unwrap();
        assert!(!ctl
            .calls
            .iter()
            .any(|c| c.starts_with("bootstrap") || c.starts_with("bootout")));
        // A later login / missing registration is repaired using the same profile.
        ctl.env.clear();
        ctl.loaded = false;
        ctl.disabled = true;
        reconcile(&paths, &mut ctl).unwrap();
        assert!(ctl.loaded && !ctl.disabled);
        assert_eq!(ctl.env, paths.wrapper.to_string_lossy());
        assert!(ctl
            .calls
            .iter()
            .all(|c| !c.contains("kill") && !c.contains("open")));
    }
    #[test]
    fn a_custom_cli_override_is_preserved_without_file_or_service_mutation() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = fixture(tmp.path());
        let mut ctl = FakeCtl {
            env: "/custom/codex".into(),
            ..Default::default()
        };
        assert!(reconcile(&paths, &mut ctl).is_err());
        assert_eq!(ctl.env, "/custom/codex");
        assert!(!paths.agent.exists());
        assert!(!paths.wrapper.exists());
        assert_eq!(ctl.calls, ["getenv CODEX_CLI_PATH"]);
    }
    #[test]
    fn failed_job_activation_is_reported_and_retried_from_preserved_files() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = fixture(tmp.path());
        let mut ctl = FakeCtl {
            fail_bootstrap: true,
            ..Default::default()
        };
        assert!(reconcile(&paths, &mut ctl).is_err());
        assert!(ctl.env.is_empty());
        ctl.fail_bootstrap = false;
        reconcile(&paths, &mut ctl).unwrap();
        assert!(ctl.loaded);
    }
    #[test]
    fn stale_loaded_job_is_reloaded_after_a_partial_configuration_update() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = fixture(tmp.path());
        let mut ctl = FakeCtl::default();
        reconcile(&paths, &mut ctl).unwrap();
        // The new plist is already on disk, but an old loaded job survived an
        // interrupted activation. File equality alone cannot prove recovery.
        ctl.old_job = true;
        ctl.calls.clear();
        reconcile(&paths, &mut ctl).unwrap();
        assert!(ctl.loaded && !ctl.old_job);
        assert!(ctl.calls.iter().any(|c| c.starts_with("bootout")));
        assert!(ctl.calls.iter().any(|c| c.starts_with("bootstrap")));
    }
    #[test]
    fn disconnect_preserves_foreign_overrides_and_reconnects_without_recreating_profile() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = fixture(tmp.path());
        let mut ctl = FakeCtl::default();
        reconcile(&paths, &mut ctl).unwrap();
        disconnect(&paths, &mut ctl).unwrap();
        assert!(!ctl.loaded && ctl.disabled && ctl.env.is_empty());
        assert!(paths.profile.exists());
        reconcile(&paths, &mut ctl).unwrap();
        ctl.env = "/custom/codex".into();
        disconnect(&paths, &mut ctl).unwrap();
        assert_eq!(ctl.env, "/custom/codex");
    }
    #[test]
    fn migration_retains_old_bytes_and_quotes_launcher_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = fixture(tmp.path());
        std::fs::write(&paths.wrapper, wrapper(&paths, false).unwrap()).unwrap();
        let mut ctl = FakeCtl::default();
        reconcile(&paths, &mut ctl).unwrap();
        assert!(std::fs::read_to_string(&paths.wrapper)
            .unwrap()
            .contains("'\\''"));
        let plist = std::fs::read_to_string(&paths.agent).unwrap();
        assert!(plist.contains("&amp;"));
        assert!(plist.contains("<integer>60</integer>"));
        assert_eq!(
            std::fs::read_dir(&paths.runtime)
                .unwrap()
                .filter_map(Result::ok)
                .filter(|e| e
                    .file_name()
                    .to_string_lossy()
                    .starts_with("before-reconnect-"))
                .count(),
            1
        );
    }
}
