//! A metadata-only cursor for the newest public lead answer. Never return text,
//! reasoning, tool output or filesystem mtime as an unread signal.
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ReplyCursor {
    pub id: String,
    pub at: u64,
    #[serde(rename = "recordUuid", skip_serializing_if = "Option::is_none")]
    pub record_uuid: Option<String>,
    // The cursor emitted before apiBlockIndex was honored. This only repairs
    // the latest pointer; it is not evidence that the user read this answer.
    #[serde(rename = "legacyId", skip_serializing_if = "Option::is_none")]
    pub legacy_id: Option<String>,
}

#[derive(Default)]
struct Projection {
    monitor: bool,
    owners: HashMap<String, bool>,
    latest: Option<ReplyCursor>,
}

fn child(event: &Value) -> bool {
    event["isSidechain"] == true
        || event
            .get("parent_tool_use_id")
            .or_else(|| event.get("parentToolUseId"))
            .and_then(Value::as_str)
            .is_some_and(|id| !id.trim().is_empty())
        || !event["sourceToolAssistantUUID"].is_null()
}

fn text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.into();
    }
    content
        .as_array()
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|b| b.as_str().or_else(|| b["text"].as_str()))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default()
}

fn public_text(text: &str) -> bool {
    let text = text.trim();
    let control_only = [
        "::inbox-item{",
        "::automation-needs-attention{",
        "::automation-failed{",
    ]
    .iter()
    .any(|prefix| text.starts_with(prefix))
        && text.ends_with('}')
        && !text.contains('\n');
    !text.is_empty()
        && !control_only
        && !text.starts_with('<')
        && !matches!(
            text,
            "No response requested."
                | "No response requested"
                | "[Request interrupted by user]"
                | "(no content)"
                | "No content"
        )
        && !text.starts_with("This session is being continued")
        && !text.starts_with("Analysis:\n")
        && !text.starts_with("Summary:\n")
        && !text.starts_with("In this environment you have access to")
        && !text.starts_with("Human:")
        && !text.contains("system-reminder>")
}

impl Projection {
    fn ingest(&mut self, event: Value) {
        if child(&event) {
            return;
        }
        let kind = event["type"].as_str().unwrap_or("");
        let content = event["message"].get("content").unwrap_or(&event["content"]);
        if matches!(kind, "user" | "human") {
            if [
                "tool_use_result",
                "toolUseResult",
                "tool_result",
                "toolResult",
            ]
            .iter()
            .any(|key| event.get(key).is_some())
                || content
                    .as_array()
                    .is_some_and(|blocks| blocks.iter().any(|b| b["type"] == "tool_result"))
            {
                return;
            }
            let text = text(content);
            let text = text.trim();
            let lower = text.to_lowercase();
            if (lower.starts_with("<task-notification") && lower.ends_with("</task-notification>"))
                || event["turnOrigin"] == "task_notification"
                || event["origin"]["kind"] == "task-notification"
            {
                let monitor = lower
                    .split_once("<summary>")
                    .is_some_and(|(_, tail)| tail.trim_start().starts_with("monitor event:"));
                let progress = lower
                    .split_once("<event>")
                    .and_then(|(_, tail)| tail.trim_start().strip_prefix("progress"))
                    .is_some_and(|rest| rest.chars().next().is_none_or(|c| !c.is_alphanumeric()));
                self.monitor = monitor && progress;
            } else if !text.is_empty()
                && !text.starts_with('<')
                && event["isMeta"] != true
                && event["isCompactSummary"] != true
                && event["promptSource"] != "system"
            {
                self.monitor = false;
            }
            return;
        }
        if kind != "assistant" || event["isMeta"] == true {
            return;
        }
        let Some(id) = event["message"]["id"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .or_else(|| event["uuid"].as_str())
        else {
            return;
        };
        let monitor = *self.owners.entry(id.trim().into()).or_insert(self.monitor);
        if monitor
            || event["isApiErrorMessage"] == true
            || event["message"]["stop_reason"] != "end_turn"
        {
            return;
        }
        let at = event["timestamp"].as_u64().or_else(|| {
            event["timestamp"]
                .as_str()
                .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
                .and_then(|ts| u64::try_from(ts.timestamp_millis()).ok())
        });
        let Some(at) = at else {
            return;
        };
        // Match assistantTextMessageId in the session loader: JSONL can split
        // one API message into records whose local index is always zero.
        let offset = event["apiBlockIndex"].as_u64().unwrap_or(0);
        let id = id.trim().to_owned();
        let projected = crate::conversation_projection::without_thinking(event);
        if let Some(blocks) = projected["message"]["content"].as_array() {
            let record_uuid = (blocks.iter().filter(|b| b["type"] == "text").count() == 1)
                .then(|| {
                    projected["uuid"]
                        .as_str()
                        .filter(|id| !id.trim().is_empty())
                })
                .flatten()
                .map(str::to_owned);
            for (index, block) in blocks.iter().enumerate() {
                if block["type"] == "text" && block["text"].as_str().is_some_and(public_text) {
                    if self.latest.as_ref().is_none_or(|latest| at >= latest.at) {
                        self.latest = Some(ReplyCursor {
                            id: format!("{id}_text_{}", offset.saturating_add(index as u64)),
                            at,
                            record_uuid: record_uuid.clone(),
                            legacy_id: (offset > 0).then(|| format!("{id}_text_{index}")),
                        });
                    }
                }
            }
        }
    }
}

#[derive(Default)]
struct CacheEntry {
    len: u64,
    modified: Option<SystemTime>,
    offset: u64,
    // Verify the append boundary without keeping any transcript bytes in cache.
    boundary_hash: u64,
    projection: Projection,
}

fn boundary_hash(file: &mut File, offset: u64) -> io::Result<u64> {
    use std::hash::{Hash, Hasher};
    let start = offset.saturating_sub(128);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = vec![0; (offset - start) as usize];
    file.read_exact(&mut bytes)?;
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut hash);
    Ok(hash.finish())
}

