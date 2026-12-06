//! Desktop-owned transport adapter. The desktop supplies its normal CLI arguments
//! and environment; the same signed CLI serves both the desktop and the bridge.
//! No business input, configuration RPC, or approval is synthesized here.
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio_tungstenite::{
    tungstenite::{protocol::WebSocketConfig, Message},
    WebSocketStream,
};

const LIMIT: usize = 256 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Profile {
    version: u32,
    cli: PathBuf,
    cli_sha256: String,
    desktop_executable: PathBuf,
    codex_home: PathBuf,
    additional_args: Vec<String>,
    additional_env: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Owner {
    version: u32,
    desktop_pid: i32,
    relay_pid: i32,
    executor_pid: i32,
    relay_executable: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    relay_image: Option<RelayImage>,
    cli: PathBuf,
    codex_home: PathBuf,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RelayImage {
    device: u64,
    inode: u64,
    sha256: String,
}

impl RelayImage {
    fn read(path: &Path) -> Option<Self> {
        use sha2::{Digest, Sha256};
        let meta = std::fs::symlink_metadata(path).ok()?;
        if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o022 != 0 {
            return None;
        }
        Some(Self {
            device: meta.dev(),
            inode: meta.ino(),
            sha256: format!("{:x}", Sha256::digest(std::fs::read(path).ok()?)),
        })
    }
}

fn same_relay_image(actual: &Path, installed: &Path, identity: Option<&RelayImage>) -> bool {
    actual == installed
        || identity.is_some_and(|expected| RelayImage::read(actual).as_ref() == Some(expected))
}

fn private_file(path: &Path) -> Result<(), String> {
    let m = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !m.is_file() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
        return Err("Codex relay profile must be a private user-owned file".into());
    }
    Ok(())
}

fn private_dir(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    if !path.exists() {
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(path)
            .map_err(|e| e.to_string())?;
    }
    let m = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
        return Err("Codex relay directory must be private and user-owned".into());
    }
    Ok(())
}

/// Accept only the desktop's normal server command. Metadata workers and all
/// other CLI commands remain exact passthroughs, including flags before command.
fn desktop_server_args(args: &[String]) -> bool {
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-c" | "--config" | "--enable" | "--disable" => i += 2,
            "app-server" => break,
            a if a.starts_with("--config=") => i += 1,
            _ => return false,
        }
    }
    if i >= args.len() {
        return false;
    }
    let rest = &args[i + 1..];
    if rest.iter().any(|s| {
        matches!(
            s.as_str(),
            "--help"
                | "-h"
                | "--version"
                | "--print-startup-config"
                | "--startup-sign-out"
                | "--listen"
                | "--stdio"
        ) || s.starts_with("--listen=")
    }) {
        return false;
    }
    let mut j = 0;
    while j < rest.len() {
        match rest[j].as_str() {
            "daemon" | "proxy" | "generate-ts" | "generate-json-schema" | "help" => return false,
            "-c"
            | "--config"
            | "--enable"
            | "--disable"
            | "--startup-client-info"
            | "--cloud-skills-snapshot"
            | "--code-mode-host" => j += 2,
            "--plugin-mcp-launch-cwd" | "--mcp-launch-cwd" => j += 4,
            "--analytics-default-enabled" | "--strict-config" => j += 1,
            a if a.starts_with("--config=") => j += 1,
            _ => return false,
        }
    }
    j == rest.len()
}

