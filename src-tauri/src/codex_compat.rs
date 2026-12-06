//! Revalidate an official desktop update before accepting its new CLI hash.
//! All probes use an empty temporary home and perform no model execution.
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::net::UnixStream;
use tokio_tungstenite::tungstenite::Message;

fn private(path: &Path, directory: bool) -> Result<(), String> {
    let m = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
        || if directory { !m.is_dir() } else { !m.is_file() }
    {
        return Err("Codex compatibility profile must be private and user-owned".into());
    }
    Ok(())
}

pub(crate) fn cli_digest(cli: &Path) -> Result<String, String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(std::fs::read(cli).map_err(|e| e.to_string())?)
    ))
}

fn bundle_for(desktop: &Path, cli: &Path) -> Result<PathBuf, String> {
    let app = desktop
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .ok_or("Invalid Codex desktop bundle")?;
    if app.extension().is_none_or(|e| e != "app")
        || desktop != app.join("Contents/MacOS/ChatGPT")
        || ![
            "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
            "Contents/Resources/codex",
        ]
        .iter()
        .any(|suffix| cli == app.join(suffix))
        || std::fs::canonicalize(cli).map_err(|e| e.to_string())? != cli
        || std::fs::canonicalize(desktop).map_err(|e| e.to_string())? != desktop
    {
        return Err("Codex update is outside the previously authorized desktop bundle".into());
    }
    Ok(app.to_path_buf())
}

fn accepts(schema: &Value, value: &Value, definitions: &Value, depth: usize) -> bool {
    if depth > 20 {
        return false;
    }
    if let Some(reference) = schema["$ref"].as_str() {
        return reference
            .strip_prefix("#/definitions/")
            .is_some_and(|name| accepts(&definitions[name], value, definitions, depth + 1));
    }
    for key in ["oneOf", "anyOf"] {
        if let Some(options) = schema[key].as_array() {
            return options
                .iter()
                .any(|s| accepts(s, value, definitions, depth + 1));
        }
    }
    if let Some(options) = schema["allOf"].as_array() {
        if !options
            .iter()
            .all(|s| accepts(s, value, definitions, depth + 1))
        {
            return false;
        }
    }
    if let Some(options) = schema["enum"].as_array() {
        if !options.contains(value) {
            return false;
        }
    }
    if let Some(kinds) = schema["type"].as_array() {
        return kinds.iter().any(|kind| {
            let mut branch = schema.clone();
            branch["type"] = kind.clone();
            accepts(&branch, value, definitions, depth + 1)
        });
    }
    let Some(kind) = schema["type"].as_str() else {
        return false;
    };
    match kind {
        "null" => value.is_null(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "integer" => value.is_i64() || value.is_u64(),
        "array" => value.as_array().is_some_and(|values| {
            values
                .iter()
                .all(|v| accepts(&schema["items"], v, definitions, depth + 1))
        }),
        "object" => value.as_object().is_some_and(|values| {
            let required = schema["required"].as_array().cloned().unwrap_or_default();
            required
                .iter()
                .all(|k| k.as_str().is_some_and(|k| values.contains_key(k)))
                && values
                    .iter()
                    .all(|(k, v)| accepts(&schema["properties"][k], v, definitions, depth + 1))
        }),
        _ => false,
    }
}

fn validate_schema(schema: &Value) -> Result<(), String> {
    let requests = schema["oneOf"]
        .as_array()
        .ok_or("Unknown Codex request schema")?;
    let samples = [
        (
            "initialize",
            json!({"clientInfo":{"name":"blackbox-compatibility","version":"1"},"capabilities":{"experimentalApi":true}}),
        ),
        (
            "thread/read",
            json!({"threadId":"fixture","includeTurns":false}),
        ),
        (
            "thread/turns/list",
            json!({"threadId":"fixture","limit":1,"itemsView":"notLoaded","sortDirection":"desc"}),
        ),
        ("thread/queue/list", json!({"threadId":"fixture","limit":1})),
        (
            "thread/queue/delete",
            json!({"threadId":"fixture","queuedSubmissionId":"fixture"}),
        ),
        (
            "turn/steer",
            json!({"threadId":"fixture","expectedTurnId":"fixture","input":[{"type":"text","text":"fixture","text_elements":[]}]}),
        ),
    ];
    for (method, sample) in samples {
        let request = requests
            .iter()
            .find(|r| r["properties"]["method"]["enum"] == json!([method]))
            .ok_or_else(|| format!("Updated Codex no longer exposes {method}"))?;
        if !accepts(
            &request["properties"]["params"],
            &sample,
            &schema["definitions"],
            0,
        ) {
            return Err(format!(
                "Updated Codex changed the {method} request contract"
            ));
        }
    }
    Ok(())
}

fn isolated_command(cli: &Path, root: &Path) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(cli);
    command
        .env_clear()
        .env("HOME", root)
        .env("CODEX_HOME", root)
        .env("CFFIXED_USER_HOME", root)
        .env("PATH", "/usr/bin:/bin")
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}

