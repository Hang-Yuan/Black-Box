//! Stable conversation identity before a native transcript exists. This registry
//! contains UI metadata only; the CLI remains the sole transcript writer.
use crate::conversation_messages::{self, ConversationMessage};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

fn validate(id: &str, project: &str) -> Result<(), String> {
    uuid::Uuid::parse_str(id).map_err(|_| "Invalid conversation UUID")?;
    let path = std::path::Path::new(project);
    if !path.is_absolute() || !path.is_dir() {
        return Err("Conversation project must be an existing absolute directory".into());
    }
    Ok(())
}

pub(crate) fn register_at(db: &Connection, id: &str, project: &str) -> Result<(), String> {
    validate(id, project)?;
    db.execute(
        "INSERT INTO conversation_drafts (id,project,title,created_at) VALUES (?1,?2,'',?3)
         ON CONFLICT(id) DO UPDATE SET project=excluded.project WHERE discarded=0",
        params![id, project, chrono::Utc::now().timestamp_millis()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub(crate) fn register_conversation_draft(id: String, project: String) -> Result<(), String> {
    register_at(&conversation_messages::open()?, &id, &project)
}

#[tauri::command]
pub(crate) fn discard_conversation_draft(id: String) -> Result<(), String> {
    uuid::Uuid::parse_str(&id).map_err(|_| "Invalid conversation UUID")?;
    discard_at(&conversation_messages::open()?, &id)
}

pub(crate) fn discard_at(db: &Connection, id: &str) -> Result<(), String> {
    // Retain the identity and creation receipt so a replay cannot resurrect it.
    db.execute(
        "UPDATE conversation_drafts SET discarded=1 WHERE id=?1",
        [id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn merge_at(db: &Connection, sessions: &mut Vec<Value>) -> Result<(), String> {
    let mut stmt = db.prepare(
        "SELECT id,project,title,created_at,source_id FROM conversation_drafts WHERE discarded=0"
    ).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "id":r.get::<_,String>(0)?, "project":r.get::<_,String>(1)?,
                "preview":r.get::<_,String>(2)?, "modifiedAt":r.get::<_,i64>(3)?,
                "createdFromId":r.get::<_,Option<String>>(4)?, "path":"", "cliResumeId":null,
            }))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let mut draft = row.map_err(|e| e.to_string())?;
        if let Some(native) = sessions.iter_mut().find(|s| s["id"] == draft["id"]) {
            native["createdFromId"] = draft["createdFromId"].clone();
            if draft["preview"].as_str().is_some_and(|v| !v.is_empty()) {
                native["preview"] = draft["preview"].clone();
            }
        } else {
            draft["projectDir"] = json!(draft["project"]
                .as_str()
                .unwrap_or_default()
                .replace('/', "-"));
            sessions.push(draft);
        }
    }
    Ok(())
}

pub(crate) fn merge(sessions: &mut Vec<Value>) -> Result<(), String> {
    merge_at(&conversation_messages::open()?, sessions)
}

pub(crate) fn create_at(
    db: &mut Connection,
    source: &str,
    project: &str,
    title: &str,
    message: &str,
    key: &str,
) -> Result<ConversationMessage, String> {
    if title.trim().is_empty() || title.chars().count() > 200 {
        return Err("Conversation title must contain 1–200 characters".into());
    }
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let old: Option<(String, String, String, bool)> = tx.query_row(
        "SELECT id,project,title,discarded FROM conversation_drafts WHERE source_id=?1 AND client_key=?2",
        params![source, key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    ).optional().map_err(|e| e.to_string())?;
    let id = if let Some((id, old_project, old_title, discarded)) = old {
        if discarded {
            return Err("Created conversation was discarded".into());
        }
        if old_project != project || old_title != title.trim() {
            return Err("Client key already belongs to a different conversation".into());
        }
        id
    } else {
        let id = uuid::Uuid::new_v4().to_string();
        validate(&id, project)?;
        tx.execute(
            "INSERT INTO conversation_drafts (id,project,title,created_at,source_id,client_key)
             VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                id,
                project,
                title.trim(),
                chrono::Utc::now().timestamp_millis(),
                source,
                key
            ],
        )
        .map_err(|e| e.to_string())?;
        id
    };
    // Atomic registration + first input. A failed insert/rate limit leaves no
    // empty orphan; retries return the original target and delivery receipt.
    let receipt =
        conversation_messages::enqueue_in_transaction(&tx, source, &id, message, key, "steer")?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;
    const SOURCE: &str = "10000000-0000-4000-8000-000000000001";
    #[test]
    fn empty_conversations_survive_reopen_and_native_transcripts_take_over_identity() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("messages.sqlite");
        register_at(
            &conversation_messages::open_at(&path).unwrap(),
            SOURCE,
            dir.path().to_str().unwrap(),
        )
        .unwrap();
        let db = conversation_messages::open_at(&path).unwrap();
        let mut list = vec![];
        merge_at(&db, &mut list).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["path"], "");
        assert_eq!(list[0]["cliResumeId"], Value::Null);
        list[0]["path"] = json!("native.jsonl");
        list[0]["cliResumeId"] = json!(SOURCE);
        merge_at(&db, &mut list).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["path"], "native.jsonl");
        assert_eq!(list[0]["cliResumeId"], SOURCE);
    }
    #[test]
    fn create_and_first_delivery_are_atomic_idempotent_and_do_not_replay_terminal_receipts() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = conversation_messages::open_at(&dir.path().join("messages.sqlite")).unwrap();
        let cwd = dir.path().to_str().unwrap();
        let first = create_at(&mut db, SOURCE, cwd, "Review", "start", "create-1").unwrap();
        db.execute(
            "UPDATE peer_messages SET status='delivered' WHERE id=?1",
            [&first.id],
        )
        .unwrap();
        let repeated = create_at(&mut db, SOURCE, cwd, "Review", "start", "create-1").unwrap();
        assert_eq!(repeated.id, first.id);
        assert_eq!(repeated.target_id, first.target_id);
        assert_eq!(repeated.status, "delivered");
        assert_eq!(repeated.delivery_mode, "steer");
        assert!(create_at(&mut db, SOURCE, cwd, "Review", "changed", "create-1").is_err());
        assert!(create_at(&mut db, SOURCE, cwd, "Different", "start", "create-1").is_err());
        assert!(create_at(&mut db, SOURCE, cwd, "Bad", "", "bad").is_err());
        let mut list = vec![];
        merge_at(&db, &mut list).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["createdFromId"], SOURCE);
        assert_eq!(list[0]["preview"], "Review");
        db.execute("UPDATE conversation_drafts SET discarded=1", [])
            .unwrap();
        assert!(create_at(&mut db, SOURCE, cwd, "Review", "start", "create-1").is_err());
        register_at(&db, &first.target_id, cwd).unwrap();
        let mut list = vec![];
        merge_at(&db, &mut list).unwrap();
        assert!(list.is_empty());
    }
}