fn add_runtime_options(
    command: &mut tokio::process::Command,
    profile: &Profile,
    upstream: &[String],
) -> Result<(), String> {
    for chunk in profile.additional_args.chunks(4) {
        if chunk.len() != 4
            || !matches!(
                chunk[0].as_str(),
                "--mcp-launch-cwd" | "--plugin-mcp-launch-cwd"
            )
        {
            return Err("Invalid Codex relay runtime arguments".into());
        }
        // A later desktop may already pass these options. Never duplicate them.
        if !upstream
            .windows(2)
            .any(|a| a[0] == chunk[0] && a[1] == chunk[1])
        {
            command.args(chunk);
        }
    }
    for (k, v) in &profile.additional_env {
        if matches!(
            k.as_str(),
            "CODEX_APP_RUNTIME_GIT_PATH" | "CODEX_TECTONIC_PATH"
        ) {
            if std::env::var_os(k).is_none() {
                command.env(k, v);
            }
        } else if !k.starts_with("GIT_CONFIG_") {
            return Err("Unsupported Codex relay environment addition".into());
        }
    }
    let count = profile
        .additional_env
        .get("GIT_CONFIG_COUNT")
        .map(|s| s.parse::<usize>())
        .transpose()
        .map_err(|_| "Invalid Git runtime config count")?
        .unwrap_or(0);
    let existing = std::env::var("GIT_CONFIG_COUNT")
        .ok()
        .map(|s| s.parse::<usize>())
        .transpose()
        .map_err(|_| "Invalid inherited Git config count")?
        .unwrap_or(0);
    if count > 100 || existing > 100 {
        return Err("Unexpected Git runtime config size".into());
    }
    for i in 0..count {
        for kind in ["KEY", "VALUE"] {
            let v = profile
                .additional_env
                .get(&format!("GIT_CONFIG_{kind}_{i}"))
                .ok_or("Incomplete Git runtime config")?;
            command.env(format!("GIT_CONFIG_{kind}_{}", existing + i), v);
        }
    }
    if count > 0 {
        command.env("GIT_CONFIG_COUNT", (existing + count).to_string());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn parent(pid: i32) -> Option<i32> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&info) as i32;
    let n = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            size,
        )
    };
    (n == size && info.pbi_uid == unsafe { libc::geteuid() }).then_some(info.pbi_ppid as i32)
}

#[cfg(target_os = "macos")]
fn ancestor(mut pid: i32, target: i32) -> bool {
    for _ in 0..32 {
        if pid == target {
            return true;
        }
        let Some(p) = parent(pid) else { return false };
        if p <= 1 || p == pid {
            return false;
        }
        pid = p;
    }
    false
}

#[cfg(target_os = "macos")]
pub(crate) fn owns_executor(
    root: &Path,
    desktop_pid: i32,
    cli: &Path,
    peer_pid: Option<i32>,
) -> bool {
    let Ok(dir) = std::fs::symlink_metadata(root.join("app-server-control")) else {
        return false;
    };
    if !dir.is_dir() || dir.uid() != unsafe { libc::geteuid() } || dir.mode() & 0o077 != 0 {
        return false;
    }
    let path = root.join("app-server-control/blackbox-relay.json");
    if private_file(&path).is_err() {
        return false;
    }
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    let Ok(owner) = serde_json::from_slice::<Owner>(&bytes) else {
        return false;
    };
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    owner.version == 1
        && owner.desktop_pid == desktop_pid
        && owner.codex_home == root
        && owner.cli == cli
        && owner.relay_executable == exe
        && peer_pid.is_none_or(|pid| pid == owner.executor_pid)
        && crate::codex_queue::process_executable(owner.relay_pid)
            .is_some_and(|actual| same_relay_image(&actual, &exe, owner.relay_image.as_ref()))
        && crate::codex_queue::process_executable(owner.executor_pid).as_deref() == Some(cli)
        && parent(owner.executor_pid) == Some(owner.relay_pid)
        && ancestor(owner.relay_pid, desktop_pid)
}

async fn read_line<R: AsyncBufRead + Unpin>(
    input: &mut R,
    line: &mut Vec<u8>,
) -> Result<bool, String> {
    loop {
        let buf = input.fill_buf().await.map_err(|e| e.to_string())?;
        if buf.is_empty() {
            return Ok(!line.is_empty());
        }
        let n = buf
            .iter()
            .position(|b| *b == b'\n')
            .map_or(buf.len(), |n| n + 1);
        if line.len() + n > LIMIT {
            return Err("Codex desktop message exceeds relay limit".into());
        }
        let done = buf[n - 1] == b'\n';
        line.extend_from_slice(&buf[..n]);
        input.consume(n);
        if done {
            return Ok(true);
        }
    }
}

async fn relay<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin>(
    mut input: R,
    mut output: W,
    mut socket: WebSocketStream<UnixStream>,
) -> Result<(), String> {
    let mut line = Vec::new();
    loop {
        tokio::select! {
            read = read_line(&mut input, &mut line) => {
                if !read? { let _ = socket.close(None).await; return Ok(()); }
                let text = std::str::from_utf8(&line).map_err(|_| "Invalid UTF-8 from Codex desktop")?.trim_end_matches(['\r','\n']);
                if !text.is_empty() { socket.send(Message::Text(text.to_owned().into())).await.map_err(|e| e.to_string())?; }
                line.clear();
            }
            item = socket.next() => {
                match item {
                    Some(Ok(Message::Text(text))) => {
                        output.write_all(text.as_bytes()).await.map_err(|e| e.to_string())?;
                        output.write_all(b"\n").await.map_err(|e| e.to_string())?;
                        output.flush().await.map_err(|e| e.to_string())?;
                    }
                    Some(Ok(Message::Ping(bytes))) => { socket.send(Message::Pong(bytes)).await.map_err(|e| e.to_string())?; }
                    Some(Ok(Message::Pong(_))) => {},
                    Some(Ok(Message::Close(_))) | None => return Ok(()),
                    Some(Ok(_)) => return Err("Unexpected binary Codex desktop message".into()),
                    Some(Err(e)) => return Err(e.to_string()),
                }
            }
        }
    }
}

