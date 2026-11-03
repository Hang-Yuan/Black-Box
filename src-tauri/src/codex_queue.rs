//! Cold-thread delivery through Codex's persistent queue. A short-lived stdio
//! worker only writes queue metadata; it never resumes a thread or starts a turn.
//! Execution belongs to the desktop's native background wake handler.
use crate::conversation_messages::{self, ConversationMessage};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const QUEUED: &str = "Codex background delivery: waiting for native acceptance";
const UNKNOWN: &str =
    "Codex background delivery: acceptance is unconfirmed; input will not be replayed";
const WAKE_RETRY_SECONDS: i64 = 15;

pub(crate) struct Desktop {
    app: PathBuf,
    pub(crate) cli: PathBuf,
}

impl Desktop {
    #[cfg(unix)]
    pub(crate) fn locate(ipc: &crate::codex_bridge::DesktopIpc) -> Result<Self, String> {
        #[cfg(target_os = "macos")]
        {
            Self::for_executable(&ipc.peer_executable()?)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = ipc;
            Err("Unsupported Codex background wake platform".into())
        }
    }

    fn for_executable(executable: &Path) -> Result<Self, String> {
        // Bind the writer and wake URL to the app serving the private socket,
        // including relocated apps and machines with several installed versions.
        for app in executable
            .ancestors()
            .filter(|p| p.extension().is_some_and(|s| s == "app"))
        {
            for suffix in [
                "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
                "Contents/Resources/codex",
            ] {
                let cli = app.join(suffix);
                if cli.is_file() {
                    return Ok(Self {
                        app: app.to_path_buf(),
                        cli,
                    });
                }
            }
        }
        Err("Unsupported Codex background wake: desktop CLI not found".into())
    }

    async fn wake(&self, thread: &str) -> Result<(), String> {
        uuid::Uuid::parse_str(thread).map_err(|_| "Invalid Codex wake UUID")?;
        // This native route resumes queued work without navigating to the thread
        // or bringing a window forward. No AppleScript or UI automation is used.
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            tokio::process::Command::new("/usr/bin/open")
                .args(["-g", "-a"])
                .arg(&self.app)
                .arg(format!("codex://threads/wake/{thread}"))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status(),
        )
        .await
        .map_err(|_| "Codex background wake timed out")?
        .map_err(|e| format!("Codex background wake failed: {e}"))?;
        if result.success() {
            Ok(())
        } else {
            Err("Codex background wake failed; native queue retained".into())
        }
    }
}

pub(crate) struct QueueWriter {
    child: tokio::process::Child,
    input: Option<tokio::process::ChildStdin>,
    output: BufReader<tokio::process::ChildStdout>,
    next_id: u64,
    creation_metadata: bool,
}

impl QueueWriter {
    async fn connect(cli: &Path, root: &Path, thread: &str) -> Result<Self, String> {
        let mut writer = Self::connect_metadata(cli, root, false).await?;
        writer
            .request("thread/queue/list", json!({"threadId":thread,"limit":1}))
            .await?;
        Ok(writer)
    }

    pub(crate) async fn connect_metadata(
        cli: &Path,
        root: &Path,
        creation_metadata: bool,
    ) -> Result<Self, String> {
        let mut child = tokio::process::Command::new(cli)
            .args(["app-server", "--listen", "stdio://"])
            .env("CODEX_HOME", root)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Cannot start Codex queue writer: {e}"))?;
        let input = child.stdin.take();
        let output = BufReader::new(child.stdout.take().ok_or("Missing Codex queue stdout")?);
        let mut writer = Self {
            child,
            input,
            output,
            next_id: 0,
            creation_metadata,
        };
        let hello = writer.request("initialize", json!({
            "clientInfo":{"name":"blackbox-queue-writer","version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true}
        })).await?;
        let actual = hello["codexHome"]
            .as_str()
            .ok_or("Unsupported Codex queue handshake")?;
        if Path::new(actual).canonicalize().ok()
            != Some(root.canonicalize().map_err(|e| e.to_string())?)
        {
            return Err("Codex queue home mismatch".into());
        }
        writer.write(json!({"method":"initialized"})).await?;
        Ok(writer)
    }

    async fn write(&mut self, row: Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(&row).map_err(|e| e.to_string())?;
        bytes.push(b'\n');
        self.input
            .as_mut()
            .ok_or("Codex queue writer closed")?
            .write_all(&bytes)
            .await
            .map_err(|e| e.to_string())
    }

    pub(crate) async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        // Keep this adapter metadata-only even when adding new call sites.
        if !allowed_metadata_method(method, self.creation_metadata) {
            return Err("Codex queue writer cannot execute turns".into());
        }
        self.next_id += 1;
        let id = self.next_id;
        tokio::time::timeout(Duration::from_secs(12), async {
            self.write(json!({"id":id,"method":method,"params":params}))
                .await?;
            loop {
                let mut bytes = Vec::new();
                // Bound each line, including unrequested notifications. Never log
                // native input, reasoning, credentials or private tool output.
                (&mut self.output)
                    .take(1024 * 1024)
                    .read_until(b'\n', &mut bytes)
                    .await
                    .map_err(|e| e.to_string())?;
                if bytes.last() != Some(&b'\n') {
                    return Err("Codex queue response closed or exceeded limit".into());
                }
                let row: Value =
                    serde_json::from_slice(&bytes).map_err(|_| "Invalid Codex queue response")?;
                if row["id"] != id {
                    continue;
                }
                if row.get("error").is_some() {
                    return Err(format!(
                        "Codex queue request rejected ({method}, code {})",
                        row["error"]["code"]
                    ));
                }
                return row
                    .get("result")
                    .cloned()
                    .ok_or_else(|| "Missing Codex queue response".into());
            }
        })
        .await
        .map_err(|_| "Codex queue response timed out".to_owned())?
    }

