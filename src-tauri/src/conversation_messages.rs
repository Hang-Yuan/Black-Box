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
    pub delivery_mode: String,
    pub delivery_action: Option<String>,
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
    let mut db = Connection::open(path).map_err(|e| e.to_string())?;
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
           PRIMARY KEY(source_id, target_id));
         CREATE TABLE IF NOT EXISTS conversation_drafts (
           id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL,
           created_at INTEGER NOT NULL, source_id TEXT, client_key TEXT,
           discarded INTEGER NOT NULL DEFAULT 0, UNIQUE(source_id, client_key));",
    )
    .map_err(|e| e.to_string())?;
    // Serialize migration across windows. Old pending messages acquire the new
    // default; terminal receipts keep their status and are never replayed.
    let migration = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let has_mode: bool = migration.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('peer_messages') WHERE name='delivery_mode')",
        [], |r| r.get(0),
    ).map_err(|e| e.to_string())?;
    if !has_mode {
        migration
            .execute(
                "ALTER TABLE peer_messages ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'steer'",
                [],
            )
            .map_err(|e| e.to_string())?;
    }
    let has_action: bool = migration.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('peer_messages') WHERE name='delivery_action')",
        [], |r| r.get(0),
    ).map_err(|e| e.to_string())?;
    if !has_action {
        // Historical receipts do not prove how the input was delivered.
        migration
            .execute(
                "ALTER TABLE peer_messages ADD COLUMN delivery_action TEXT",
                [],
            )
            .map_err(|e| e.to_string())?;
    }
    migration.commit().map_err(|e| e.to_string())?;
    // Internal peer messages no longer need a second approval. Preserve each
    // receipt and its ordering while releasing only the old approval backlog.
    // Cancelled, delivered and uncertain attempts must never be replayed here.
    db.execute(
        "UPDATE peer_messages SET status='queued' WHERE status='awaiting_approval'",
        [],
    )
    .map_err(|e| e.to_string())?;
    Ok(db)
}

pub(crate) fn open() -> Result<Connection, String> {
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
        delivery_mode: row.get(7)?,
        delivery_action: row.get(8)?,
    })
}

fn lookup(db: &Connection, id: &str) -> Result<ConversationMessage, String> {
    db.query_row(
        "SELECT id,source_id,target_id,text,status,created_at,detail,delivery_mode,delivery_action FROM peer_messages WHERE id=?1",
        [id], decode,
    ).map_err(|e| e.to_string())
}

pub(crate) fn enqueue_at(
    db: &mut Connection,
    source: &str,
    target: &str,
    text: &str,
    key: &str,
    mode: &str,
) -> Result<ConversationMessage, String> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let message = enqueue_in_transaction(&tx, source, target, text, key, mode)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(message)
}

