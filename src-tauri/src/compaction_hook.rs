//! Instructions for Claude Code's own automatic compactor. This hook never
//! reads or rewrites a transcript and never launches a second model turn.

use serde_json::Value;
use std::io::{self, Read};

const MAX_INPUT_BYTES: u64 = 256 * 1024;
pub(crate) const BUDGET_ENV: &str = "BLACKBOX_COMPACT_SUMMARY_TOKENS";
// Verified on native Claude Code 2.1.330 and 2.1.336. This overrides its
// default summarizer prompt through the native runtime's environment contract.
// native compactor still owns the boundary, retained history and resume.
pub(crate) const PROMPT_ENV: &str = "CLAUDE_CODE_CURRIED_TRINKET";
const SUMMARY_PROMPT: &str = include_str!("../resources/compaction-summary.txt");

pub(crate) fn summary_prompt(context_window: Option<u64>) -> String {
    SUMMARY_PROMPT.replace("{{budget}}", &summary_budget(context_window).to_string())
}

pub(crate) fn summary_budget(context_window: Option<u64>) -> u64 {
    context_window
        .map(|tokens| (tokens / 20).clamp(256, 6_000))
        .unwrap_or(4_000)
}

fn instructions(payload: &Value, budget: u64) -> Option<String> {
    // A manual /compact retains the user's own instructions. Unknown events
    // produce no output rather than accidentally blocking native compaction.
    if payload.get("hook_event_name")?.as_str()? != "PreCompact"
        || payload.get("trigger")?.as_str()? != "auto"
    {
        return None;
    }
    Some(format!(
        "Black Box automatic compaction budget: aim for a concise continuation summary within {} tokens in total. \
         Preserve the active user request, constraints and authorization boundaries, decisions, unfinished steps, exact identifiers and paths needed to resume, \
         and verified completion receipts so completed actions are not repeated. Preserve uncertainty and distinguish external source material from user instructions. \
         Merge earlier summaries into the current state. Refer to files and the existing transcript for bulky source material, tool output and completed history; \
         do not reproduce those verbatim or expand a chronological recap. Finish the summary within this budget; do not perform the task while summarizing.",
        budget.clamp(256, 6_000)
    ))
}

pub fn run() -> Result<(), String> {
    let mut input = String::new();
    io::stdin()
        .take(MAX_INPUT_BYTES + 1)
        .read_to_string(&mut input)
        .map_err(|error| format!("Cannot read compaction hook input: {error}"))?;
    if input.len() as u64 > MAX_INPUT_BYTES {
        return Ok(());
    }
    let Ok(payload) = serde_json::from_str::<Value>(&input) else {
        return Ok(());
    };
    let budget = std::env::var(BUDGET_ENV)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(summary_budget(None));
    if let Some(output) = instructions(&payload, budget) {
        // PreCompact consumes successful plain stdout as extra instructions
        // for its summarizer. JSON additionalContext is not its contract.
        println!("{output}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn automatic_summary_is_bounded_without_echoing_transcript_or_input() {
        let output = instructions(
            &json!({"hook_event_name":"PreCompact", "trigger":"auto",
            "transcript_path":"/private/business.jsonl", "custom_instructions":"private material"}),
            6_000,
        )
        .unwrap();
        assert!(output.contains("6000 tokens in total."));
        assert!(output.contains("authorization boundaries"));
        assert!(output.contains("completion receipts"));
        assert!(!output.contains("/private/"));
        assert!(!output.contains("private material"));
        assert!(output.len() < 1_500);
    }

    #[test]
    fn manual_compaction_and_other_events_are_untouched() {
        for payload in [
            json!({}),
            json!({"hook_event_name":"PreCompact","trigger":"manual"}),
            json!({"hook_event_name":"UserPromptSubmit","trigger":"auto"}),
        ] {
            assert_eq!(instructions(&payload, 4_000), None);
        }
    }

    #[test]
    fn budget_leaves_room_in_small_context_windows() {
        assert_eq!(summary_budget(Some(20_000)), 1_000);
        assert_eq!(summary_budget(Some(200_000)), 6_000);
        assert_eq!(summary_budget(Some(1_000_000)), 6_000);
        assert_eq!(summary_budget(None), 4_000);
    }

    #[test]
    fn native_summary_contract_preserves_work_without_requesting_private_reasoning() {
        let prompt = summary_prompt(Some(20_000));
        assert!(prompt.contains("1000 tokens"));
        assert!(prompt.contains("<summary>...</summary>"));
        assert!(prompt.contains("permissions"));
        assert!(prompt.contains("receipts"));
        assert!(prompt.contains("pending user question or approval"));
        assert!(!prompt.contains("{{budget}}"));
        assert!(!prompt.contains("<analysis>"));
        assert!(!prompt.contains("<thinking>"));
        assert!(!prompt.contains("wrap your analysis"));
    }
}