async fn probe(cli: &Path) -> Result<(), String> {
    let temp = tempfile::Builder::new()
        .prefix("bb-compat-")
        .tempdir_in("/tmp")
        .map_err(|e| e.to_string())?;
    let root = std::fs::canonicalize(temp.path()).map_err(|e| e.to_string())?;
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700))
        .map_err(|e| e.to_string())?;
    let status = tokio::time::timeout(
        Duration::from_secs(15),
        isolated_command(cli, &root)
            .args([
                "app-server",
                "generate-json-schema",
                "--experimental",
                "--out",
            ])
            .arg(root.join("schema"))
            .status(),
    )
    .await
    .map_err(|_| "Codex compatibility schema probe timed out")?
    .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("Cannot inspect updated Codex protocol".into());
    }
    let schema: Value = serde_json::from_slice(
        &std::fs::read(root.join("schema/ClientRequest.json")).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    validate_schema(&schema)?;

    let socket = root.join("rpc.sock");
    let mut child = isolated_command(cli, &root)
        .args(["app-server", "--listen"])
        .arg(format!("unix://{}", socket.display()))
        .spawn()
        .map_err(|e| e.to_string())?;
    let result = tokio::time::timeout(Duration::from_secs(15), async {
        let stream = loop {
            if child.try_wait().map_err(|e| e.to_string())?.is_some() {
                return Err("Updated Codex exited during its isolated compatibility probe".to_string());
            }
            if let Ok(stream) = UnixStream::connect(&socket).await { break stream; }
            tokio::time::sleep(Duration::from_millis(30)).await;
        };
        let (mut ws, _) = tokio_tungstenite::client_async("ws://localhost/rpc", stream).await
            .map_err(|_| "Updated Codex local transport is incompatible")?;
        ws.send(Message::Text(json!({"id":1,"method":"initialize","params":{
            "clientInfo":{"name":"blackbox-compatibility","version":"1"},"capabilities":{"experimentalApi":true}
        }}).to_string().into())).await.map_err(|e| e.to_string())?;
        while let Some(row) = ws.next().await {
            let row = row.map_err(|e| e.to_string())?;
            if !row.is_text() { continue; }
            let reply: Value = serde_json::from_str(row.to_text().map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
            if reply["id"] == 1 {
                if reply["result"]["codexHome"].as_str().map(Path::new) != Some(root.as_path()) {
                    return Err("Updated Codex did not confirm the isolated compatibility home".into());
                }
                ws.close(None).await.map_err(|e| e.to_string())?;
                return Ok(());
            }
        }
        Err("Updated Codex closed its compatibility handshake".into())
    }).await.map_err(|_| "Codex compatibility transport probe timed out".to_string()).and_then(|v| v);
    let _ = child.kill().await;
    let _ = child.wait().await;
    result
}

/// Called both by maintenance and by the desktop launcher, covering an update
/// immediately followed by a restart before the next maintenance interval.
pub(crate) async fn refresh_profile(path: &Path) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or("Missing Codex compatibility directory")?;
    private(parent, true)?;
    private(path, false)?;
    let lock_path = parent.join("compatibility.lock");
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&lock_path)
        .map_err(|e| e.to_string())?;
    private(&lock_path, false)?;
    let lock = tokio::task::spawn_blocking(move || {
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) } != 0 {
            return Err("Cannot lock Codex compatibility validation".to_string());
        }
        Ok(lock)
    })
    .await
    .map_err(|e| e.to_string())??;
    private(path, false)?;
    let original = std::fs::read(path).map_err(|e| e.to_string())?;
    let mut profile: Value =
        serde_json::from_slice(&original).map_err(|_| "Invalid Codex relay profile")?;
    if profile["version"] != 1 {
        return Err("Unknown Codex relay profile version".into());
    }
    let cli = PathBuf::from(profile["cli"].as_str().ok_or("Missing Codex CLI")?);
    let digest = cli_digest(&cli)?;
    if profile["cliSha256"].as_str() == Some(&digest) {
        return Ok(());
    }
    let desktop = PathBuf::from(
        profile["desktopExecutable"]
            .as_str()
            .ok_or("Missing Codex desktop")?,
    );
    let app = bundle_for(&desktop, &cli)?;
    crate::codex_queue::verify_signature(&app, Some("com.openai.codex")).await?;
    crate::codex_queue::verify_signature(&cli, None).await?;
    probe(&cli).await?;
    if cli_digest(&cli)? != digest || std::fs::read(path).map_err(|e| e.to_string())? != original {
        return Err(
            "Codex changed during compatibility validation; retry after the update completes"
                .into(),
        );
    }
    profile["cliSha256"] = json!(digest);
    crate::codex_reconnect::write_changed(
        path,
        &serde_json::to_vec_pretty(&profile).map_err(|e| e.to_string())?,
        0o600,
        parent,
    )?;
    drop(lock);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_required_fields_and_changed_input_shapes() {
        let schema = json!({"type":"object","properties":{"threadId":{"type":"string"}},"required":["threadId"]});
        assert!(accepts(&schema, &json!({"threadId":"id"}), &Value::Null, 0));
        assert!(!accepts(&schema, &json!({"threadId":3}), &Value::Null, 0));
        let mut changed = schema.clone();
        changed["required"] = json!(["threadId", "newRequirement"]);
        assert!(!accepts(
            &changed,
            &json!({"threadId":"id"}),
            &Value::Null,
            0
        ));
        assert!(validate_schema(&json!({"oneOf":[]})).is_err());
        let nullable = json!({"type":["integer","null"]});
        assert!(accepts(&nullable, &json!(1), &Value::Null, 0));
        assert!(accepts(&nullable, &Value::Null, &Value::Null, 0));
        assert!(!accepts(&nullable, &json!("1"), &Value::Null, 0));
    }

    #[tokio::test]
    async fn failed_update_keeps_the_previous_profile() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = temp.path().join("profile.json");
        let cli = temp.path().join("codex");
        std::fs::write(&cli, b"untrusted").unwrap();
        let original = serde_json::to_vec(&json!({"version":1,"cli":cli,"cliSha256":"old", "desktopExecutable":"/Applications/Other.app/Contents/MacOS/ChatGPT"})).unwrap();
        std::fs::write(&path, &original).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(refresh_profile(&path)
            .await
            .unwrap_err()
            .contains("authorized desktop bundle"));
        assert_eq!(std::fs::read(path).unwrap(), original);
    }

    #[tokio::test]
    #[ignore = "explicit isolated probe of the installed signed Codex CLI; no model requests"]
    async fn installed_update_revalidates_and_preserves_runtime_options() {
        let root =
            PathBuf::from(std::env::var("BLACKBOX_DEV_PROFILE_ROOT").expect("isolated profile"));
        assert!(root.join(".blackbox-dev-isolated-profile").is_file());
        let temp = tempfile::tempdir_in(root).unwrap();
        std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = temp.path().join("profile.json");
        let cli = Path::new("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
        let profile = json!({"version":1,"cli":cli,"cliSha256":"previous-version", "desktopExecutable":"/Applications/ChatGPT.app/Contents/MacOS/ChatGPT", "codexHome":temp.path(), "additionalArgs":[], "additionalEnv":{"preserved":"value"}});
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(&path, serde_json::to_vec(&profile).unwrap()).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        refresh_profile(&path).await.unwrap();
        let result: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(result["cliSha256"], cli_digest(cli).unwrap());
        assert_eq!(result["additionalEnv"], profile["additionalEnv"]);
        assert_eq!(result["codexHome"], profile["codexHome"]);
        let count = std::fs::read_dir(temp.path()).unwrap().count();
        refresh_profile(&path).await.unwrap();
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), count);
    }
}
