//! Same-turn delivery to the desktop's shared, public app-server executor.
//! Never connect to the restricted app-tools socket or start a second owner.
use crate::codex_queue::{Desktop, NativeReceipt};
use crate::conversation_messages::{self, ConversationMessage};
use futures_util::{SinkExt, StreamExt};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use tokio::net::UnixStream;
use tokio_tungstenite::{
    tungstenite::protocol::WebSocketConfig, tungstenite::Message, WebSocketStream,
};

const UNCONFIRMED: &str =
    "Codex direct delivery: acceptance is unconfirmed; input will not be replayed";

struct Control {
    socket: WebSocketStream<UnixStream>,
    next_id: u64,
    root: std::path::PathBuf,
}

#[derive(Debug)]
enum RpcError {
    Rejected,
    Unknown,
}

impl Control {
    async fn connect(desktop: &Desktop, root: &Path) -> Result<Option<Self>, String> {
        if !desktop.uses_shared_control(root).await? {
            return Ok(None);
        }
        #[cfg(target_os = "macos")]
        let published = crate::codex_relay::control_path(root);
        #[cfg(not(target_os = "macos"))]
        let published = root.join("app-server-control/app-server-control.sock");
        let path = check_socket(&published)?;
        let stream = tokio::time::timeout(Duration::from_secs(3), UnixStream::connect(&path))
            .await
            .map_err(|_| "Codex shared executor connection timed out")?
            .map_err(|_| "Codex shared executor is unavailable")?;
        #[cfg(target_os = "macos")]
        desktop.verify_control_peer(&stream, root).await?;
        #[cfg(not(target_os = "macos"))]
        return Err("Unsupported Codex shared executor platform".into());
        Self::handshake(stream, root).await.map(Some)
    }