pub(crate) fn enqueue_in_transaction(
    tx: &Connection,
    source: &str,
    target: &str,
    text: &str,
    key: &str,
    mode: &str,
) -> Result<ConversationMessage, String> {
    if !["steer", "queue"].contains(&mode) {
        return Err("Invalid delivery mode".into());
    }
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
    let existing = tx.query_row(
        "SELECT id FROM peer_messages WHERE source_id=?1 AND client_key=?2",
        params![source, key],
        |r| r.get::<_, String>(0),
    );
    if let Ok(id) = existing {
        let old = lookup(&tx, &id)?;
        if old.target_id != target || old.text != text || old.delivery_mode != mode {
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
    let id = uuid::Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO peer_messages (id,source_id,target_id,client_key,text,status,created_at,detail,delivery_mode)
         VALUES (?1,?2,?3,?4,?5,'queued',?6,NULL,?7)",
        params![id, source, target, key, text, now, mode],
    )
    .map_err(|e| e.to_string())?;
    lookup(tx, &id)
}

pub(crate) fn enqueue(
    source: &str,
    target: &str,
    text: &str,
    key: &str,
    mode: &str,
) -> Result<ConversationMessage, String> {
    enqueue_at(&mut open()?, source, target, text, key, mode)
}

pub(crate) fn list_at(db: &Connection) -> Result<Vec<ConversationMessage>, String> {
    let mut statement = db
        .prepare(
            "SELECT id,source_id,target_id,text,status,created_at,detail,delivery_mode,delivery_action FROM peer_messages
         WHERE status IN ('queued','dispatching')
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

pub(crate) fn claim_at(db: &Connection, id: &str) -> Result<bool, String> {
    // One in-flight delivery per destination. Steers may pass explicitly queued
    // follow-ups, but preserve FIFO among steers; queues preserve overall FIFO.
    let changed = db
        .execute(
            "UPDATE peer_messages SET status='dispatching' WHERE id=?1 AND status='queued'
         AND NOT EXISTS(SELECT 1 FROM peer_messages older
           WHERE older.target_id=peer_messages.target_id
             AND (older.status='dispatching' OR
               (older.status='queued' AND older.rowid<peer_messages.rowid
                AND (peer_messages.delivery_mode='queue' OR older.delivery_mode='steer'))))",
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
    delivery_action: Option<String>,
) -> Result<(), String> {
    settle_at(&open()?, &id, &status, detail, delivery_action)
}

fn settle_at(
    db: &Connection,
    id: &str,
    status: &str,
    detail: Option<String>,
    delivery_action: Option<String>,
) -> Result<(), String> {
    if !["queued", "delivered", "failed", "uncertain"].contains(&status) {
        return Err("Invalid delivery result".into());
    }
    if let Some(action) = delivery_action.as_deref() {
        if status != "delivered" || !["steered", "started", "resumed", "sent"].contains(&action) {
            return Err("Invalid delivery action".into());
        }
    }
    let changed = db
        .execute(
            "UPDATE peer_messages SET status=?1,detail=?2,delivery_action=?4 WHERE id=?3 AND status='dispatching'",
            params![
                status,
                detail.map(|s| s.chars().take(1000).collect::<String>()),
                id,
                delivery_action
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
        let first =
            enqueue_at(&mut open_at(&path).unwrap(), A, B, "hello", "one", "steer").unwrap();
        assert_eq!(first.status, "queued");
        let mut db = open_at(&path).unwrap();
        assert_eq!(
            enqueue_at(&mut db, A, B, "hello", "one", "steer").unwrap(),
            first
        );
        assert!(enqueue_at(&mut db, A, B, "changed", "one", "steer").is_err());
        assert_eq!(list_at(&db).unwrap().len(), 1);
    }

    #[test]
    fn both_directions_queue_without_approval_and_claims_remain_single_owner_fifo() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = open_at(&dir.path().join("mailbox.sqlite")).unwrap();
        let one = enqueue_at(&mut db, A, B, "one", "1", "steer").unwrap();
        let two = enqueue_at(&mut db, A, B, "two", "2", "steer").unwrap();
        assert_eq!(one.status, "queued");
        assert_eq!(
            enqueue_at(&mut db, B, A, "reply", "3", "steer")
                .unwrap()
                .status,
            "queued"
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
        assert!(enqueue_at(&mut db, A, A, "self", "4", "steer").is_err());
    }

    #[test]
    fn reopening_releases_only_legacy_approvals_and_preserves_receipts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mailbox.sqlite");
        let mut db = open_at(&path).unwrap();
        let mut before = Vec::new();
        for status in [
            "awaiting_approval",
            "delivered",
            "cancelled",
            "uncertain",
            "failed",
            "dispatching",
        ] {
            let message = enqueue_at(&mut db, A, B, status, status, "steer").unwrap();
            db.execute(
                "UPDATE peer_messages SET status=?1 WHERE id=?2",
                params![status, message.id],
            )
            .unwrap();
            before.push(lookup(&db, &message.id).unwrap());
        }
        drop(db);
        let mut db = open_at(&path).unwrap();
        for mut expected in before {
            if expected.status == "awaiting_approval" {
                expected.status = "queued".into();
            }
            assert_eq!(lookup(&db, &expected.id).unwrap(), expected);
        }
        let legacy = enqueue_at(
            &mut db,
            A,
            B,
            "awaiting_approval",
            "awaiting_approval",
            "steer",
        )
        .unwrap();
        assert_eq!(legacy.status, "queued");
        assert_eq!(list_at(&db).unwrap().len(), 6);
        drop(db);
        assert_eq!(list_at(&open_at(&path).unwrap()).unwrap().len(), 6);
    }

    #[test]
    fn steer_passes_explicit_queue_but_never_another_steer_or_active_claim() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = open_at(&dir.path().join("mailbox.sqlite")).unwrap();
        let queued = enqueue_at(&mut db, A, B, "later", "q", "queue").unwrap();
        let steer = enqueue_at(&mut db, A, B, "now", "s", "steer").unwrap();
        let next = enqueue_at(&mut db, A, B, "next", "n", "steer").unwrap();
        assert!(!claim_at(&db, &next.id).unwrap());
        assert!(claim_at(&db, &steer.id).unwrap());
        assert!(!claim_at(&db, &queued.id).unwrap());
        assert!(!claim_at(&db, &next.id).unwrap());
        db.execute(
            "UPDATE peer_messages SET status='delivered' WHERE id=?1",
            [&steer.id],
        )
        .unwrap();
        assert!(claim_at(&db, &next.id).unwrap());
        assert!(enqueue_at(&mut db, A, B, "later", "q", "steer").is_err());
        assert!(enqueue_at(&mut db, A, B, "invalid", "x", "interrupt").is_err());
    }

    #[test]
    fn upgrades_a_legacy_database_without_replaying_any_terminal_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mailbox.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE peer_messages (
            id TEXT PRIMARY KEY, source_id TEXT, target_id TEXT, client_key TEXT,
            text TEXT, status TEXT, created_at INTEGER, detail TEXT, UNIQUE(source_id,client_key));
            INSERT INTO peer_messages VALUES ('old','a','b','k','body','delivered',1,NULL);",
        )
        .unwrap();
        drop(db);
        let db = open_at(&path).unwrap();
        let messages = list_at(&db).unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].status, "delivered");
        assert_eq!(messages[0].delivery_mode, "steer");
        assert_eq!(messages[0].delivery_action, None);
        assert!(!claim_at(&db, "old").unwrap());
    }

    #[test]
    fn actual_delivery_action_survives_reopen_and_requires_a_successful_claim() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mailbox.sqlite");
        let mut db = open_at(&path).unwrap();
        for action in ["steered", "started", "resumed", "sent"] {
            let message = enqueue_at(&mut db, A, B, action, action, "steer").unwrap();
            assert!(settle_at(&db, &message.id, "delivered", None, Some(action.into())).is_err());
            assert!(claim_at(&db, &message.id).unwrap());
            assert!(settle_at(&db, &message.id, "uncertain", None, Some(action.into())).is_err());
            assert!(
                settle_at(&db, &message.id, "delivered", None, Some("complete".into())).is_err()
            );
            settle_at(&db, &message.id, "delivered", None, Some(action.into())).unwrap();
        }
        drop(db);
        let db = open_at(&path).unwrap();
        for message in list_at(&db).unwrap() {
            assert_eq!(message.status, "delivered");
            assert_eq!(
                message.delivery_action.as_deref(),
                Some(message.text.as_str())
            );
            assert!(!claim_at(&db, &message.id).unwrap());
        }
    }

    #[test]
    fn direct_delivery_keeps_rate_limits_and_target_validation() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = open_at(&dir.path().join("mailbox.sqlite")).unwrap();
        assert!(enqueue_at(&mut db, A, "invalid", "hello", "invalid", "steer").is_err());
        assert!(enqueue_at(&mut db, A, B, "", "empty", "steer").is_err());
        for i in 0..10 {
            enqueue_at(&mut db, A, B, "hello", &i.to_string(), "steer").unwrap();
        }
        assert!(enqueue_at(&mut db, A, B, "hello", "over-limit", "steer").is_err());
        assert!(enqueue_at(&mut db, A, B, "hello", "0", "steer").is_ok());
    }
}