impl CacheEntry {
    fn read(&mut self, path: &Path) -> io::Result<Option<ReplyCursor>> {
        let mut file = File::open(path)?;
        let metadata = file.metadata()?;
        let len = metadata.len();
        let modified = metadata.modified().ok();
        if self.modified.is_some() && self.modified == modified && self.len == len {
            return Ok(self.projection.latest.clone());
        }
        if len < self.len
            || (len == self.len && self.modified != modified)
            || (self.offset > 0 && boundary_hash(&mut file, self.offset)? != self.boundary_hash)
        {
            *self = Self::default();
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut reader = BufReader::new(file.take(len - self.offset));
        let mut line = Vec::new();
        loop {
            line.clear();
            let count = reader.read_until(b'\n', &mut line)?;
            if count == 0 {
                break;
            }
            let parsed = serde_json::from_slice::<Value>(&line);
            // A complete legacy last record may have no trailing newline. Only
            // retain an incomplete record for the next append.
            if !line.ends_with(b"\n") && parsed.is_err() {
                break;
            }
            self.offset += count as u64;
            if let Ok(event) = parsed {
                self.projection.ingest(event);
            }
        }
        let mut file = reader.into_inner().into_inner();
        self.boundary_hash = boundary_hash(&mut file, self.offset)?;
        self.len = len;
        self.modified = modified;
        Ok(self.projection.latest.clone())
    }
}

pub fn latest_reply(path: &Path) -> io::Result<Option<ReplyCursor>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CacheEntry>>> = OnceLock::new();
    let mut cache = CACHE
        .get_or_init(Mutex::default)
        .lock()
        .map_err(|_| io::Error::other("Reply cursor cache unavailable"))?;
    cache.entry(path.into()).or_default().read(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn answer(id: &str, at: u64) -> Value {
        json!({"type":"assistant","timestamp":at,"message":{"id":id,"stop_reason":"end_turn","content":[{"type":"thinking","thinking":"PRIVATE_SENTINEL"},{"type":"text","text":"Visible answer"}]}})
    }
    #[test]
    fn only_public_lead_answers_advance_cursor() {
        let mut p = Projection::default();
        p.ingest(answer("first", 10));
        let expected = ReplyCursor {
            id: "first_text_0".into(),
            at: 10,
            record_uuid: None,
            legacy_id: None,
        };
        let mut progress = answer("progress", 20);
        progress["message"]["stop_reason"] = "tool_use".into();
        p.ingest(progress);
        let mut child = answer("child", 30);
        child["parent_tool_use_id"] = "tool1".into();
        p.ingest(child);
        let mut error = answer("error", 40);
        error["isApiErrorMessage"] = true.into();
        p.ingest(error);
        p.ingest(json!({"type":"user","timestamp":50,"message":{"content":"next question"}}));
        p.ingest(json!({"type":"last-prompt","timestamp":60}));
        assert_eq!(p.latest, Some(expected));
        assert!(!serde_json::to_string(&p.latest)
            .unwrap()
            .contains("PRIVATE"));
    }
    #[test]
    fn monitor_provenance_survives_tool_results_and_late_receipts() {
        let mut p = Projection::default();
        p.ingest(answer("human", 10));
        p.ingest(json!({"type":"user","message":{"content":"<task-notification><summary>Monitor event: updated</summary><event>PROGRESS</event></task-notification>"}}));
        p.ingest(
            json!({"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}}),
        );
        p.ingest(answer("monitor", 20));
        assert_eq!(p.latest.unwrap().id, "human_text_0");
        p.latest = None;
        p.ingest(json!({"type":"user","message":{"content":"Please continue"}}));
        p.ingest(answer("monitor", 25));
        assert!(p.latest.is_none());
        p.ingest(answer("new-human", 30));
        assert_eq!(p.latest.unwrap().id, "new-human_text_0");
    }
    #[test]
    fn hidden_and_control_only_text_does_not_create_an_unread_reply() {
        let mut projection = Projection::default();
        for text in [
            "",
            "No response requested.",
            "<system-reminder>hidden</system-reminder>",
            "::inbox-item{title=\"complete\"}",
        ] {
            let mut event = answer("hidden", 10);
            event["message"]["content"] = json!([{"type":"text","text":text}]);
            projection.ingest(event);
        }
        assert!(projection.latest.is_none());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("no-newline.jsonl");
        std::fs::write(&path, answer("complete", 30).to_string()).unwrap();
        assert_eq!(
            CacheEntry::default().read(&path).unwrap().unwrap().id,
            "complete_text_0"
        );
    }

    #[test]
    fn split_native_text_uses_the_same_slot_as_the_session_loader() {
        let mut projection = Projection::default();
        projection.ingest(
            json!({"type":"assistant", "uuid":"answer-record", "timestamp":30,
            "apiBlockIndex":1, "message":{"id":"answer", "stop_reason":"end_turn",
            "content":[{"type":"text", "text":"Visible answer"}]}}),
        );
        let cursor = serde_json::to_value(projection.latest.unwrap()).unwrap();
        assert_eq!(cursor["id"], "answer_text_1");
        assert_eq!(cursor["recordUuid"], "answer-record");
        assert_eq!(cursor["legacyId"], "answer_text_0");
    }

    #[test]
    fn multiple_text_blocks_keep_distinct_slots_without_a_shared_record_alias() {
        let mut projection = Projection::default();
        projection.ingest(
            json!({"type":"assistant", "uuid":"two-blocks", "timestamp":30,
            "apiBlockIndex":2, "message":{"id":"answer", "stop_reason":"end_turn",
            "content":[{"type":"text", "text":"First"}, {"type":"text", "text":"Second"}]}}),
        );
        let cursor = serde_json::to_value(projection.latest.unwrap()).unwrap();
        assert_eq!(cursor["id"], "answer_text_3");
        assert!(cursor["recordUuid"].is_null());
        assert_eq!(cursor["legacyId"], "answer_text_1");
    }

    #[test]
    fn append_partial_record_restart_and_rewrite_are_consistent() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        std::fs::write(&path, format!("{}\n", answer("a", 10))).unwrap();
        let mut cache = CacheEntry::default();
        assert_eq!(cache.read(&path).unwrap().unwrap().id, "a_text_0");
        let next = format!("{}\n", answer("b", 20));
        let split = next.len() / 2;
        let mut out = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        out.write_all(&next.as_bytes()[..split]).unwrap();
        assert_eq!(cache.read(&path).unwrap().unwrap().id, "a_text_0");
        out.write_all(&next.as_bytes()[split..]).unwrap();
        assert_eq!(
            cache.read(&path).unwrap(),
            CacheEntry::default().read(&path).unwrap()
        );
        assert_eq!(cache.read(&path).unwrap().unwrap().id, "b_text_0");
        std::fs::write(&path, format!("{}\n", answer("rewound", 5))).unwrap();
        assert_eq!(cache.read(&path).unwrap().unwrap().id, "rewound_text_0");
    }
}