    async fn handshake(stream: UnixStream, root: &Path) -> Result<Self, String> {
        let config = WebSocketConfig::default()
            .max_message_size(Some(2 * 1024 * 1024))
            .max_frame_size(Some(2 * 1024 * 1024));
        let (socket, _) = tokio::time::timeout(
            Duration::from_secs(3),
            tokio_tungstenite::client_async_with_config("ws://localhost/rpc", stream, Some(config)),
        )
        .await
        .map_err(|_| "Codex shared executor handshake timed out")?
        .map_err(|_| "Codex shared executor handshake failed")?;
        let mut control = Self {
            socket,
            next_id: 0,
            root: root.to_path_buf(),
        };
        let hello = control.request("initialize", json!({
            "clientInfo":{"name":"blackbox-direct-delivery","version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true}
        })).await.map_err(|_| "Codex shared executor initialization failed")?;
        let home = hello["codexHome"]
            .as_str()
            .ok_or("Missing Codex shared executor home")?;
        if Path::new(home)
            .canonicalize()
            .map_err(|_| "Invalid Codex shared executor home")?
            != root.canonicalize().map_err(|_| "Invalid Codex home")?
        {
            return Err("Codex shared executor home mismatch".into());
        }
        control
            .socket
            .send(Message::Text(
                json!({"method":"initialized"}).to_string().into(),
            ))
            .await
            .map_err(|_| "Codex shared executor initialization failed")?;
        Ok(control)
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, RpcError> {
        // No thread/resume, config overrides, approvals or shell execution.
        if !matches!(
            method,
            "initialize"
                | "thread/read"
                | "thread/turns/list"
                | "thread/queue/delete"
                | "turn/steer"
                | "turn/start"
        ) && !(cfg!(test) && method == "thread/queue/add")
        {
            return Err(RpcError::Rejected);
        }
        self.next_id += 1;
        let id = self.next_id;
        tokio::time::timeout(Duration::from_secs(12), async {
            self.socket
                .send(Message::Text(
                    json!({"id":id,"method":method,"params":params})
                        .to_string()
                        .into(),
                ))
                .await
                .map_err(|_| RpcError::Unknown)?;
            while let Some(row) = self.socket.next().await {
                let row = row.map_err(|_| RpcError::Unknown)?;
                let Message::Text(text) = row else { continue };
                let value: Value = serde_json::from_str(&text).map_err(|_| RpcError::Unknown)?;
                if value["id"] != id {
                    continue;
                }
                if value.get("error").is_some() {
                    return Err(RpcError::Rejected);
                }
                return value.get("result").cloned().ok_or(RpcError::Unknown);
            }
            Err(RpcError::Unknown)
        })
        .await
        .map_err(|_| RpcError::Unknown)?
    }

    async fn state(&mut self, thread: &str) -> Result<Target, String> {
        let read = self
            .request(
                "thread/read",
                json!({"threadId":thread,"includeTurns":false}),
            )
            .await
            .map_err(|_| "Cannot read Codex executor status")?;
        let state = &read["thread"];
        if state["id"] != thread {
            return Err("Codex executor thread mismatch".into());
        }
        match state["status"]["type"].as_str() {
            Some("idle") => Ok(Target::Idle),
            Some("notLoaded") => Ok(Target::Cold),
            Some("active") => {
                if !state["status"]["activeFlags"]
                    .as_array()
                    .is_some_and(|f| f.is_empty())
                {
                    return Ok(Target::Unavailable);
                }
                match self.request("thread/turns/list", json!({
                    "threadId":thread,"limit":1,"itemsView":"notLoaded","sortDirection":"desc"
                })).await {
                    Ok(turns) => active_target(&turns),
                    Err(RpcError::Rejected) => Ok(crate::codex_queue::active_turn_hint(&self.root, thread)?
                        .map(Target::Active).unwrap_or(Target::Unavailable)),
                    Err(RpcError::Unknown) => Err("Cannot read Codex active turn metadata".into()),
                }
            }
            _ => Ok(Target::Unavailable),
        }
    }
}

#[derive(Debug, PartialEq)]
enum Target {
    Active(String),
    Idle,
    Cold,
    Unavailable,
}

fn active_target(turns: &Value) -> Result<Target, String> {
    let Some(turn) = turns["data"]
        .as_array()
        .and_then(|d| (d.len() == 1).then(|| &d[0]))
    else {
        return Ok(Target::Unavailable);
    };
    if turn["status"] != "inProgress" {
        return Ok(Target::Unavailable);
    }
    // Manual compaction/review are deliberately not steerable. The executor
    // still enforces this precondition if its status changes after this read.
    if turn
        .get("kind")
        .and_then(Value::as_str)
        .is_some_and(|k| k != "normal")
    {
        return Ok(Target::Unavailable);
    }
    let id = turn["id"]
        .as_str()
        .ok_or("Missing Codex active turn identity")?;
    uuid::Uuid::parse_str(id).map_err(|_| "Invalid Codex active turn identity")?;
    Ok(Target::Active(id.into()))
}

fn check_socket(path: &Path) -> Result<std::path::PathBuf, String> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let parent = path.parent().ok_or("Invalid Codex shared executor path")?;
    let dir =
        std::fs::symlink_metadata(parent).map_err(|_| "Codex shared executor is unavailable")?;
    let entry =
        std::fs::symlink_metadata(path).map_err(|_| "Codex shared executor is unavailable")?;
    let uid = unsafe { libc::geteuid() };
    if !dir.is_dir()
        || dir.uid() != uid
        || dir.mode() & 0o077 != 0
        || entry.uid() != uid
    {
        return Err("Codex shared executor must be a private, user-owned socket".into());
    }
    // Native Codex may publish a symlink here to its private per-user daemon
    // socket. Validate both ends, then connect to the checked target. The live
    // Desktop -> relay -> CLI peer check still runs on the connected stream.
    let resolved = if entry.file_type().is_symlink() {
        path.canonicalize()
            .map_err(|_| "Codex shared executor socket link is unavailable")?
    } else {
        path.to_path_buf()
    };
    let target_parent = resolved.parent().ok_or("Invalid Codex shared executor path")?;
    let target_dir = std::fs::symlink_metadata(target_parent)
        .map_err(|_| "Codex shared executor is unavailable")?;
    let socket = std::fs::symlink_metadata(&resolved)
        .map_err(|_| "Codex shared executor is unavailable")?;
    if !target_dir.is_dir()
        || target_dir.uid() != uid
        || target_dir.mode() & 0o077 != 0
        || !socket.file_type().is_socket()
        || socket.uid() != uid
        || socket.mode() & 0o077 != 0
    {
        return Err("Codex shared executor must be a private, user-owned socket".into());
    }
    Ok(resolved)
}

pub(crate) fn has_handoff(db: &Connection, id: &str) -> Result<bool, String> {
    Ok(stage(db, id)?.is_some())
}

pub(crate) fn retain_error(message: &ConversationMessage, error: &str) -> Result<(), String> {
    note(&conversation_messages::open()?, &message.id, error, false)
}

fn stage(db: &Connection, id: &str) -> Result<Option<String>, String> {
    db.query_row(
        "SELECT stage FROM codex_control_handoffs WHERE message_id=?1",
        [id],
        |r| r.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn note(db: &Connection, id: &str, detail: &str, uncertain: bool) -> Result<(), String> {
    db.execute(
        "UPDATE peer_messages SET detail=?2,status=CASE WHEN ?3 THEN 'uncertain' ELSE status END
        WHERE id=?1 AND status IN ('queued','dispatching','uncertain')",
        params![id, detail, uncertain],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn accepted(db: &Connection, id: &str, turn: &str, action: &str) -> Result<(), String> {
    // Write the durable receipt first. Recovery can finish the visible state if
    // the process exits between these two writes; it can never re-execute it.
    db.execute("UPDATE codex_control_handoffs SET stage='accepted',accepted_turn_id=?2,action=?3 WHERE message_id=?1",
        params![id,turn,action]).map_err(|e| e.to_string())?;
    db.execute(
        "UPDATE peer_messages SET status='delivered',detail=NULL,delivery_action=?2 WHERE id=?1",
        params![id, action],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn begin(
    db: &mut Connection,
    message: &ConversationMessage,
    queue: Option<&str>,
) -> Result<bool, String> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    if has_handoff(&tx, &message.id)? {
        return Ok(false);
    }
    if queue.is_some() && crate::codex_queue::has_handoff(&tx, &message.id)? {
        let pending: bool = tx
            .query_row(
                "SELECT status IN ('dispatching','uncertain') FROM peer_messages WHERE id=?1",
                [&message.id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !pending {
            return Ok(false);
        }
    } else if !conversation_messages::claim_direct_steer_at(&tx, &message.id)? {
        return Ok(false);
    }
    tx.execute(
        "INSERT INTO codex_control_handoffs(message_id,stage,queue_id) VALUES (?1,?2,?3)",
        params![
            message.id,
            if queue.is_some() { "removing" } else { "ready" },
            queue
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}

/// `true` means this transport owns the receipt or deliberately retained it.
/// `false` permits the native cold-thread queue/wake transport to handle it.
pub(crate) async fn deliver(
    message: &ConversationMessage,
    desktop: &Desktop,
    stop: &tokio::sync::watch::Receiver<bool>,
) -> Result<bool, String> {
    let root = crate::codex_bridge::home()?;
    let mut db = conversation_messages::open()?;
    let existing = stage(&db, &message.id)?;
    if existing.as_deref() == Some("accepted") {
        let (turn, action): (String, String) = db
            .query_row(
                "SELECT accepted_turn_id,action FROM codex_control_handoffs WHERE message_id=?1",
                [&message.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        accepted(&db, &message.id, &turn, &action)?;
        return Ok(true);
    }
    if message.delivery_mode != "steer" || *stop.borrow() {
        return Ok(existing.is_some());
    }
    let receipt = crate::codex_queue::observe(&root, message)?;
    if let NativeReceipt::Accepted(turn) = &receipt {
        if existing.is_some() {
            let action: Option<String> = db
                .query_row(
                    "SELECT action FROM codex_control_handoffs WHERE message_id=?1",
                    [&message.id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            accepted(&db, &message.id, turn, action.as_deref().unwrap_or("sent"))?;
            return Ok(true);
        }
        return Ok(false);
    }
    if matches!(existing.as_deref(), Some("prepared" | "removing")) {
        // A lost acknowledgement is not permission to resend or remove again.
        note(&db, &message.id, UNCONFIRMED, true)?;
        return Ok(true);
    }
    let Some(mut control) = Control::connect(desktop, &root).await? else {
        return Ok(existing.is_some());
    };
    deliver_connected(
        &mut control,
        &mut db,
        message,
        receipt,
        existing.is_some(),
        stop,
    )
    .await
}

async fn deliver_connected(
    control: &mut Control,
    db: &mut Connection,
    message: &ConversationMessage,
    receipt: NativeReceipt,
    existing: bool,
    stop: &tokio::sync::watch::Receiver<bool>,
) -> Result<bool, String> {
    let thread = crate::codex_bridge::thread_id(&message.target_id)?;
    let target = control.state(thread).await?;
    match &target {
        Target::Cold if !existing => return Ok(false),
        Target::Unavailable | Target::Cold => {
            note(
                &db,
                &message.id,
                "Codex direct delivery: waiting for an accepting active turn",
                false,
            )?;
            return Ok(true);
        }
        Target::Idle if !existing => return Ok(false),
        _ => (),
    }
    if *stop.borrow() {
        return Ok(true);
    }
    if !existing {
        let queue = if let NativeReceipt::Pending(id) = &receipt {
            Some(id.as_str())
        } else {
            None
        };
        if !begin(db, message, queue)? {
            return Ok(true);
        }
        if let Some(queue) = queue {
            // Remove exactly this still-pending entry before direct delivery.
            // A false/missing acknowledgement may mean the desktop consumed it.
            match control
                .request(
                    "thread/queue/delete",
                    json!({"threadId":thread,"queuedSubmissionId":queue}),
                )
                .await
            {
                Ok(v) if v["deleted"] == true => {
                    db.execute("UPDATE codex_control_handoffs SET stage='ready' WHERE message_id=?1 AND stage='removing'",
                        [&message.id]).map_err(|e| e.to_string())?;
                }
                _ => {
                    note(&db, &message.id, UNCONFIRMED, true)?;
                    return Ok(true);
                }
            }
        }
    }
    send_ready(control, db, message, &target, stop).await?;
    Ok(true)
}

async fn send_ready(
    control: &mut Control,
    db: &mut Connection,
    message: &ConversationMessage,
    target: &Target,
    stop: &tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    if *stop.borrow() {
        return Ok(());
    }
    let thread = crate::codex_bridge::thread_id(&message.target_id)?;
    let (method, params, action) = match target {
        Target::Active(turn) => (
            "turn/steer",
            json!({"threadId":thread,"expectedTurnId":turn,
            "clientUserMessageId":message.id,"input":crate::codex_bridge::peer_input(message)}),
            "steered",
        ),
        // Only a receipt already claimed while active can take this path after
        // its original turn finishes. Keep the loaded session's saved settings.
        Target::Idle => (
            "turn/start",
            json!({"threadId":thread,"clientUserMessageId":message.id,
            "input":crate::codex_bridge::peer_input(message)}),
            "sent",
        ),
        Target::Unavailable | Target::Cold => return Ok(()),
    };
    if db.execute("UPDATE codex_control_handoffs SET stage='prepared',action=?2 WHERE message_id=?1 AND stage='ready'",
        params![message.id,action]).map_err(|e| e.to_string())? != 1 { return Ok(()); }
    match control.request(method, params).await {
        Ok(v) => {
            let turn = if method == "turn/steer" {
                v["turnId"].as_str()
            } else {
                v["turn"]["id"].as_str()
            };
            if let Some(turn) = turn.filter(|id| {
                uuid::Uuid::parse_str(id).is_ok()
                    && match target {
                        Target::Active(expected) => *id == expected,
                        _ => true,
                    }
            }) {
                accepted(db, &message.id, turn, action)?;
            } else {
                note(db, &message.id, UNCONFIRMED, true)?;
            }
        }
        // Explicit rejection has no successful submission. Keep the original
        // receipt ready to retry after the active-turn precondition changes.
        Err(RpcError::Rejected) => {
            db.execute("UPDATE codex_control_handoffs SET stage='ready' WHERE message_id=?1 AND stage='prepared'",
                [&message.id]).map_err(|e| e.to_string())?;
            note(
                db,
                &message.id,
                "Codex direct delivery: active turn rejected input; waiting for an accepting turn",
                false,
            )?;
        }
        Err(RpcError::Unknown) => note(db, &message.id, UNCONFIRMED, true)?,
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;
    const THREAD: &str = "10000000-0000-4000-8000-000000000001";
    const SOURCE: &str = "20000000-0000-4000-8000-000000000002";

    #[test]
    fn private_native_socket_and_its_published_link_are_accepted() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::Builder::new().prefix("bb-").tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let socket = dir.path().join("s");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(check_socket(&socket).unwrap(), socket);
        let published = dir.path().join("published");
        symlink(&socket, &published).unwrap();
        assert_eq!(check_socket(&published).unwrap(), socket.canonicalize().unwrap());
    }

    #[test]
    fn published_link_does_not_bypass_socket_or_directory_permissions() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::Builder::new().prefix("bb-").tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let target = dir.path().join("target");
        std::fs::create_dir(&target).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o700)).unwrap();
        let socket = target.join("s");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let published = dir.path().join("published");
        symlink(&socket, &published).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(check_socket(&published).is_err());
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(check_socket(&published).is_err());
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(check_socket(&published).is_ok());
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(check_socket(&published).is_err());
    }

    #[test]
    fn published_link_requires_an_existing_socket_target() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::Builder::new().prefix("bb-").tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let target = dir.path().join("target");
        let published = dir.path().join("published");
        symlink(&target, &published).unwrap();
        assert!(check_socket(&published).is_err());
        std::fs::write(&target, b"not a socket").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(check_socket(&published).is_err());
    }

    fn message(db: &mut Connection, thread: &str, key: &str) -> ConversationMessage {
        conversation_messages::enqueue_at(
            db,
            SOURCE,
            &format!("codex:{thread}"),
            "Isolated automatic steering fixture",
            key,
            "steer",
        )
        .unwrap()
    }

    #[test]
    fn active_turn_requires_complete_bounded_metadata() {
        assert_eq!(
            active_target(&json!({"data":[]})).unwrap(),
            Target::Unavailable
        );
        assert_eq!(
            active_target(&json!({"data":[{"id":THREAD,"status":"completed"}]})).unwrap(),
            Target::Unavailable
        );
        assert_eq!(
            active_target(&json!({"data":[{"id":THREAD,"status":"inProgress","kind":"compact"}]}))
                .unwrap(),
            Target::Unavailable
        );
        assert_eq!(
            active_target(&json!({"data":[{"id":THREAD,"status":"inProgress"}]})).unwrap(),
            Target::Active(THREAD.into())
        );
        assert!(active_target(&json!({"data":[{"id":"bad","status":"inProgress"}]})).is_err());
    }

    #[test]
    fn journal_preserves_fifo_and_recovery_never_resubmits_prepared_input() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("messages.db");
        let mut db = conversation_messages::open_at(&path).unwrap();
        let one = message(&mut db, THREAD, "one");
        let two = message(&mut db, THREAD, "two");
        assert!(begin(&mut db, &one, None).unwrap());
        assert!(!begin(&mut db, &one, None).unwrap());
        assert!(!begin(&mut db, &two, None).unwrap());
        db.execute(
            "UPDATE codex_control_handoffs SET stage='prepared' WHERE message_id=?1",
            [&one.id],
        )
        .unwrap();
        drop(db);
        let mut db = conversation_messages::open_at(&path).unwrap();
        conversation_messages::recover_interrupted_at(&db).unwrap();
        assert_eq!(stage(&db, &one.id).unwrap().as_deref(), Some("prepared"));
        assert!(!begin(&mut db, &one, None).unwrap());
        note(&db, &one.id, UNCONFIRMED, true).unwrap();
        assert!(!begin(&mut db, &two, None).unwrap());
        accepted(&db, &one.id, THREAD, "steered").unwrap();
        assert!(begin(&mut db, &two, None).unwrap());
    }

    #[test]
    fn queue_promotion_records_ownership_before_removal_and_only_once() {
        let dir = TempDir::new().unwrap();
        let mut db = conversation_messages::open_at(&dir.path().join("messages.db")).unwrap();
        let one = message(&mut db, THREAD, "one");
        assert!(conversation_messages::claim_at(&db, &one.id).unwrap());
        db.execute(
            "INSERT INTO codex_queue_handoffs(message_id,queue_id) VALUES (?1,'queue-1')",
            [&one.id],
        )
        .unwrap();
        assert!(begin(&mut db, &one, Some("queue-1")).unwrap());
        assert_eq!(stage(&db, &one.id).unwrap().as_deref(), Some("removing"));
        assert!(!begin(&mut db, &one, Some("queue-1")).unwrap());
        note(&db, &one.id, UNCONFIRMED, true).unwrap();
        conversation_messages::recover_interrupted_at(&db).unwrap();
        assert_eq!(
            conversation_messages::list_at(&db).unwrap()[0].status,
            "uncertain"
        );
    }

    async fn fixture_control(
        root: &Path,
        response: Option<Value>,
    ) -> (Control, tokio::task::JoinHandle<usize>) {
        let (client, server) = UnixStream::pair().unwrap();
        let home = root.to_string_lossy().to_string();
        let worker = tokio::spawn(async move {
            let mut ws = tokio_tungstenite::accept_async(server).await.unwrap();
            let mut count = 0;
            while let Some(Ok(Message::Text(t))) = ws.next().await {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v["method"] == "initialize" {
                    ws.send(Message::Text(
                        json!({"id":v["id"],"result":{"codexHome":home}})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
                } else if v["method"] == "turn/steer" {
                    count += 1;
                    if let Some(result) = &response {
                        assert_eq!(v["params"]["expectedTurnId"], THREAD);
                        assert!(v["params"].get("model").is_none());
                        ws.send(Message::Text(
                            json!({"id":v["id"],"result":result}).to_string().into(),
                        ))
                        .await
                        .unwrap();
                    } else {
                        break;
                    }
                }
            }
            count
        });
        (Control::handshake(client, root).await.unwrap(), worker)
    }

    #[tokio::test]
    async fn acknowledged_input_and_lost_ack_each_execute_at_most_once() {
        for response in [
            Some(json!({"turnId":THREAD})),
            None,
            Some(json!({"turnId":SOURCE})),
        ] {
            let dir = TempDir::new().unwrap();
            let mut db = conversation_messages::open_at(&dir.path().join("messages.db")).unwrap();
            let one = message(&mut db, THREAD, "one");
            let (mut control, worker) = fixture_control(dir.path(), response.clone()).await;
            let (_, stop) = tokio::sync::watch::channel(false);
            assert!(begin(&mut db, &one, None).unwrap());
            send_ready(
                &mut control,
                &mut db,
                &one,
                &Target::Active(THREAD.into()),
                &stop,
            )
            .await
            .unwrap();
            send_ready(
                &mut control,
                &mut db,
                &one,
                &Target::Active(THREAD.into()),
                &stop,
            )
            .await
            .unwrap();
            drop(control);
            assert_eq!(worker.await.unwrap(), 1);
            let receipt = conversation_messages::list_at(&db).unwrap().remove(0);
            let matched = response.as_ref().is_some_and(|v| v["turnId"] == THREAD);
            assert_eq!(
                receipt.status,
                if matched { "delivered" } else { "uncertain" }
            );
            assert_eq!(
                receipt.delivery_action.as_deref(),
                matched.then_some("steered")
            );
        }
    }

    #[tokio::test]
    #[ignore = "run only through scripts/native-codex-steer-smoke.py with an isolated native executor"]
    async fn native_shared_executor_steers() {
        let root = std::path::PathBuf::from(std::env::var("BLACKBOX_NATIVE_STEER_ROOT").unwrap());
        let profile = std::path::PathBuf::from(std::env::var("BLACKBOX_DEV_PROFILE_ROOT").unwrap());
        assert!(root.starts_with(&profile));
        assert!(profile.join(".blackbox-dev-isolated-profile").is_file());
        let fixture: Value =
            serde_json::from_slice(&std::fs::read(root.join("fixture.json")).unwrap()).unwrap();
        let thread = fixture["threadId"].as_str().unwrap();
        let turn = fixture["turnId"].as_str().unwrap();
        let published = fixture["controlSocket"].as_str()
            .map(std::path::PathBuf::from).unwrap_or_else(|| root.join("rpc.sock"));
        let checked = check_socket(&published).unwrap();
        let stream = UnixStream::connect(checked).await.unwrap();
        let mut control = Control::handshake(stream, &root).await.unwrap();
        assert_eq!(
            control.state(thread).await.unwrap(),
            Target::Active(turn.into())
        );
        let mut db = conversation_messages::open_at(&root.join(format!("bridge-{thread}.db"))).unwrap();
        let (_, stop) = tokio::sync::watch::channel(false);
        // A real, deliberately queued follow-up must stay queued while urgent
        // steers reach the current turn. It cannot claim the whole destination.
        let deferred = conversation_messages::enqueue_at(
            &mut db, SOURCE, &format!("codex:{thread}"), "Isolated deferred follow-up",
            &format!("deferred-{thread}"), "queue",
        ).unwrap();
        assert!(conversation_messages::claim_at(&db, &deferred.id).unwrap());
        let deferred_native = control.request("thread/queue/add", json!({
            "threadId":thread,"clientUserMessageId":deferred.id,
            "input":crate::codex_bridge::peer_input(&deferred)
        })).await.unwrap();
        let deferred_queue_id = deferred_native["queuedSubmission"]["id"].as_str().unwrap();
        db.execute("INSERT INTO codex_queue_handoffs(message_id,queue_id) VALUES (?1,?2)",
            params![deferred.id, deferred_queue_id]).unwrap();
        let mut ids = Vec::new();
        for i in 0..4 {
            let m = if i == 0 {
                // Reproduce a model explicitly requesting queue while the user
                // has chosen automatic reception. The real adapter must steer
                // this input without a manual click or a second turn.
                let m = conversation_messages::enqueue_with_policy_at(
                    &mut db, SOURCE, &format!("codex:{thread}"), "Isolated automatic reception",
                    &format!("native-{thread}-{i}"), "queue",
                    crate::desktop_bridge::CodexDeliveryPolicy::AutoSteer,
                ).unwrap();
                assert_eq!(m.requested_delivery_mode, "queue");
                assert_eq!(m.delivery_mode, "steer");
                std::fs::write(root.join("steer-policy.json"), serde_json::to_vec(&m).unwrap()).unwrap();
                m
            } else { message(&mut db, thread, &format!("native-{thread}-{i}")) };
            if i == 3 {
                // Migrate one v103 queue entry using only the public native API.
                let queued = control
                    .request(
                        "thread/queue/add",
                        json!({"threadId":thread,
                    "clientUserMessageId":m.id,"input":crate::codex_bridge::peer_input(&m)}),
                    )
                    .await
                    .unwrap();
                assert!(conversation_messages::claim_direct_steer_at(&db, &m.id).unwrap());
                db.execute(
                    "INSERT INTO codex_queue_handoffs(message_id,queue_id) VALUES (?1,?2)",
                    params![m.id, queued["queuedSubmission"]["id"].as_str().unwrap()],
                )
                .unwrap();
            }
            let before = crate::codex_queue::observe(&root, &m).unwrap();
            assert!(
                deliver_connected(&mut control, &mut db, &m, before, false, &stop)
                    .await
                    .unwrap()
            );
            // Repeated dispatch of the same receipt must not send again.
            send_ready(
                &mut control,
                &mut db,
                &m,
                &Target::Active(turn.into()),
                &stop,
            )
            .await
            .unwrap();
            let receipt = conversation_messages::receipt_at(&db, SOURCE, &m.id).unwrap();
            assert_eq!(receipt.message.status, "delivered");
            assert_eq!(receipt.message.delivery_action.as_deref(), Some("steered"));
            ids.push(m.id);
            assert_eq!(crate::codex_queue::observe(&root, &deferred).unwrap(),
                NativeReceipt::Pending(deferred_queue_id.into()));
            let retained = conversation_messages::receipt_at(&db, SOURCE, &deferred.id).unwrap();
            assert_eq!(retained.message.status, "dispatching");
            assert_eq!(retained.message.delivery_mode, "queue");
        }
        // Remove only this isolated fixture's deferred input before releasing
        // its loopback model. Production dispatch never changes queued intent.
        control.request("thread/queue/delete", json!({"threadId":thread,"queuedSubmissionId":deferred_queue_id})).await.unwrap();
        std::fs::write(root.join("steered.json"), serde_json::to_vec(&ids).unwrap()).unwrap();
    }

    #[test]
    #[ignore = "run after native_shared_executor_steers through the isolated smoke script"]
    fn native_shared_executor_receipts() {
        let root = std::path::PathBuf::from(std::env::var("BLACKBOX_NATIVE_STEER_ROOT").unwrap());
        let profile = std::path::PathBuf::from(std::env::var("BLACKBOX_DEV_PROFILE_ROOT").unwrap());
        assert!(root.starts_with(&profile));
        assert!(profile.join(".blackbox-dev-isolated-profile").is_file());
        let fixture: Value =
            serde_json::from_slice(&std::fs::read(root.join("fixture.json")).unwrap()).unwrap();
        let ids: Vec<String> =
            serde_json::from_slice(&std::fs::read(root.join("steered.json")).unwrap()).unwrap();
        let thread = fixture["threadId"].as_str().unwrap();
        let db = conversation_messages::open_at(&root.join(format!("bridge-{thread}.db"))).unwrap();
        for id in ids {
            let receipt = conversation_messages::receipt_at(&db, SOURCE, &id).unwrap();
            assert_eq!(
                crate::codex_queue::observe(&root, &receipt.message).unwrap(),
                NativeReceipt::Accepted(fixture["turnId"].as_str().unwrap().into())
            );
        }
    }
}
