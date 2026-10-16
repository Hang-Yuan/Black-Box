//! Durable peer-conversation delivery. Claude's transcript remains authoritative;
//! this database records delivery receipts, never edits or fabricates a transcript.
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationMessage {
    pub id: String,
    pub source_id: String,
    pub target_id: String,
    pub text: String,
    pub status: String,
    pub created_at: i64,
    pub detail: Option<String>,
}

pub(crate) fn open_at(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(path)
            .map_err(|e| e.to_string())?;
    }
    let db = Connection::open(path).map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS peer_messages (
           id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL,
           client_key TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
           created_at INTEGER NOT NULL, detail TEXT,
           UNIQUE(source_id, client_key));
         CREATE INDEX IF NOT EXISTS peer_pending ON peer_messages(status, created_at);
         CREATE TABLE IF NOT EXISTS peer_permissions (
           source_id TEXT NOT NULL, target_id TEXT NOT NULL,
           PRIMARY KEY(source_id, target_id));",
    )
    .map_err(|e| e.to_string())?;
    Ok(db)
}

fn open() -> Result<Connection, String> {
    open_at(&crate::client_runtime::blackbox_dir()?.join("conversation-messages.sqlite"))
}

fn decode(row: &rusqlite::Row<'_>) -> rusqlite::Result<ConversationMessage> {
    Ok(ConversationMessage {
        id: row.get(0)?,
        source_id: row.get(1)?,
        target_id: row.get(2)?,
        text: row.get(3)?,
        status: row.get(4)?,
        created_at: row.get(5)?,
        detail: row.get(6)?,
    })
}

fn lookup(db: &Connection, id: &str) -> Result<ConversationMessage, String> {
    db.query_row(
        "SELECT id,source_id,target_id,text,status,created_at,detail FROM peer_messages WHERE id=?1",
        [id], decode,
    ).map_err(|e| e.to_string())
}

pub(crate) fn enqueue_at(
    db: &mut Connection,
    source: &str,
    target: &str,
    text: &str,
    key: &str,
    human_authorized: bool,
) -> Result<ConversationMessage, String> {
    uuid::Uuid::parse_str(source).map_err(|_| "Invalid source conversation UUID")?;
    uuid::Uuid::parse_str(target).map_err(|_| "Invalid target conversation UUID")?;
    if source == target {
        return Err("Choose a different conversation".into());
    }
    if text.trim().is_empty() || text.len() > 32_768 {
        return Err("Message must contain 1–32768 bytes".into());
    }
    if key.is_empty() || key.len() > 128 {
        return Err("Invalid client message key".into());
    }
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let existing = tx.query_row(
        "SELECT id FROM peer_messages WHERE source_id=?1 AND client_key=?2",
        params![source, key],
        |r| r.get::<_, String>(0),
    );
    if let Ok(id) = existing {
        let old = lookup(&tx, &id)?;
        if old.target_id != target || old.text != text {
            return Err("Client message key already belongs to different content".into());
        }
        return Ok(old);
    }
    let now = chrono::Utc::now().timestamp_millis();
    let recent: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM peer_messages WHERE created_at>?1 AND source_id=?2",
            params![now - 60_000, source],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if recent >= 10 {
        return Err("Conversation message rate limit reached; wait one minute".into());
    }
    let approved: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM peer_permissions WHERE source_id=?1 AND target_id=?2)",
            params![source, target],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4().to_string();
    let status = if human_authorized || approved {
        "queued"
    } else {
        "awaiting_approval"
    };
    tx.execute(
        "INSERT INTO peer_messages VALUES (?1,?2,?3,?4,?5,?6,?7,NULL)",
        params![id, source, target, key, text, status, now],
    )
    .map_err(|e| e.to_string())?;
    let message = lookup(&tx, &id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(message)
}

pub(crate) fn enqueue(
    source: &str,
    target: &str,
    text: &str,
    key: &str,
    human_authorized: bool,
) -> Result<ConversationMessage, String> {
    enqueue_at(&mut open()?, source, target, text, key, human_authorized)
}

