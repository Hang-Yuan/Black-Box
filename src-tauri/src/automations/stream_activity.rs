//! Observe native NDJSON without treating compact liveness heartbeats as work.
//! The caller retains the stdout bytes; this observer retains only offsets and
//! per-agent output counters, never another copy of the transcript.
use serde_json::Value;
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct StreamActivity {
    scanned: usize,
    frame_start: usize,
    compact_output: HashMap<String, u64>,
}

impl StreamActivity {
    pub(super) fn observe(&mut self, stdout: &[u8]) -> bool {
        let mut progress = false;
        for index in self.scanned..stdout.len() {
            if stdout[index] != b'\n' {
                continue;
            }
            if let Ok(event) = serde_json::from_slice::<Value>(&stdout[self.frame_start..index]) {
                progress |= self.event(&event);
            }
            self.frame_start = index + 1;
        }
        self.scanned = stdout.len();
        // Preserve ordinary large streaming responses split across pipe reads.
        // A partial heartbeat during compaction cannot refresh the deadline.
        progress || (self.compact_output.is_empty() && self.frame_start < stdout.len())
    }

    fn event(&mut self, event: &Value) -> bool {
        let scope = event["parent_tool_use_id"].as_str().unwrap_or("lead");
        if event["type"] == "system" && event["subtype"] == "status" {
            if event["status"] == "compacting" {
                let chars = event["compact_output_chars"].as_u64().unwrap_or(0);
                let Some(previous) = self.compact_output.get_mut(scope) else {
                    self.compact_output.insert(scope.to_owned(), chars);
                    return true;
                };
                let grew = chars > *previous;
                *previous = (*previous).max(chars);
                return grew;
            }
            if matches!(event["compact_result"].as_str(), Some("success" | "failed")) {
                return self.compact_output.remove(scope).is_some();
            }
            if self.compact_output.contains_key(scope) {
                return false;
            }
        }
        if event["type"] == "system" && event["subtype"] == "compact_boundary" {
            self.compact_output.remove(scope);
            return true;
        }
        if event["type"] == "system" && self.compact_output.contains_key(scope) {
            return false; // hook and retry banners do not grow the summary
        }
        if matches!(event["type"].as_str(), Some("assistant" | "result")) {
            self.compact_output.remove(scope);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn feed(state: &mut StreamActivity, bytes: &mut Vec<u8>, event: Value) -> bool {
        bytes.extend_from_slice(event.to_string().as_bytes());
        bytes.push(b'\n');
        state.observe(bytes)
    }

    #[test]
    fn compact_heartbeat_does_not_extend_idle_deadline() {
        let mut state = StreamActivity::default();
        let mut bytes = Vec::new();
        let status = json!({"type":"system","subtype":"status","status":"compacting","compact_output_chars":0});
        assert!(feed(&mut state, &mut bytes, status.clone()));
        for _ in 0..40 {
            assert!(!feed(&mut state, &mut bytes, status.clone()));
        }
        assert!(feed(
            &mut state,
            &mut bytes,
            json!({"type":"system","subtype":"status","status":"compacting","compact_output_chars":140})
        ));
        assert!(!feed(
            &mut state,
            &mut bytes,
            json!({"type":"system","subtype":"status","status":"compacting","compact_output_chars":139})
        ));
        assert!(!feed(
            &mut state,
            &mut bytes,
            json!({"type":"system","subtype":"api_retry","attempt":2})
        ));
        assert!(feed(
            &mut state,
            &mut bytes,
            json!({"type":"system","subtype":"status","status":null,"compact_result":"success"})
        ));
        assert!(feed(&mut state, &mut bytes, status)); // next compact cycle
    }

    #[test]
    fn split_status_frames_and_child_heartbeats_cannot_reset_progress() {
        let mut state = StreamActivity::default();
        let mut bytes = Vec::new();
        let status = json!({"type":"system","subtype":"status","status":"compacting","parent_tool_use_id":"child"});
        assert!(feed(&mut state, &mut bytes, status.clone()));
        let line = status.to_string() + "\n";
        for chunk in line.as_bytes().chunks(7) {
            bytes.extend_from_slice(chunk);
            assert!(!state.observe(&bytes));
        }
        assert!(feed(
            &mut state,
            &mut bytes,
            json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"work"}}})
        ));
        assert!(!feed(&mut state, &mut bytes, status));
        assert!(feed(
            &mut state,
            &mut bytes,
            json!({"type":"system","subtype":"status","status":null,"compact_result":"failed","parent_tool_use_id":"child"})
        ));
    }

    #[test]
    fn ordinary_large_frames_keep_their_activity_and_boundaries_finish_compact() {
        let mut state = StreamActivity::default();
        let mut bytes = b"{\"type\":\"assistant\",\"text\":\"partial".to_vec();
        assert!(state.observe(&bytes));
        bytes.extend_from_slice(b" output\"}\n");
        assert!(state.observe(&bytes));
        assert!(feed(
            &mut state,
            &mut bytes,
            json!({"type":"system","subtype":"status","status":"compacting"})
        ));
        assert!(feed(
            &mut state,
            &mut bytes,
            json!({"type":"system","subtype":"compact_boundary"})
        ));
        assert!(feed(&mut state, &mut bytes, json!({"type":"assistant"})));
    }
}