async fn open_socket(path: &Path) -> Result<WebSocketStream<UnixStream>, String> {
    let stream = UnixStream::connect(path).await.map_err(|e| e.to_string())?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(LIMIT))
        .max_frame_size(Some(LIMIT));
    tokio_tungstenite::client_async_with_config("ws://localhost/rpc", stream, Some(config))
        .await
        .map(|(s, _)| s)
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
pub async fn run(args: &[String]) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let path = args
        .first()
        .map(PathBuf::from)
        .ok_or("Missing Codex relay profile")?;
    if args.get(1).map(String::as_str) != Some("--") {
        return Err("Invalid Codex relay arguments".into());
    }
    private_file(&path)?;
    private_dir(
        path.parent()
            .ok_or("Missing Codex relay profile directory")?,
    )?;
    let profile: Profile =
        serde_json::from_slice(&std::fs::read(&path).map_err(|e| e.to_string())?)
            .map_err(|_| "Invalid Codex relay profile")?;
    if profile.version != 1 || !profile.cli.is_absolute() || !profile.codex_home.is_absolute() {
        return Err("Unsupported Codex relay profile".into());
    }
    let upstream = &args[2..];
    let passthrough = || -> Result<(), String> {
        Err(std::process::Command::new(&profile.cli)
            .args(upstream)
            .env_remove("CODEX_CLI_PATH")
            .env("CODEX_APP_RUNTIME_CLI_PATH", &profile.cli)
            .exec()
            .to_string())
    };
    if !desktop_server_args(upstream) {
        return passthrough();
    }
    let desktops = crate::codex_queue::running_desktops()?;
    let desktop = desktops.into_iter().find(|(pid, exe)| {
        exe == &profile.desktop_executable && ancestor(std::process::id() as i32, *pid)
    });
    // The debug executable is already guarded by the isolated-profile contract.
    // Permit the native test's simulated desktop only inside that profile.
    #[cfg(debug_assertions)]
    let desktop = desktop.or_else(|| {
        let root = std::env::var_os("BLACKBOX_DEV_PROFILE_ROOT").map(PathBuf::from)?;
        if !profile.codex_home.starts_with(&root)
            || !root.join(".blackbox-dev-isolated-profile").is_file()
        {
            return None;
        }
        let pid = std::env::var("BLACKBOX_RELAY_TEST_DESKTOP_PID")
            .ok()?
            .parse::<i32>()
            .ok()?;
        let exe = crate::codex_queue::process_executable(pid)?;
        (exe == profile.desktop_executable && ancestor(std::process::id() as i32, pid))
            .then_some((pid, exe))
    });
    let Some((desktop_pid, _)) = desktop else {
        return passthrough();
    };
    if std::env::var("CODEX_INTERNAL_ORIGINATOR_OVERRIDE").as_deref() != Ok("Codex Desktop") {
        return passthrough();
    }
    let root = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".codex"));
    if root != profile.codex_home {
        return Err("Codex relay home differs from desktop home".into());
    }
    crate::codex_queue::verify_signature(&profile.cli, None).await?;
    let digest = format!(
        "{:x}",
        Sha256::digest(std::fs::read(&profile.cli).map_err(|e| e.to_string())?)
    );
    if digest != profile.cli_sha256 {
        if let Err(error) = crate::codex_compat::refresh_profile(&path).await {
            eprintln!(
                "Codex update compatibility check failed: {error}. Starting the unmodified CLI."
            );
            return passthrough();
        }
    }
    let control = root.join("app-server-control");
    private_dir(&control)?;
    let lock_path = control.join("blackbox-relay.lock");
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&lock_path)
        .map_err(|e| e.to_string())?;
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("The previous Codex desktop executor is still shutting down; no second executor was started".into());
    }
    let socket_path = control.join("app-server-control.sock");
    if UnixStream::connect(&socket_path).await.is_ok() {
        return Err("Another executor already owns the Codex control socket".into());
    }
    let mut command = tokio::process::Command::new(&profile.cli);
    command.args(upstream);
    add_runtime_options(&mut command, &profile, upstream)?;
    command
        .args(["--listen", &format!("unix://{}", socket_path.display())])
        .env_remove("CODEX_CLI_PATH")
        .env("CODEX_APP_RUNTIME_CLI_PATH", &profile.cli)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|e| e.to_string())?;
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let child_pid = child.id().ok_or("Missing Codex executor PID")? as i32;
    let connect = async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            if child.try_wait().map_err(|e| e.to_string())?.is_some() {
                return Err("Codex executor exited before connecting".to_string());
            }
            if let Ok(Ok(s)) =
                tokio::time::timeout(Duration::from_secs(2), open_socket(&socket_path)).await
            {
                return Ok(s);
            }
            if tokio::time::Instant::now() >= deadline {
                return Err("Codex executor startup timed out".into());
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    .await;
    let result = if let Ok(socket) = connect {
        async {
        let relay_executable = std::env::current_exe().map_err(|e|e.to_string())?;
        let relay_image = RelayImage::read(&relay_executable);
        let owner = Owner {version:1, desktop_pid, relay_pid:std::process::id() as i32, executor_pid:child_pid, relay_executable, relay_image, cli:profile.cli, codex_home:root};
        let owner_path = control.join("blackbox-relay.json");
        let mut file = std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(owner_path).map_err(|e|e.to_string())?;
        std::io::Write::write_all(&mut file, &serde_json::to_vec(&owner).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
        file.sync_all().map_err(|e|e.to_string())?;
        tokio::select! {
            result = relay(BufReader::new(tokio::io::stdin()), tokio::io::stdout(), socket) => result,
            _ = term.recv() => Ok(()),
            _ = tokio::signal::ctrl_c() => Ok(()),
        }
    }.await
    } else {
        Err(connect.err().unwrap())
    };
    // Signal only our child. The CLI drains its current work; do not kill it or
    // start a replacement while the old executor still owns the private lock.
    if child.try_wait().map_err(|e| e.to_string())?.is_none() {
        unsafe {
            libc::kill(child_pid, libc::SIGTERM);
        }
    }
    child.wait().await.map_err(|e| e.to_string())?;
    drop(lock);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|x| x.to_string()).collect()
    }
    #[test]
    fn ownership_requires_live_parent_chain_and_private_directory() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("bb-relay-owner-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let control = root.join("app-server-control");
        private_dir(&control).unwrap();
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("15")
            .spawn()
            .unwrap();
        let pid = std::process::id() as i32;
        let child_pid = child.id() as i32;
        let cli = crate::codex_queue::process_executable(child_pid).unwrap();
        let owner = Owner {
            version: 1,
            desktop_pid: pid,
            relay_pid: pid,
            executor_pid: child_pid,
            relay_executable: std::env::current_exe().unwrap(),
            relay_image: None,
            cli: cli.clone(),
            codex_home: root.clone(),
        };
        let path = control.join("blackbox-relay.json");
        std::fs::write(&path, serde_json::to_vec(&owner).unwrap()).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(owns_executor(&root, pid, &cli, Some(child_pid)));
        assert!(!owns_executor(&root, pid, &cli, Some(pid)));
        assert!(!owns_executor(&root, pid + 1, &cli, Some(child_pid)));
        assert!(!owns_executor(
            &root,
            pid,
            Path::new("/bin/other"),
            Some(child_pid)
        ));
        std::fs::set_permissions(&control, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!owns_executor(&root, pid, &cli, Some(child_pid)));
        std::fs::set_permissions(&control, std::fs::Permissions::from_mode(0o700)).unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(!owns_executor(&root, pid, &cli, Some(child_pid)));
    }

    #[test]
    fn retained_relay_requires_the_original_inode_and_bytes() {
        let dir = tempfile::TempDir::new().unwrap();
        let installed = dir.path().join("installed");
        let retained = dir.path().join("retained");
        let copied = dir.path().join("copied");
        std::fs::write(&installed, b"frozen relay image").unwrap();
        let identity = RelayImage::read(&installed).unwrap();
        std::fs::rename(&installed, &retained).unwrap();
        std::fs::write(&installed, b"new relay image").unwrap();
        assert!(same_relay_image(&retained, &installed, Some(&identity)));
        assert!(!same_relay_image(&retained, &installed, None));
        std::fs::copy(&retained, &copied).unwrap();
        assert!(!same_relay_image(&copied, &installed, Some(&identity)));
        std::fs::write(&retained, b"changed relay image").unwrap();
        assert!(!same_relay_image(&retained, &installed, Some(&identity)));
    }
    #[test]
    fn runtime_arguments_are_preserved_once_and_unknown_additions_rejected() {
        let runtime = args(&[
            "--mcp-launch-cwd",
            "node_repl",
            "/runtime/node repl",
            "/cwd",
            "--plugin-mcp-launch-cwd",
            "unified-computer-use@openai-bundled",
            "cua_repl",
            "/cwd",
        ]);
        let mut profile = Profile {
            version: 1,
            cli: "/fixture/cli".into(),
            cli_sha256: String::new(),
            desktop_executable: "/fixture/desktop".into(),
            codex_home: "/fixture/home".into(),
            additional_args: runtime.clone(),
            additional_env: BTreeMap::new(),
        };
        let upstream = args(&[
            "app-server",
            "--mcp-launch-cwd",
            "node_repl",
            "/new/runtime",
            "/new/cwd",
        ]);
        let mut command = tokio::process::Command::new("/fixture/cli");
        command.args(&upstream);
        add_runtime_options(&mut command, &profile, &upstream).unwrap();
        let result: Vec<_> = command
            .as_std()
            .get_args()
            .map(|x| x.to_string_lossy().to_string())
            .collect();
        assert_eq!(result, [upstream, runtime[4..].to_vec()].concat());
        profile
            .additional_env
            .insert("CODEX_APP_TOOLS_PIPE_PATH".into(), "/stale/pipe".into());
        assert!(add_runtime_options(&mut command, &profile, &[]).is_err());
    }
    #[test]
    fn detects_desktop_command_with_leading_config() {
        assert!(desktop_server_args(&args(&[
            "-c",
            "features.code_mode_host=true",
            "app-server",
            "--analytics-default-enabled",
            "-c",
            "plugins.example.enabled=true"
        ])));
        assert!(desktop_server_args(&args(&[
            "app-server",
            "--mcp-launch-cwd",
            "node_repl",
            "/tmp/node repl",
            "/tmp/home"
        ])));
        for a in [
            args(&["app-server", "proxy"]),
            args(&["-c", "x=app-server", "--version"]),
            args(&["app-server", "--listen", "stdio://"]),
            args(&["app-server", "--print-startup-config"]),
            args(&["app-server", "--unknown"]),
        ] {
            assert!(!desktop_server_args(&a));
        }
    }
    #[tokio::test]
    async fn partial_line_survives_packet_boundaries() {
        let (mut writer, reader) = tokio::io::duplex(1024);
        let send = tokio::spawn(async move {
            writer.write_all(b"{\"id\":").await.unwrap();
            tokio::task::yield_now().await;
            writer.write_all(b"1}\n{\"id\":2}\n").await.unwrap();
        });
        let mut reader = BufReader::new(reader);
        let mut line = vec![];
        assert!(read_line(&mut reader, &mut line).await.unwrap());
        assert_eq!(line, b"{\"id\":1}\n");
        line.clear();
        assert!(read_line(&mut reader, &mut line).await.unwrap());
        assert_eq!(line, b"{\"id\":2}\n");
        line.clear();
        assert!(!read_line(&mut reader, &mut line).await.unwrap());
        send.await.unwrap();
    }
    #[tokio::test]
    async fn notifications_do_not_discard_partial_input_or_answer_approvals() {
        let (a, b) = UnixStream::pair().unwrap();
        let client = tokio::spawn(async move {
            tokio_tungstenite::client_async("ws://localhost/rpc", a)
                .await
                .unwrap()
                .0
        });
        let mut server = tokio_tungstenite::accept_async(b).await.unwrap();
        let client = client.await.unwrap();
        let (mut desktop_input, input) = tokio::io::duplex(4096);
        let (output, desktop_output) = tokio::io::duplex(4096);
        let task = tokio::spawn(relay(BufReader::new(input), output, client));
        desktop_input
            .write_all(b"{\"id\":7,\"result\":")
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        let approval = r#"{"id":7,"method":"item/commandExecution/requestApproval","params":{"reason":"fixture"}}"#;
        server.send(Message::Text(approval.into())).await.unwrap();
        let mut reader = BufReader::new(desktop_output);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        assert_eq!(line.trim_end(), approval);
        assert!(
            tokio::time::timeout(Duration::from_millis(30), server.next())
                .await
                .is_err()
        );
        desktop_input
            .write_all(b"{\"decision\":\"decline\"}}\n")
            .await
            .unwrap();
        assert_eq!(
            server.next().await.unwrap().unwrap().into_text().unwrap(),
            r#"{"id":7,"result":{"decision":"decline"}}"#
        );
        drop(desktop_input);
        task.await.unwrap().unwrap();
    }
}