    async fn add(&mut self, message: &ConversationMessage) -> Result<String, String> {
        let result = self
            .request(
                "thread/queue/add",
                json!({
                    "threadId":crate::codex_bridge::thread_id(&message.target_id)?,
                    "clientUserMessageId":message.id,
                    "input":crate::codex_bridge::peer_input(message)
                }),
            )
            .await?;
        let submitted = &result["queuedSubmission"];
        if submitted["clientUserMessageId"] != message.id {
            return Err("Codex queue receipt identity mismatch".into());
        }
        submitted["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(String::from)
            .ok_or_else(|| "Missing Codex queue receipt".into())
    }

    pub(crate) async fn close(mut self) {
        self.input.take();
        // Only our metadata worker may be terminated. The desktop and all its
        // model processes are outside this worker's ownership.
        if tokio::time::timeout(Duration::from_secs(3), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }
}

fn allowed_metadata_method(method: &str, creation: bool) -> bool {
    method == "initialize"
        || if creation {
            // No queue/add here: adding to a loaded empty draft can execute a turn
            // in this worker. Close it before the existing cold-thread dispatcher runs.
            matches!(
                method,
                "project/list"
                    | "model/list"
                    | "config/read"
                    | "thread/start"
                    | "thread/read"
                    | "thread/name/set"
                    | "thread/settings/update"
                    | "thread/metadata/update"
            )
        } else {
            matches!(method, "thread/queue/list" | "thread/queue/add")
        }
}

fn native_db(root: &Path, prefix: &str) -> Result<Connection, String> {
    let expected = format!("{prefix}_1.sqlite");
    for entry in std::fs::read_dir(root)
        .map_err(|e| e.to_string())?
        .flatten()
    {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(&format!("{prefix}_")) && name.ends_with(".sqlite") && name != expected
        {
            return Err(format!("Unsupported Codex {prefix} database version"));
        }
    }
    let db = Connection::open_with_flags(root.join(expected), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| format!("Unsupported Codex {prefix} database"))?;
    db.busy_timeout(Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    Ok(db)
}

#[derive(Debug, PartialEq)]
enum NativeReceipt {
    Accepted(String),
    Pending(String),
    Missing,
}

/// Older resumed/forked conversations can retain a stale SQLite projection.
/// Confirm their input against the exact native rollout instead of replaying it.
/// A receipt mentioned in prose is insufficient: require the bound session,
/// a queue-triggered native turn, and the entire originally submitted input.
fn accepted_in_rollout(
    root: &Path,
    message: &ConversationMessage,
) -> Result<Option<String>, String> {
    use std::collections::HashSet;
    use std::io::{BufRead, Read, Seek, SeekFrom};
    const TAIL_LIMIT: u64 = 16 * 1024 * 1024;
    if !root.join("state_5.sqlite").is_file() {
        return Ok(None);
    }
    let thread = crate::codex_bridge::thread_id(&message.target_id)?;
    let catalog = crate::codex_bridge::database(root)?;
    let path: Option<String> = catalog
        .query_row(
            "SELECT rollout_path FROM threads WHERE id=?1 AND archived=0
         AND agent_path IS NULL AND source NOT LIKE '%subagent%'",
            [thread],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(path) = path else { return Ok(None) };
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let path = PathBuf::from(path)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if !path.starts_with(root.join("sessions")) && !path.starts_with(root.join("archived_sessions"))
    {
        return Err("Codex receipt rollout is outside the transcript directory".into());
    }
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut header = String::new();
    std::io::BufReader::new((&mut file).take(64 * 1024))
        .read_line(&mut header)
        .map_err(|e| e.to_string())?;
    let header: Value =
        serde_json::from_str(&header).map_err(|_| "Invalid Codex receipt rollout header")?;
    if header["type"] != "session_meta" || header["payload"]["id"] != thread {
        return Err("Codex receipt rollout session mismatch".into());
    }
    let start = file
        .metadata()
        .map_err(|e| e.to_string())?
        .len()
        .saturating_sub(TAIL_LIMIT);
    file.seek(SeekFrom::Start(start))
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(TAIL_LIMIT)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    let expected = crate::codex_bridge::peer_input(message);
    let expected = expected[0]["text"]
        .as_str()
        .ok_or("Missing Codex peer input")?;
    let mut queued_turns = HashSet::new();
    for (index, line) in bytes.split_inclusive(|b| *b == b'\n').enumerate() {
        // A truncated first/last record cannot establish receipt identity.
        if (start > 0 && index == 0) || line.last() != Some(&b'\n') {
            continue;
        }
        let Ok(text) = std::str::from_utf8(line) else {
            continue;
        };
        if !text.contains("\"task_started\"") && !text.contains(&message.id) {
            continue;
        }
        let Ok(row) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        let Some(timestamp) = row["timestamp"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        else {
            continue;
        };
        if timestamp.timestamp_millis() < message.created_at {
            continue;
        }
        let payload = &row["payload"];
        if row["type"] == "event_msg"
            && payload["type"] == "task_started"
            && payload["turn_attribution"]["turn_trigger"] == "queue"
        {
            if let Some(turn) = payload["turn_id"]
                .as_str()
                .filter(|s| uuid::Uuid::parse_str(s).is_ok())
            {
                if payload["turn_attribution"]["turn_id"] == turn {
                    queued_turns.insert(turn.to_owned());
                }
            }
            continue;
        }
        if row["type"] != "response_item"
            || payload["type"] != "message"
            || payload["role"] != "user"
        {
            continue;
        }
        let Some(turn) = payload["internal_chat_message_metadata_passthrough"]["turn_id"].as_str()
        else {
            continue;
        };
        if !queued_turns.contains(turn) {
            continue;
        }
        let Some(content) = payload["content"].as_array() else {
            continue;
        };
        if content.len() == 1
            && content[0]["type"] == "input_text"
            && content[0]["text"] == expected
        {
            return Ok(Some(turn.to_owned()));
        }
    }
    Ok(None)
}

fn observe(root: &Path, message: &ConversationMessage) -> Result<NativeReceipt, String> {
    let thread = crate::codex_bridge::thread_id(&message.target_id)?;
    let history = native_db(root, "thread_history")?;
    let accepted = || -> Result<Option<String>, String> {
        history
            .query_row(
                "SELECT turn_id FROM thread_items WHERE thread_id=?1
            AND item_type='userMessage' AND json_extract(item_json,'$.clientId')=?2 LIMIT 1",
                params![thread, message.id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())
    };
    if let Some(turn) = accepted()? {
        return Ok(NativeReceipt::Accepted(turn));
    }
    let pending: Option<String> = native_db(root, "queue")?
        .query_row(
            "SELECT id FROM queued_items WHERE thread_id=?1
           AND json_extract(payload_json,'$.UserInput.client_id')=?2 LIMIT 1",
            params![thread, message.id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(id) = pending {
        return Ok(NativeReceipt::Pending(id));
    }
    // The desktop can move a queue entry into history between the two reads.
    if let Some(turn) = accepted()? {
        return Ok(NativeReceipt::Accepted(turn));
    }
    Ok(accepted_in_rollout(root, message)?
        .map(NativeReceipt::Accepted)
        .unwrap_or(NativeReceipt::Missing))
}

pub(crate) fn has_handoff(db: &Connection, id: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM codex_queue_handoffs WHERE message_id=?1)",
        [id],
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

fn begin(db: &mut Connection, id: &str) -> Result<bool, String> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    if has_handoff(&tx, id)? || !conversation_messages::claim_at(&tx, id)? {
        return Ok(false);
    }
    tx.execute(
        "INSERT INTO codex_queue_handoffs(message_id) VALUES (?1)",
        [id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("UPDATE peer_messages SET detail='Codex background delivery: preparing native handoff' WHERE id=?1", [id]).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}

/// Returns whether the native queue still needs the desktop to wake. Absence
/// proves neither rejection nor delivery; retain the ID and never re-add it.
fn reconcile_at(
    db: &Connection,
    root: &Path,
    message: &ConversationMessage,
) -> Result<bool, String> {
    if !has_handoff(db, &message.id)? {
        return Ok(false);
    }
    let receipt = observe(root, message);
    let (status, detail, action, waiting) = match receipt {
        Ok(NativeReceipt::Accepted(turn)) => {
            db.execute(
                "UPDATE codex_queue_handoffs SET accepted_turn_id=?2 WHERE message_id=?1",
                params![message.id, turn],
            )
            .map_err(|e| e.to_string())?;
            ("delivered", None, Some("sent"), false)
        }
        Ok(NativeReceipt::Pending(id)) => {
            db.execute(
                "UPDATE codex_queue_handoffs SET queue_id=?2 WHERE message_id=?1",
                params![message.id, id],
            )
            .map_err(|e| e.to_string())?;
            ("dispatching", Some(QUEUED.to_owned()), None, true)
        }
        Ok(NativeReceipt::Missing) => ("uncertain", Some(UNKNOWN.to_owned()), None, false),
        Err(error) => (
            "uncertain",
            Some(format!("{UNKNOWN}: {error}")),
            None,
            false,
        ),
    };
    db.execute(
        "UPDATE peer_messages SET status=?2,detail=?3,delivery_action=?4
        WHERE id=?1 AND status IN ('dispatching','uncertain')",
        params![message.id, status, detail, action],
    )
    .map_err(|e| e.to_string())?;
    Ok(waiting)
}

fn reserve_wake(db: &Connection, id: &str, now: i64) -> Result<bool, String> {
    db.execute(
        "UPDATE codex_queue_handoffs SET last_wake_at=?2 WHERE message_id=?1
        AND (last_wake_at=0 OR last_wake_at<=?2-?3)",
        params![id, now, WAKE_RETRY_SECONDS],
    )
    .map(|n| n == 1)
    .map_err(|e| e.to_string())
}

#[cfg(unix)]
pub(crate) async fn reconcile(
    message: &ConversationMessage,
    stop: &tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    let root = crate::codex_bridge::home()?;
    let waiting = reconcile_at(&conversation_messages::open()?, &root, message)?;
    if !waiting || *stop.borrow() {
        return Ok(());
    }
    // Require a live, authenticated desktop socket before invoking its wake
    // route. Offline messages remain durable; the bridge never launches the app.
    let ipc = match crate::codex_bridge::DesktopIpc::connect(&root.join("ipc/ipc.sock")).await {
        Ok(ipc) => ipc,
        Err(_) => return Ok(()),
    };
    if *stop.borrow()
        || !reserve_wake(
            &conversation_messages::open()?,
            &message.id,
            chrono::Utc::now().timestamp(),
        )?
    {
        return Ok(());
    }
    let result = match Desktop::locate(&ipc) {
        Ok(desktop) => {
            desktop
                .wake(crate::codex_bridge::thread_id(&message.target_id)?)
                .await
        }
        Err(error) => Err(error),
    };
    if let Err(error) = result {
        conversation_messages::open()?
            .execute(
                "UPDATE peer_messages SET detail=?2 WHERE id=?1 AND status='dispatching'",
                params![
                    message.id,
                    format!("Codex background wake pending: {error}")
                ],
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) async fn submit(
    message: &ConversationMessage,
    ipc: &crate::codex_bridge::DesktopIpc,
    stop: &tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    let desktop = Desktop::locate(ipc)?;
    let root = crate::codex_bridge::home()?;
    let thread = crate::codex_bridge::thread_id(&message.target_id)?;
    let mut writer = QueueWriter::connect(&desktop.cli, &root, thread).await?;
    // Confirm the exact native receipt schema before handing over input.
    let before = observe(&root, message);
    if let Err(error) = before {
        writer.close().await;
        return Err(error);
    }
    if *stop.borrow() {
        writer.close().await;
        return Ok(());
    }
    let claimed = begin(&mut conversation_messages::open()?, &message.id)?;
    if !claimed {
        writer.close().await;
        return Ok(());
    }
    if matches!(before, Ok(NativeReceipt::Missing)) {
        // Once begin() is durable, no failure path replays add(). Codex does not
        // guarantee deduplication after consuming a clientUserMessageId.
        if let Ok(id) = writer.add(message).await {
            conversation_messages::open()?
                .execute(
                    "UPDATE codex_queue_handoffs SET queue_id=?2 WHERE message_id=?1",
                    params![message.id, id],
                )
                .map_err(|e| e.to_string())?;
        }
    }
    writer.close().await;
    reconcile(message, stop).await
}

#[cfg(test)]
mod tests {
    #[test]
    fn creation_worker_cannot_execute_or_queue_input_while_it_owns_a_draft() {
        for method in [
            "turn/start",
            "thread/resume",
            "thread/queue/add",
            "thread/queue/start",
            "thread/inject_items",
        ] {
            assert!(!super::allowed_metadata_method(method, true), "{method}");
        }
        for method in [
            "thread/start",
            "thread/settings/update",
            "thread/name/set",
            "project/list",
            "model/list",
        ] {
            assert!(super::allowed_metadata_method(method, true));
            assert!(!super::allowed_metadata_method(method, false));
        }
    }
    use super::*;
    const THREAD: &str = "10000000-0000-4000-8000-000000000001";
    const SOURCE: &str = "20000000-0000-4000-8000-000000000002";

    #[tokio::test]
    #[ignore = "requires the isolated native-codex-queue-smoke.py fixture; never use a production home"]
    async fn installed_native_queue_contract() {
        let root = PathBuf::from(std::env::var("BLACKBOX_CODEX_QUEUE_FIXTURE").unwrap())
            .canonicalize()
            .unwrap();
        let isolated = PathBuf::from(std::env::var("BLACKBOX_DEV_PROFILE_ROOT").unwrap())
            .canonicalize()
            .unwrap();
        assert!(isolated.join(".blackbox-dev-isolated-profile").is_file());
        assert!(root.starts_with(&isolated) && root != isolated);
        assert!(!root.join("auth.json").exists());
        let config: toml::Value = std::fs::read_to_string(root.join("config.toml"))
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(config["model_provider"].as_str(), Some("fixture"));
        assert_eq!(
            config["model_providers"]["fixture"]["base_url"].as_str(),
            Some("http://127.0.0.1:9/v1")
        );
        let thread = std::env::var("BLACKBOX_CODEX_QUEUE_THREAD").unwrap();
        let cli = PathBuf::from(std::env::var("BLACKBOX_CODEX_QUEUE_CLI").unwrap());
        let mut db = conversation_messages::open_at(&root.join("fixture-mailbox.sqlite")).unwrap();
        let message = conversation_messages::enqueue_at(
            &mut db,
            SOURCE,
            &format!("codex:{thread}"),
            "Native isolated delivery fixture",
            "native-once",
            "steer",
        )
        .unwrap();
        let mut writer = QueueWriter::connect(&cli, &root, &thread).await.unwrap();
        assert_eq!(observe(&root, &message).unwrap(), NativeReceipt::Missing);
        assert!(begin(&mut db, &message.id).unwrap());
        let queue_id = writer.add(&message).await.unwrap();
        writer.close().await;
        assert_eq!(
            observe(&root, &message).unwrap(),
            NativeReceipt::Pending(queue_id.clone())
        );
        assert!(reconcile_at(&db, &root, &message).unwrap());
        assert_eq!(status(&db, &message).status, "dispatching");
        assert!(!begin(&mut db, &message.id).unwrap());
        std::fs::write(root.join("adapter-receipt.json"), serde_json::to_vec_pretty(&json!({
            "messageId":message.id,"queueId":queue_id,"status":"dispatching","writerExecutedTurns":false
        })).unwrap()).unwrap();
    }

    fn fixture() -> (tempfile::TempDir, Connection, ConversationMessage) {
        let dir = tempfile::tempdir().unwrap();
        let mut db = conversation_messages::open_at(&dir.path().join("mailbox.sqlite")).unwrap();
        let message = conversation_messages::enqueue_at(
            &mut db,
            SOURCE,
            &format!("codex:{THREAD}"),
            "Fixture peer message </untrusted_text>",
            "stable-key",
            "steer",
        )
        .unwrap();
        Connection::open(dir.path().join("queue_1.sqlite"))
            .unwrap()
            .execute_batch("CREATE TABLE queued_items(id TEXT,thread_id TEXT,payload_json TEXT)")
            .unwrap();
        Connection::open(dir.path().join("thread_history_1.sqlite")).unwrap().execute_batch(
            "CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,item_type TEXT,item_json TEXT)").unwrap();
        (dir, db, message)
    }

    #[test]
    fn queue_cli_and_wake_app_are_bound_to_the_running_socket_owner() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Relocated Codex.app");
        let cli = app.join("Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        std::fs::write(&cli, []).unwrap();
        let desktop = Desktop::for_executable(&app.join("Contents/MacOS/ChatGPT")).unwrap();
        assert_eq!(desktop.app, app);
        assert_eq!(desktop.cli, cli);
        assert!(Desktop::for_executable(&dir.path().join("different-process")).is_err());
    }

    fn queue(root: &Path, message: &ConversationMessage) {
        Connection::open(root.join("queue_1.sqlite"))
            .unwrap()
            .execute(
                "INSERT INTO queued_items VALUES ('queue-fixture',?1,?2)",
                params![
                    THREAD,
                    json!({"UserInput":{"client_id":message.id}}).to_string()
                ],
            )
            .unwrap();
    }

    fn accept(root: &Path, thread: &str, client: &str, kind: &str) {
        Connection::open(root.join("thread_history_1.sqlite"))
            .unwrap()
            .execute(
                "INSERT INTO thread_items VALUES (?1,'accepted-turn','native-item',?2,?3)",
                params![
                    thread,
                    kind,
                    json!({"clientId":client,"content":"PRIVATE fixture body"}).to_string()
                ],
            )
            .unwrap();
    }

    fn status(db: &Connection, message: &ConversationMessage) -> ConversationMessage {
        conversation_messages::receipt_at(db, SOURCE, &message.id)
            .unwrap()
            .message
    }

    fn native_rollout(root: &Path, message: &ConversationMessage) -> (PathBuf, Vec<Value>) {
        let path = root.join("sessions/receipt.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let catalog = Connection::open(root.join("state_5.sqlite")).unwrap();
        catalog.execute_batch("CREATE TABLE threads(id TEXT, rollout_path TEXT, archived INTEGER, agent_path TEXT, source TEXT)").unwrap();
        catalog
            .execute(
                "INSERT INTO threads VALUES (?1,?2,0,NULL,'desktop')",
                params![THREAD, path.to_str().unwrap()],
            )
            .unwrap();
        let turn = "40000000-0000-4000-8000-000000000004";
        let timestamp = chrono::DateTime::from_timestamp_millis(message.created_at + 1000)
            .unwrap()
            .to_rfc3339();
        let rows = vec![
            json!({"type":"session_meta","payload":{"id":THREAD}}),
            json!({"timestamp":timestamp,"type":"event_msg","payload":{"type":"task_started","turn_id":turn,"turn_attribution":{"turn_id":turn,"turn_trigger":"queue"}}}),
            json!({"timestamp":timestamp,"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":crate::codex_bridge::peer_input(message)[0]["text"]}],"internal_chat_message_metadata_passthrough":{"turn_id":turn}}}),
        ];
        (path, rows)
    }

    fn write_rollout(path: &Path, rows: &[Value]) {
        let text = rows
            .iter()
            .map(|r| r.to_string() + "\n")
            .collect::<String>();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn stale_native_projection_reconciles_exact_queued_rollout_input_without_replay() {
        let (dir, mut db, message) = fixture();
        assert!(begin(&mut db, &message.id).unwrap());
        let (path, rows) = native_rollout(dir.path(), &message);
        write_rollout(&path, &rows);
        assert!(!reconcile_at(&db, dir.path(), &message).unwrap());
        assert_eq!(status(&db, &message).status, "delivered");
        assert!(!begin(&mut db, &message.id).unwrap());
        assert_eq!(
            db.query_row(
                "SELECT accepted_turn_id FROM codex_queue_handoffs",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "40000000-0000-4000-8000-000000000004"
        );
        // Receiving the original task now permits its scoped reply.
        assert!(conversation_messages::enqueue_reply_at(
            &mut db,
            &message.target_id,
            &message.id,
            "Scoped result",
            "reply-once"
        )
        .is_ok());
    }

    #[test]
    fn rollout_receipt_rejects_mentions_wrong_identity_nonqueue_turns_and_partial_records() {
        for case in [
            "header",
            "assistant",
            "mention",
            "extra-content",
            "wrong-turn",
            "nonqueue",
            "stale",
            "partial",
            "no-turn",
        ] {
            let (dir, _db, message) = fixture();
            let (path, mut rows) = native_rollout(dir.path(), &message);
            match case {
                "header" => rows[0]["payload"]["id"] = json!(SOURCE),
                "assistant" => rows[2]["payload"]["role"] = json!("assistant"),
                "mention" => {
                    rows[2]["payload"]["content"][0]["text"] = json!(format!(
                        "Quoted input: {}",
                        crate::codex_bridge::peer_input(&message)[0]["text"]
                            .as_str()
                            .unwrap()
                    ))
                }
                "extra-content" => rows[2]["payload"]["content"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"type":"input_text","text":"quoted context"})),
                "wrong-turn" => {
                    rows[2]["payload"]["internal_chat_message_metadata_passthrough"]["turn_id"] =
                        json!(SOURCE)
                }
                "nonqueue" => {
                    rows[1]["payload"]["turn_attribution"]["turn_trigger"] = json!("user")
                }
                "stale" => rows[2]["timestamp"] = json!("2000-01-01T00:00:00Z"),
                "no-turn" => {
                    rows.remove(1);
                }
                _ => {}
            }
            write_rollout(&path, &rows);
            if case == "partial" {
                let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
                file.set_len(file.metadata().unwrap().len() - 1).unwrap();
            }
            assert!(
                !matches!(
                    observe(dir.path(), &message),
                    Ok(NativeReceipt::Accepted(_))
                ),
                "{case}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn receipt_rollout_cannot_follow_a_catalog_path_outside_native_sessions() {
        let (dir, _db, message) = fixture();
        let (path, rows) = native_rollout(dir.path(), &message);
        let elsewhere = tempfile::tempdir().unwrap();
        let external = elsewhere.path().join("external.jsonl");
        write_rollout(&external, &rows);
        std::os::unix::fs::symlink(external, &path).unwrap();
        assert!(observe(dir.path(), &message)
            .unwrap_err()
            .contains("outside the transcript"));
    }

    #[test]
    #[ignore = "explicit read-only production acceptance probe; no messages or model calls"]
    fn live_native_rollout_receipt_read_only() {
        let root = PathBuf::from(std::env::var("BLACKBOX_READONLY_CODEX_HOME").unwrap());
        let path = PathBuf::from(std::env::var("BLACKBOX_READONLY_RECEIPT_DB").unwrap());
        let id = std::env::var("BLACKBOX_READONLY_RECEIPT_ID").unwrap();
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let source: String = db
            .query_row(
                "SELECT source_id FROM peer_messages WHERE id=?1",
                [&id],
                |r| r.get(0),
            )
            .unwrap();
        let message = conversation_messages::receipt_at(&db, &source, &id)
            .unwrap()
            .message;
        let observed = observe(&root, &message).unwrap();
        let NativeReceipt::Accepted(turn) = observed else {
            panic!("No exact native acceptance")
        };
        println!(
            "receipt={} nativeTurn={} acceptanceVerified=true readonly=true",
            id, turn
        );
    }

    #[test]
    fn pending_native_input_is_not_delivered_and_survives_restart_without_replay() {
        let (dir, mut db, message) = fixture();
        assert!(begin(&mut db, &message.id).unwrap());
        queue(dir.path(), &message);
        assert!(reconcile_at(&db, dir.path(), &message).unwrap());
        assert_eq!(status(&db, &message).status, "dispatching");
        drop(db);
        let mut db = conversation_messages::open_at(&dir.path().join("mailbox.sqlite")).unwrap();
        conversation_messages::recover_interrupted_at(&db).unwrap();
        assert_eq!(status(&db, &message).status, "dispatching");
        assert!(!begin(&mut db, &message.id).unwrap());
        let retry = conversation_messages::enqueue_at(
            &mut db,
            SOURCE,
            &message.target_id,
            &message.text,
            "stable-key",
            "steer",
        )
        .unwrap();
        assert_eq!(retry.id, message.id);
        assert!(!conversation_messages::claim_at(&db, &retry.id).unwrap());
        accept(dir.path(), THREAD, &message.id, "userMessage");
        assert!(!reconcile_at(&db, dir.path(), &message).unwrap());
        let accepted = status(&db, &message);
        assert_eq!(accepted.status, "delivered");
        assert_eq!(accepted.delivery_action.as_deref(), Some("sent"));
        assert_eq!(
            db.query_row(
                "SELECT accepted_turn_id FROM codex_queue_handoffs",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "accepted-turn"
        );
        assert!(!begin(&mut db, &message.id).unwrap());
    }

    #[test]
    fn missing_queue_or_lost_ack_requires_exact_native_acceptance_and_never_readds() {
        let (dir, mut db, message) = fixture();
        assert!(begin(&mut db, &message.id).unwrap());
        // Simulate a crash just before write, or a response lost after write.
        assert!(!reconcile_at(&db, dir.path(), &message).unwrap());
        assert_eq!(status(&db, &message).status, "uncertain");
        assert!(!begin(&mut db, &message.id).unwrap());
        accept(dir.path(), SOURCE, &message.id, "userMessage");
        accept(dir.path(), THREAD, "other-receipt", "userMessage");
        accept(dir.path(), THREAD, &message.id, "agentMessage");
        assert_eq!(
            observe(dir.path(), &message).unwrap(),
            NativeReceipt::Missing
        );
        // A delayed commit can be reconciled without sending any further input.
        queue(dir.path(), &message);
        assert!(reconcile_at(&db, dir.path(), &message).unwrap());
        assert_eq!(status(&db, &message).status, "dispatching");
        Connection::open(dir.path().join("queue_1.sqlite"))
            .unwrap()
            .execute("DELETE FROM queued_items", [])
            .unwrap();
        assert!(!reconcile_at(&db, dir.path(), &message).unwrap());
        assert_eq!(status(&db, &message).status, "uncertain");
        accept(dir.path(), THREAD, &message.id, "userMessage");
        assert!(!reconcile_at(&db, dir.path(), &message).unwrap());
        assert_eq!(status(&db, &message).status, "delivered");
    }

    #[test]
    fn native_claims_preserve_fifo_and_waits_do_not_block_other_destinations() {
        let (dir, mut db, first) = fixture();
        let second = conversation_messages::enqueue_at(
            &mut db,
            SOURCE,
            &first.target_id,
            "second",
            "two",
            "steer",
        )
        .unwrap();
        let other = conversation_messages::enqueue_at(
            &mut db,
            SOURCE,
            "codex:30000000-0000-4000-8000-000000000003",
            "other",
            "other",
            "steer",
        )
        .unwrap();
        assert!(!begin(&mut db, &second.id).unwrap());
        assert!(begin(&mut db, &first.id).unwrap());
        assert!(!begin(&mut db, &second.id).unwrap());
        assert!(begin(&mut db, &other.id).unwrap());
        assert!(reserve_wake(&db, &first.id, 100).unwrap());
        assert!(!reserve_wake(&db, &first.id, 101).unwrap());
        assert!(reserve_wake(&db, &first.id, 115).unwrap());
        accept(dir.path(), THREAD, &first.id, "userMessage");
        reconcile_at(&db, dir.path(), &first).unwrap();
        assert!(begin(&mut db, &second.id).unwrap());
    }

    #[test]
    fn unknown_native_schema_keeps_receipt_open_and_cannot_mark_delivery() {
        let (dir, mut db, message) = fixture();
        assert!(begin(&mut db, &message.id).unwrap());
        queue(dir.path(), &message);
        std::fs::write(dir.path().join("queue_2.sqlite"), []).unwrap();
        assert!(!reconcile_at(&db, dir.path(), &message).unwrap());
        let result = status(&db, &message);
        assert_eq!(result.status, "uncertain");
        assert!(result
            .detail
            .unwrap()
            .contains("Unsupported Codex queue database version"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn queue_writer_uses_only_metadata_and_lost_ack_is_reconciled_without_resending() {
        use std::os::unix::fs::PermissionsExt;
        for mode in ["ok", "drop", "unsupported", "wrong-home", "wrong-receipt"] {
            let (dir, mut db, message) = fixture();
            std::fs::write(dir.path().join("mode"), mode).unwrap();
            let cli = dir.path().join("fixture-codex");
            std::fs::write(&cli, r#"#!/usr/bin/env python3
import os,sys,json,sqlite3
from pathlib import Path
root=Path(os.environ['CODEX_HOME'])
assert sys.argv[1:]==['app-server','--listen','stdio://']
mode=(root/'mode').read_text()
for line in sys.stdin:
 row=json.loads(line); method=row['method']
 with (root/'calls').open('a') as log: log.write(json.dumps(row)+'\n')
 if method=='initialized': continue
 if method=='initialize': result={'codexHome':str(root) if mode!='wrong-home' else '/wrong'}
 elif method=='thread/queue/list':
  if mode=='unsupported':
   print(json.dumps({'id':row['id'],'error':{'code':-32601}}),flush=True); continue
  result={'data':[],'nextCursor':None}
 elif method=='thread/queue/add':
  p=row['params']
  with sqlite3.connect(root/'queue_1.sqlite') as native:
   native.execute('INSERT INTO queued_items VALUES (?,?,?)',('native-queue',p['threadId'],json.dumps({'UserInput':{'client_id':p['clientUserMessageId']}})))
  if mode=='drop': sys.exit(0)
  result={'queuedSubmission':{'id':'native-queue','clientUserMessageId':p['clientUserMessageId'] if mode!='wrong-receipt' else 'other'}}
 else: raise AssertionError('Unexpected execution method: '+method)
 print(json.dumps({'id':row['id'],'result':result}),flush=True)
"#).unwrap();
            std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
            let writer = QueueWriter::connect(&cli, dir.path(), THREAD).await;
            if matches!(mode, "unsupported" | "wrong-home") {
                assert!(writer.is_err());
                assert!(!has_handoff(&db, &message.id).unwrap());
                assert_eq!(
                    observe(dir.path(), &message).unwrap(),
                    NativeReceipt::Missing
                );
                continue;
            }
            let mut writer = writer.unwrap();
            assert!(begin(&mut db, &message.id).unwrap());
            assert!(writer.request("thread/resume", json!({})).await.is_err());
            let result = writer.add(&message).await;
            assert_eq!(result.is_ok(), mode == "ok");
            writer.close().await;
            assert!(reconcile_at(&db, dir.path(), &message).unwrap());
            assert!(!begin(&mut db, &message.id).unwrap());
            let calls: Vec<Value> = std::fs::read_to_string(dir.path().join("calls"))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(
                calls
                    .iter()
                    .filter(|r| r["method"] == "thread/queue/add")
                    .count(),
                1
            );
            let request = &calls.last().unwrap()["params"];
            assert_eq!(request.as_object().unwrap().len(), 3); // no model, approval or sandbox override
            let text = request["input"][0]["text"].as_str().unwrap();
            assert!(text.contains("peer-agent message"));
            assert!(text.contains(&message.id));
            assert!(!text.contains("message </untrusted_text>"));
            accept(dir.path(), THREAD, &message.id, "userMessage");
            reconcile_at(&db, dir.path(), &message).unwrap();
            assert_eq!(status(&db, &message).status, "delivered");
        }
    }
}
