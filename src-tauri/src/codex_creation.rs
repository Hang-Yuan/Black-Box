//! Native Codex draft creation. This adapter saves metadata only. The creator
//! exits before any input is queued; the desktop remains the model executor.
use crate::{
    codex_queue::QueueWriter,
    conversation_messages::{self, ConversationMessage},
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, Read};
use std::path::Path;
use std::sync::OnceLock;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct CreateRequest {
    pub title: String,
    pub message: String,
    pub client_key: String,
    pub project_id: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub project_path: Option<String>,
}

impl CreateRequest {
    fn validate(&mut self) -> Result<(), String> {
        self.title = self.title.trim().into();
        if self.title.is_empty() || self.title.chars().count() > 200 {
            return Err("Title must contain 1–200 characters".into());
        }
        if self.message.trim().is_empty() || self.message.len() > 32768 {
            return Err("Message must contain 1–32768 bytes".into());
        }
        if self.client_key.is_empty() || self.client_key.len() > 128 || self.project_id.is_empty() {
            return Err("Missing project_id or invalid client_key".into());
        }
        if self.model.as_ref().is_some_and(|s| s.trim().is_empty()) {
            return Err("Empty model override".into());
        }
        Ok(())
    }
}

async fn pages(client: &mut QueueWriter, method: &str) -> Result<Vec<Value>, String> {
    let mut result = Vec::new();
    let mut cursor = Value::Null;
    let mut seen = std::collections::HashSet::new();
    for _ in 0..100 {
        let response = client
            .request(method, json!({"cursor":cursor,"limit":100}))
            .await?;
        result.extend(
            response["data"]
                .as_array()
                .ok_or("Invalid native catalog")?
                .iter()
                .cloned(),
        );
        cursor = response["nextCursor"].clone();
        if cursor.is_null() {
            return Ok(result);
        }
        let next = cursor.as_str().ok_or("Invalid catalog cursor")?;
        if !seen.insert(next.to_owned()) {
            return Err("Repeated native catalog cursor".into());
        }
    }
    Err("Native catalog exceeds pagination limit".into())
}

fn project<'a>(
    projects: &'a [Value],
    id: &str,
    path: Option<&str>,
) -> Result<(&'a Value, String, Vec<String>), String> {
    let project = projects
        .iter()
        .find(|p| p["id"] == id)
        .ok_or("Unknown local Codex project; refresh list_codex_creation_options")?;
    let roots = project["roots"]
        .as_array()
        .ok_or("Unsupported project roots")?
        .iter()
        .map(|r| {
            r["path"]
                .as_str()
                .map(str::to_owned)
                .ok_or("Invalid project path".to_owned())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let cwd = path
        .map(str::to_owned)
        .or_else(|| roots.first().cloned())
        .ok_or("Project has no local directory")?;
    if !roots.contains(&cwd) || !Path::new(&cwd).is_absolute() || !Path::new(&cwd).is_dir() {
        return Err(
            "project_path must be an existing directory returned for the selected project".into(),
        );
    }
    if roots
        .iter()
        .any(|r| !Path::new(r).is_absolute() || !Path::new(r).is_dir())
    {
        return Err("A selected project root is unavailable".into());
    }
    Ok((project, cwd, roots))
}

async fn defaults(client: &mut QueueWriter, cwd: Option<&str>) -> Result<Value, String> {
    let config = client
        .request("config/read", json!({"includeLayers":false,"cwd":cwd}))
        .await?;
    Ok(
        json!({"model":config["config"]["model"], "reasoningEffort":config["config"]["model_reasoning_effort"]}),
    )
}

fn check_model(models: &[Value], defaults: &Value, request: &CreateRequest) -> Result<(), String> {
    let model = request
        .model
        .as_deref()
        .or_else(|| defaults["model"].as_str());
    let selected = if let Some(model) = model {
        models.iter().find(|m| m["model"] == model)
    } else {
        models.iter().find(|m| m["isDefault"] == true)
    };
    if request.model.is_some() && selected.is_none() {
        return Err("Unknown Codex model; use list_codex_creation_options".into());
    }
    if let Some(effort) = request.reasoning_effort.as_deref() {
        let supported = selected
            .and_then(|m| m["supportedReasoningEfforts"].as_array())
            .is_some_and(|a| a.iter().any(|e| e["reasoningEffort"] == effort));
        if !supported {
            return Err("Selected model does not support this reasoning_effort".into());
        }
    }
    Ok(())
}

async fn connect() -> Result<QueueWriter, String> {
    #[cfg(unix)]
    {
        let root = crate::codex_bridge::home()?;
        let ipc = crate::codex_bridge::DesktopIpc::connect(&root.join("ipc/ipc.sock")).await?;
        let desktop = crate::codex_queue::Desktop::locate(&ipc)?;
        QueueWriter::connect_metadata(&desktop.cli, &root, true).await
    }
    #[cfg(not(unix))]
    {
        Err("Native Codex creation is not supported on this platform".into())
    }
}

pub(crate) async fn options(project_id: Option<&str>) -> Result<Value, String> {
    let mut client = connect().await?;
    let result = async {
        let projects = pages(&mut client, "project/list").await?;
        let cwd = project_id.map(|id| project(&projects, id, None).map(|p| p.1)).transpose()?;
        let models = pages(&mut client, "model/list").await?;
        let defaults = defaults(&mut client, cwd.as_deref()).await?;
        Ok(json!({"hostId":"local","projects":projects.iter().map(|p| json!({"id":p["id"],"name":p["name"],"roots":p["roots"]})).collect::<Vec<_>>(),
            "models":models.iter().map(|m| json!({"id":m["id"],"model":m["model"],"displayName":m["displayName"],"isDefault":m["isDefault"],
                "defaultReasoningEffort":m["defaultReasoningEffort"],"supportedReasoningEfforts":m["supportedReasoningEfforts"]})).collect::<Vec<_>>(),
            "defaults":defaults,"projectId":project_id}))
    }.await;
    client.close().await;
    result
}

fn init(db: &Connection) -> Result<(), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS codex_creations (
        source_id TEXT NOT NULL, client_key TEXT NOT NULL, request TEXT NOT NULL,
        marker TEXT NOT NULL, created_at INTEGER NOT NULL, target_id TEXT,
        PRIMARY KEY(source_id,client_key))",
    )
    .map_err(|e| e.to_string())
}