pub(crate) fn list_at(db: &Connection) -> Result<Vec<ConversationMessage>, String> {
    let mut statement = db
        .prepare(
            "SELECT id,source_id,target_id,text,status,created_at,detail FROM peer_messages
         WHERE status IN ('queued','dispatching','awaiting_approval')
            OR id IN (SELECT id FROM peer_messages ORDER BY created_at DESC,rowid DESC LIMIT 200)
         ORDER BY created_at DESC, rowid DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = statement.query_map([], decode).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn list_conversation_messages() -> Result<Vec<ConversationMessage>, String> {
    list_at(&open()?)
}

pub(crate) fn receipt(source: &str, id: &str) -> Result<ConversationMessage, String> {
    let message = lookup(&open()?, id)?;
    if message.source_id != source && message.target_id != source {
        return Err("Message belongs to another conversation".into());
    }
    Ok(message)
}

pub(crate) fn can_read(source: &str, target: &str) -> Result<bool, String> {
    open()?
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM peer_permissions WHERE source_id=?1 AND target_id=?2)",
            params![source, target],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn review_conversation_message(
    id: String,
    approve: bool,
    always_allow: bool,
) -> Result<ConversationMessage, String> {
    let mut db = open()?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    let message = lookup(&tx, &id)?;
    if message.status != "awaiting_approval" {
        return Err("Message is no longer awaiting approval".into());
    }
    if approve && always_allow {
        tx.execute(
            "INSERT OR IGNORE INTO peer_permissions VALUES (?1,?2)",
            params![message.source_id, message.target_id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.execute(
        "UPDATE peer_messages SET status=?1 WHERE id=?2",
        params![if approve { "queued" } else { "cancelled" }, id],
    )
    .map_err(|e| e.to_string())?;
    let updated = lookup(&tx, &id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(updated)
}

#[tauri::command]
pub(crate) fn revoke_conversation_message_permission(
    source_id: String,
    target_id: String,
) -> Result<(), String> {
    open()?
        .execute(
            "DELETE FROM peer_permissions WHERE source_id=?1 AND target_id=?2",
            params![source_id, target_id],
        )
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn claim_at(db: &Connection, id: &str) -> Result<bool, String> {
    // FIFO per destination, including an in-flight dispatch from another window.
    let changed = db
        .execute(
            "UPDATE peer_messages SET status='dispatching' WHERE id=?1 AND status='queued'
         AND NOT EXISTS(SELECT 1 FROM peer_messages older
           WHERE older.target_id=peer_messages.target_id
             AND (older.status='dispatching' OR
               (older.status='queued' AND older.rowid<peer_messages.rowid)))",
            [id],
        )
        .map_err(|e| e.to_string())?;
    Ok(changed == 1)
}

#[tauri::command]
pub(crate) async fn claim_conversation_message(id: String) -> Result<bool, String> {
    let message = lookup(&open()?, &id)?;
    if message.status != "queued" {
        return Ok(false);
    }
    if let Err(error) = crate::host_tools::validate_target(&message.target_id).await {
        open()?.execute(
            "UPDATE peer_messages SET status='failed',detail=?2 WHERE id=?1 AND status='queued'",
            params![id, error],
        ).map_err(|e| e.to_string())?;
        return Ok(false);
    }
    claim_at(&open()?, &id)
}

#[tauri::command]
pub(crate) fn settle_conversation_message(
    id: String,
    status: String,
    detail: Option<String>,
) -> Result<(), String> {
    if !["queued", "delivered", "failed", "uncertain"].contains(&status.as_str()) {
        return Err("Invalid delivery result".into());
    }
    let changed = open()?
        .execute(
            "UPDATE peer_messages SET status=?1,detail=?2 WHERE id=?3 AND status='dispatching'",
            params![
                status,
                detail.map(|s| s.chars().take(1000).collect::<String>()),
                id
            ],
        )
        .map_err(|e| e.to_string())?;
    if changed != 1 {
        return Err("Message has no active delivery claim".into());
    }
    Ok(())
}

pub(crate) fn recover_interrupted() -> Result<(), String> {
    open()?
        .execute(
            "UPDATE peer_messages SET status='uncertain',
         detail='Application closed during delivery; check the target transcript before resending.'
         WHERE status='dispatching'",
            [],
        )
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const A: &str = "10000000-0000-4000-8000-000000000001";
    const B: &str = "10000000-0000-4000-8000-000000000002";

    #[test]
    fn idempotency_survives_reopen_and_rejects_changed_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mailbox.sqlite");
        let first = enqueue_at(&mut open_at(&path).unwrap(), A, B, "hello", "one", false).unwrap();
        assert_eq!(first.status, "awaiting_approval");
        let mut db = open_at(&path).unwrap();
        assert_eq!(
            enqueue_at(&mut db, A, B, "hello", "one", false).unwrap(),
            first
        );
        assert!(enqueue_at(&mut db, A, B, "changed", "one", false).is_err());
        assert_eq!(list_at(&db).unwrap().len(), 1);
    }

    #[test]
    fn claims_are_single_owner_fifo_and_permissions_are_directional() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = open_at(&dir.path().join("mailbox.sqlite")).unwrap();
        db.execute("INSERT INTO peer_permissions VALUES (?1,?2)", params![A, B])
            .unwrap();
        let one = enqueue_at(&mut db, A, B, "one", "1", false).unwrap();
        let two = enqueue_at(&mut db, A, B, "two", "2", false).unwrap();
        assert_eq!(one.status, "queued");
        assert_eq!(
            enqueue_at(&mut db, B, A, "reply", "3", false)
                .unwrap()
                .status,
            "awaiting_approval"
        );
        assert!(!claim_at(&db, &two.id).unwrap());
        assert!(claim_at(&db, &one.id).unwrap());
        assert!(!claim_at(&db, &one.id).unwrap());
        assert!(!claim_at(&db, &two.id).unwrap());
        db.execute(
            "UPDATE peer_messages SET status='delivered' WHERE id=?1",
            [&one.id],
        )
        .unwrap();
        assert!(claim_at(&db, &two.id).unwrap());
        assert!(enqueue_at(&mut db, A, A, "self", "4", true).is_err());
    }
}