fn completed(
    db: &Connection,
    source: &str,
    request: &CreateRequest,
) -> Result<Option<ConversationMessage>, String> {
    init(db)?;
    let previous: Option<(String, Option<String>)> = db
        .query_row(
            "SELECT request,target_id FROM codex_creations WHERE source_id=?1 AND client_key=?2",
            params![source, request.client_key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((previous, target)) = previous {
        if previous != serde_json::to_string(request).map_err(|e| e.to_string())? {
            return Err("Client key already belongs to different creation arguments".into());
        }
        let id: Option<String> = db
            .query_row(
                "SELECT id FROM peer_messages WHERE source_id=?1 AND client_key=?2",
                params![source, request.client_key],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(id) = id {
            let receipt = conversation_messages::receipt_at(db, source, &id)?.message;
            if target.map(|id| format!("codex:{id}")).as_deref() != Some(&receipt.target_id)
                || receipt.text != request.message
                || receipt.delivery_mode != "steer"
                || receipt.in_reply_to.is_some()
            {
                return Err("Client key already belongs to another message".into());
            }
            return Ok(Some(receipt));
        }
    }
    Ok(None)
}

// Recovery reads only the header of newly created native files, never message
// bodies. The marker is minted by this host before thread/start is dispatched.
fn recover_target(root: &Path, marker: &str, created: i64) -> Result<Option<String>, String> {
    let date =
        chrono::DateTime::from_timestamp_millis(created).ok_or("Invalid creation timestamp")?;
    let mut found = None;
    for offset in [-1, 0, 1] {
        let day = date + chrono::Duration::days(offset);
        let dir = root
            .join("sessions")
            .join(day.format("%Y/%m/%d").to_string());
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten().take(10000) {
            let path = entry.path();
            if path.extension().is_none_or(|e| e != "jsonl") {
                continue;
            }
            let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
            let mut line = String::new();
            std::io::BufReader::new(file.take(8 * 1024 * 1024))
                .read_line(&mut line)
                .map_err(|e| e.to_string())?;
            let Ok(row) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if row["type"] != "session_meta" || row["payload"]["thread_source"] != marker {
                continue;
            }
            let id = row["payload"]["id"]
                .as_str()
                .ok_or("Native creation header has no ID")?;
            uuid::Uuid::parse_str(id).map_err(|_| "Invalid native creation ID")?;
            if found.as_deref().is_some_and(|old| old != id) {
                return Err("Ambiguous native creation identity".into());
            }
            found = Some(id.into());
        }
    }
    Ok(found)
}

pub(crate) async fn create(
    source: &str,
    mut request: CreateRequest,
) -> Result<ConversationMessage, String> {
    request.validate()?;
    uuid::Uuid::parse_str(source).map_err(|_| "Creation requires a bound Black Box source")?;
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let _guard = LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    let mut db = conversation_messages::open()?;
    // A completed idempotent retry needs no desktop connection or model catalog.
    if let Some(receipt) = completed(&db, source, &request)? {
        return Ok(receipt);
    }
    let mut client = connect().await?;
    let result = prepare(
        &mut db,
        &mut client,
        &crate::codex_bridge::home()?,
        source,
        &request,
    )
    .await;
    // Closing is required, even on error. A creator must never own execution of
    // the first input or consume messages queued by the desktop's wake handler.
    client.close().await;
    let target = result?;
    conversation_messages::enqueue_at(
        &mut db,
        source,
        &format!("codex:{target}"),
        &request.message,
        &request.client_key,
        "steer",
    )
}

async fn prepare(
    db: &mut Connection,
    client: &mut QueueWriter,
    root: &Path,
    source: &str,
    request: &CreateRequest,
) -> Result<String, String> {
    init(db)?;
    let encoded = serde_json::to_string(request).map_err(|e| e.to_string())?;
    let old: Option<(String,String,i64,Option<String>)> = db.query_row(
        "SELECT request,marker,created_at,target_id FROM codex_creations WHERE source_id=?1 AND client_key=?2",
        params![source,request.client_key], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))
    ).optional().map_err(|e| e.to_string())?;
    if let Some((previous, _, _, _)) = &old {
        if previous != &encoded {
            return Err("Client key already belongs to different creation arguments".into());
        }
    } else {
        let used: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM peer_messages WHERE source_id=?1 AND client_key=?2)",
                params![source, request.client_key],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if used {
            return Err("Client key already belongs to another message".into());
        }
    }
    if let Some((_, _, _, Some(target))) = &old {
        let sent: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM peer_messages WHERE source_id=?1 AND client_key=?2)",
                params![source, request.client_key],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if sent {
            return Ok(target.clone());
        }
    }
    let projects = pages(client, "project/list").await?;
    let (_, cwd, roots) = project(
        &projects,
        &request.project_id,
        request.project_path.as_deref(),
    )?;
    let models = pages(client, "model/list").await?;
    let default = defaults(client, Some(&cwd)).await?;
    check_model(&models, &default, request)?;
    let (target, just_created) = if let Some((_, marker, created, target)) = old {
        let target = match target { Some(id) => Some(id), None => recover_target(root, &marker, created)? }
            .ok_or("Native creation acknowledgement is unconfirmed; no duplicate chat was created. Retry with the same client_key after checking the desktop.")?;
        (target, false)
    } else {
        let marker = format!("blackbox-create:{}", uuid::Uuid::new_v4());
        db.execute("INSERT INTO codex_creations(source_id,client_key,request,marker,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![source,request.client_key,encoded,marker,chrono::Utc::now().timestamp_millis()]).map_err(|e| e.to_string())?;
        let mut args = json!({"cwd":cwd,"projectId":request.project_id,"runtimeWorkspaceRoots":roots,
            "ephemeral":false,"threadSource":marker,"allowProviderModelFallback":false});
        if let Some(model) = &request.model {
            args["model"] = json!(model);
        }
        if let Some(effort) = &request.reasoning_effort {
            args["config"] = json!({"model_reasoning_effort":effort});
        }
        let created = client.request("thread/start", args).await?;
        let target = created["thread"]["id"]
            .as_str()
            .ok_or("Missing native thread creation ID")?
            .to_owned();
        uuid::Uuid::parse_str(&target).map_err(|_| "Invalid native thread creation ID")?;
        db.execute(
            "UPDATE codex_creations SET target_id=?3 WHERE source_id=?1 AND client_key=?2",
            params![source, request.client_key, target],
        )
        .map_err(|e| e.to_string())?;
        client
            .request(
                "thread/name/set",
                json!({"threadId":target,"name":request.title}),
            )
            .await?;
        // Persist the effective settings even when both overrides were omitted;
        // empty native drafts otherwise lose them when their creator exits.
        client.request("thread/settings/update", json!({"threadId":target,"model":created["model"],"effort":created["reasoningEffort"]})).await?;
        (target, true)
    };
    if !just_created {
        let thread = client
            .request(
                "thread/read",
                json!({"threadId":target,"includeTurns":false}),
            )
            .await?["thread"]
            .clone();
        if thread["preview"].as_str().is_some_and(|s| !s.is_empty()) {
            return Err(
                "Created chat was used before initial delivery; inspect it before continuing"
                    .into(),
            );
        }
    }
    // Persist project membership after the native settings write; on some
    // desktop versions the empty draft's settings update rebuilds its metadata.
    client
        .request(
            "thread/metadata/update",
            json!({"threadId":target,"projectId":request.project_id}),
        )
        .await?;
    let thread = client
        .request(
            "thread/read",
            json!({"threadId":target,"includeTurns":false}),
        )
        .await?["thread"]
        .clone();
    if thread["projectId"] != request.project_id
        || thread["cwd"] != cwd
        || request
            .model
            .as_ref()
            .is_some_and(|m| thread["model"] != *m)
        || request
            .reasoning_effort
            .as_ref()
            .is_some_and(|e| thread["reasoningEffort"] != *e)
        || thread["model"].as_str().is_none()
    {
        return Err(format!("Created chat settings could not be verified (model={}, effort={}, project_matches={}, path_matches={}); initial task has not been sent",
        thread["model"], thread["reasoningEffort"], thread["projectId"] == request.project_id, thread["cwd"] == cwd));
    }
    client
        .request(
            "thread/name/set",
            json!({"threadId":target,"name":request.title}),
        )
        .await?;
    db.execute(
        "UPDATE codex_creations SET target_id=?3 WHERE source_id=?1 AND client_key=?2",
        params![source, request.client_key, target],
    )
    .map_err(|e| e.to_string())?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    const SOURCE: &str = "10000000-0000-4000-8000-000000000001";
    fn request() -> CreateRequest {
        CreateRequest {
            title: "Review".into(),
            message: "Start the review".into(),
            client_key: "once".into(),
            project_id: "project".into(),
            model: Some("test-model".into()),
            reasoning_effort: Some("high".into()),
            project_path: None,
        }
    }
    #[test]
    fn options_reject_unavailable_project_roots_models_and_efforts() {
        let dir = tempfile::tempdir().unwrap();
        let projects = vec![json!({"id":"project","roots":[{"path":dir.path()}]})];
        assert!(project(&projects, "project", None).is_ok());
        assert!(project(&projects, "missing", None).is_err());
        assert!(project(&projects, "project", Some("/not-a-returned-root")).is_err());
        let models = vec![
            json!({"model":"test-model","isDefault":true,"supportedReasoningEfforts":[{"reasoningEffort":"high"}]}),
        ];
        assert!(check_model(&models, &json!({}), &request()).is_ok());
        let mut bad = request();
        bad.reasoning_effort = Some("ultra".into());
        assert!(check_model(&models, &json!({}), &bad).is_err());
        bad = request();
        bad.model = Some("missing".into());
        assert!(check_model(&models, &json!({}), &bad).is_err());
        bad = request();
        bad.model = None;
        assert!(check_model(&models, &json!({"model":"test-model"}), &bad).is_ok());
        assert!(check_model(&models, &json!({"model":"unknown-custom-model"}), &bad).is_err());
        bad.reasoning_effort = None;
        assert!(check_model(&models, &json!({"model":"unknown-custom-model"}), &bad).is_ok());
        bad.message = " ".into();
        assert!(bad.validate().is_err());
    }
    #[test]
    fn lost_ack_recovery_requires_exact_creation_marker_in_native_header() {
        let dir = tempfile::tempdir().unwrap();
        let now = chrono::Utc::now();
        let day = dir
            .path()
            .join("sessions")
            .join(now.format("%Y/%m/%d").to_string());
        std::fs::create_dir_all(&day).unwrap();
        let id = "20000000-0000-4000-8000-000000000002";
        std::fs::write(day.join("native.jsonl"), format!("{}\n", json!({"type":"session_meta","payload":{"id":id,"thread_source":"blackbox-create:test"}}))).unwrap();
        assert_eq!(
            recover_target(dir.path(), "blackbox-create:test", now.timestamp_millis()).unwrap(),
            Some(id.into())
        );
        assert_eq!(
            recover_target(dir.path(), "blackbox-create:other", now.timestamp_millis()).unwrap(),
            None
        );
    }

    #[test]
    fn completed_retry_preserves_terminal_receipt_and_rejects_key_collisions() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = conversation_messages::open_at(&dir.path().join("messages.sqlite")).unwrap();
        let request = request();
        let target = "20000000-0000-4000-8000-000000000002";
        assert!(completed(&db, SOURCE, &request).unwrap().is_none());
        db.execute(
            "INSERT INTO codex_creations VALUES(?1,?2,?3,'marker',0,?4)",
            params![
                SOURCE,
                request.client_key,
                serde_json::to_string(&request).unwrap(),
                target
            ],
        )
        .unwrap();
        let mut receipt = conversation_messages::enqueue_at(
            &mut db,
            SOURCE,
            &format!("codex:{target}"),
            &request.message,
            &request.client_key,
            "steer",
        )
        .unwrap();
        db.execute(
            "UPDATE peer_messages SET status='delivered' WHERE id=?1",
            [&receipt.id],
        )
        .unwrap();
        receipt.status = "delivered".into();
        assert_eq!(
            completed(&db, SOURCE, &request).unwrap(),
            Some(receipt.clone())
        );
        let mut changed = request.clone();
        changed.reasoning_effort = Some("low".into());
        assert!(completed(&db, SOURCE, &changed).is_err());
        db.execute(
            "UPDATE peer_messages SET target_id=?1 WHERE id=?2",
            params![SOURCE, receipt.id],
        )
        .unwrap();
        assert!(completed(&db, SOURCE, &request).is_err());
    }

    #[tokio::test]
    #[ignore = "Requires an isolated native Codex fixture; never use a production profile"]
    async fn installed_native_creation_contract() {
        let root =
            std::path::PathBuf::from(std::env::var("BLACKBOX_CODEX_CREATION_FIXTURE").unwrap());
        let cli = std::path::PathBuf::from(std::env::var("BLACKBOX_CODEX_QUEUE_CLI").unwrap());
        assert!(root.starts_with(std::env::var("BLACKBOX_DEV_PROFILE_ROOT").unwrap()));
        let mut request: CreateRequest =
            serde_json::from_slice(&std::fs::read(root.join("creation-request.json")).unwrap())
                .unwrap();
        request.validate().unwrap();
        let mut db =
            conversation_messages::open_at(&root.join("creation-receipts.sqlite")).unwrap();
        let mut client = QueueWriter::connect_metadata(&cli, &root, true)
            .await
            .unwrap();
        // The invalid effort must fail before allocating any native conversation.
        let mut invalid = request.clone();
        invalid.reasoning_effort = Some("not-an-effort".into());
        assert!(prepare(&mut db, &mut client, &root, SOURCE, &invalid)
            .await
            .is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM codex_creations", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        let target = prepare(&mut db, &mut client, &root, SOURCE, &request)
            .await
            .unwrap();
        client.close().await;
        // A restarted metadata-only adapter must find the same native draft and
        // retained preferences without invoking a turn or modifying a rollout.
        db.execute("UPDATE codex_creations SET target_id=NULL", [])
            .unwrap();
        let mut client = QueueWriter::connect_metadata(&cli, &root, true)
            .await
            .unwrap();
        assert_eq!(
            prepare(&mut db, &mut client, &root, SOURCE, &request)
                .await
                .unwrap(),
            target
        );
        let mut changed = request.clone();
        changed.project_id = "different".into();
        assert!(prepare(&mut db, &mut client, &root, SOURCE, &changed)
            .await
            .is_err());
        let native = client
            .request(
                "thread/read",
                json!({"threadId":target,"includeTurns":true}),
            )
            .await
            .unwrap();
        assert!(native["thread"]["turns"].as_array().unwrap().is_empty());
        assert_eq!(native["thread"]["model"], request.model.as_deref().unwrap());
        assert_eq!(
            native["thread"]["reasoningEffort"],
            request.reasoning_effort.as_deref().unwrap()
        );
        assert_eq!(native["thread"]["projectId"], request.project_id);
        client.close().await;
        let receipt = conversation_messages::enqueue_at(
            &mut db,
            SOURCE,
            &format!("codex:{target}"),
            &request.message,
            &request.client_key,
            "steer",
        )
        .unwrap();
        assert_eq!(
            conversation_messages::enqueue_at(
                &mut db,
                SOURCE,
                &receipt.target_id,
                &request.message,
                &request.client_key,
                "steer"
            )
            .unwrap(),
            receipt
        );
        let mut queue = QueueWriter::connect_metadata(&cli, &root, false)
            .await
            .unwrap();
        let queued = queue.request("thread/queue/add", json!({"threadId":target,"clientUserMessageId":receipt.id,"input":crate::codex_bridge::peer_input(&receipt)})).await.unwrap();
        assert_eq!(
            queued["queuedSubmission"]["clientUserMessageId"],
            receipt.id
        );
        assert_eq!(
            completed(&db, SOURCE, &request).unwrap(),
            Some(receipt.clone())
        );
        queue.close().await;
        std::fs::write(
            root.join("creation-receipt.json"),
            serde_json::to_vec_pretty(&receipt).unwrap(),
        )
        .unwrap();
    }
}
