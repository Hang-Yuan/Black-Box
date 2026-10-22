//! Completion checks are separate, tool-free invocations. Retrying a check
//! must never replay the task or replace its final report with reviewer text.
use super::*;

const OUTPUT_BUDGETS: [u32; 3] = [8192, 16384, 32768];
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(120);
const LEGACY_OVERFLOW: &str = "API Error: Claude's response exceeded the 2048 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.";

pub(super) fn is_legacy_failure(connection: &Connection, run_id: &str) -> Result<bool, String> {
    connection.query_row(
        "SELECT status='FAILED' AND error=?2 AND length(output)>0 FROM automation_runs WHERE run_id=?1",
        params![run_id, LEGACY_OVERFLOW], |row| row.get(0)).optional()
        .map(|value| value.unwrap_or(false)).map_err(|e| e.to_string())
}

pub(super) struct Recheck {
    definition: AutomationDefinition,
    run: AutomationRun,
    contract: run_contract::RunContract,
    cwd: PathBuf,
}

pub(super) fn claim(run_id: &str) -> Result<Recheck, String> {
    let mut connection = open_database()?;
    let run = query_automation_run(&connection, run_id)?;
    if run.status != "REVIEW_PENDING" && !is_legacy_failure(&connection, run_id)? {
        return Err("This run is not awaiting completion verification".into());
    }
    let definition = load_definition(&run.automation_id)?;
    validate_definition(&definition)?;
    if definition.kind != "cron" {
        return Err("Only cron runs have completion contracts".into());
    }
    let contract = run_contract::RunContract::load_for_run(
        &automation_data_dir()?.join("run-contracts"),
        &run,
    )?;
    if !(has_user_facing_report_before_directive(&run.output, "::inbox-item{")
        || has_user_facing_report_before_directive(&run.output, "::automation-needs-attention{"))
    {
        return Err(
            "The stored task report is incomplete; verification alone cannot recover it".into(),
        );
    }
    let cwd = PathBuf::from(
        run.execution_cwd
            .as_ref()
            .or(run.source_cwd.as_ref())
            .ok_or("Stored execution directory is missing")?,
    );
    if !cwd.is_dir() {
        return Err("Stored execution directory is unavailable".into());
    }
    let transaction = connection.transaction().map_err(|e| e.to_string())?;
    if transaction
        .execute(
            "UPDATE automations SET active_run_id=?2 WHERE id=?1 AND active_run_id IS NULL",
            params![run.automation_id, run_id],
        )
        .map_err(|e| e.to_string())?
        != 1
    {
        return Err("Automation is already running".into());
    }
    if transaction.execute("UPDATE automation_runs SET status='REVIEWING' WHERE run_id=?1 AND status=?2 AND output=?3", params![run_id, run.status, run.output]).map_err(|e| e.to_string())? != 1 {
        return Err("Completion review state changed before it could be claimed".into());
    }
    transaction.commit().map_err(|e| e.to_string())?;
    Ok(Recheck {
        definition,
        run,
        contract,
        cwd,
    })
}

pub(super) async fn recheck(review: Recheck) {
    let Recheck {
        definition,
        run,
        contract,
        cwd,
    } = review;
    let mut execution = AutomationExecution {
        output: run.output.clone(),
        trace: run.trace.clone(),
        session_id: run.session_id.clone(),
        last_main_assistant_event: Some(1),
        last_agent_completion_event: None,
    };
    if let Some(error) = &run.error {
        record(
            &mut execution,
            "completion_review_previous_error",
            error.clone(),
        );
    }
    let result = async {
        let mut control = AutomationRunControl::new(&run.run_id)?;
        control.contract = Some(contract);
        if let Some(reason) =
            attention_completion_failure(&definition, run.scheduled_at, run.started_at)
        {
            return Err(AutomationExecutionError::new(reason));
        }
        let missing = check(
            &definition,
            run.scheduled_at,
            &run.run_id,
            &cwd,
            &mut execution,
            &mut control,
        )
        .await?;
        control.remaining_time()?;
        if !missing.is_empty() {
            return Err(AutomationExecutionError::new(format!(
                "Completion verification found unmet requirements: {}",
                missing.join("; ")
            )));
        }
        if let Some(reason) =
            attention_completion_failure(&definition, run.scheduled_at, run.started_at)
        {
            return Err(AutomationExecutionError::new(reason));
        }
        Ok(())
    }
    .await;
    let result = match result {
        Ok(()) => Ok(execution),
        Err(error) => Err(with_execution_history(error, Some(execution))),
    };
    persist_automation_result(
        &definition,
        &run.run_id,
        run.scheduled_at,
        run.started_at,
        run.retry_of_run_id.as_deref(),
        result,
    );
}

pub(super) fn output_budget(attempt: usize) -> u32 {
    OUTPUT_BUDGETS[attempt.min(OUTPUT_BUDGETS.len() - 1)]
}

pub(super) fn invocation_timeout(parent: Option<Duration>, review: bool) -> Option<Duration> {
    if review {
        Some(parent.map_or(ATTEMPT_TIMEOUT, |p| p.min(ATTEMPT_TIMEOUT)))
    } else {
        parent
    }
}

fn record(execution: &mut AutomationExecution, event_type: &str, summary: String) {
    execution.trace.push(AutomationTraceEvent {
        sequence: execution.trace.last().map_or(1, |e| e.sequence + 1),
        event_type: event_type.into(),
        summary,
        tool_name: None,
        tool_use_id: None,
        parent_tool_use_id: None,
        agent_id: None,
        agent_type: None,
        agent_kind: None,
        agent_depth: None,
    });
}

fn pending(mut error: AutomationExecutionError) -> AutomationExecutionError {
    // Reviewer output is never the task's report (even on partial output).
    error.output.clear();
    error.recoverable_stall = false;
    if error.message != "Automation cancelled by user" {
        error.review_pending = true;
        error.message = format!("Task execution finished; completion verification is pending. Only the verification needs retrying. {}", error.message);
    }
    error
}

pub(super) async fn check(
    definition: &AutomationDefinition,
    scheduled_at: Option<i64>,
    run_id: &str,
    execution_cwd: &Path,
    execution: &mut AutomationExecution,
    control: &mut AutomationRunControl,
) -> Result<Vec<String>, AutomationExecutionError> {
    let prompt = control
        .contract
        .as_ref()
        .expect("cron contract")
        .review_prompt(&execution.output)
        .map_err(|e| pending(AutomationExecutionError::new(e)))?;
    let hash = run_contract::report_hash(&execution.output);
    let mut last_error = None;
    for attempt in 0..OUTPUT_BUDGETS.len() {
        control.remaining_time().map_err(pending)?;
        let review_id = uuid::Uuid::new_v4().to_string();
        let target = AutomationSessionTarget {
            session_id: review_id.clone(),
            arguments: vec!["--session-id".into(), review_id.clone()],
            creates_new_session: true,
        };
        record(
            execution,
            "completion_review_attempt",
            format!(
                "attempt={} review_session={} report_sha256={} max_output_tokens={} effort=low",
                attempt + 1,
                review_id,
                hash,
                output_budget(attempt)
            ),
        );
        let verdict = match invoke_claude(
            definition,
            scheduled_at,
            run_id,
            execution_cwd,
            &target,
            Some(&prompt),
            control,
            Some(attempt),
        )
        .await
        {
            Ok(review) => control
                .contract
                .as_ref()
                .expect("cron contract")
                .validate_review(&execution.output, &review.output)
                .map_err(AutomationExecutionError::new),
            Err(error) => Err(error),
        };
        match verdict {
            Ok(missing) => {
                record(
                    execution,
                    "completion_review_verdict",
                    format!(
                        "report_sha256={} complete={} missing_count={}",
                        hash,
                        missing.is_empty(),
                        missing.len()
                    ),
                );
                return Ok(missing);
            }
            Err(error) => {
                record(
                    execution,
                    "completion_review_error",
                    format!("attempt={}: {}", attempt + 1, error.message),
                );
                if error.message == "Automation cancelled by user" {
                    return Err(pending(error));
                }
                last_error = Some(error);
            }
        }
        // Back off only between independent verifier invocations. Cancellation
        // remains latched, including the gap between two child processes.
        if attempt + 1 < OUTPUT_BUDGETS.len() {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(1 << attempt)) => {},
                _ = control.cancel.changed() => { control.remaining_time().map_err(pending)?; },
            }
        }
    }
    Err(pending(last_error.expect("at least one review attempt")))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn cancelled_verification_never_launches_a_model_or_changes_the_report() {
        let root = tempfile::tempdir().unwrap();
        let definition = AutomationDefinition::default();
        let id = uuid::Uuid::new_v4().to_string();
        let mut control = AutomationRunControl::with_timeout(&id, None).unwrap();
        control.contract = Some(
            run_contract::RunContract::persist(root.path(), &id, &id, &definition, None).unwrap(),
        );
        run_cancellations()
            .lock()
            .unwrap()
            .get(&id)
            .unwrap()
            .send(true)
            .unwrap();
        let mut execution = AutomationExecution {
            output: "The saved final report".into(),
            trace: vec![],
            session_id: Some(id.clone()),
            last_main_assistant_event: Some(1),
            last_agent_completion_event: None,
        };
        let error = check(
            &definition,
            None,
            &id,
            root.path(),
            &mut execution,
            &mut control,
        )
        .await
        .unwrap_err();
        assert_eq!(error.status(), "CANCELLED");
        assert!(execution.trace.is_empty());
        assert_eq!(execution.output, "The saved final report");
    }
    #[test]
    fn exact_native_overflow_is_a_review_failure_not_business_reexecution() {
        let stream = serde_json::json!({"type":"result","is_error":true,"subtype":"error_during_execution","errors":[LEGACY_OVERFLOW]}).to_string();
        let error = pending(parse_stream_execution(&stream).unwrap_err());
        assert_eq!(error.status(), "REVIEW_PENDING");
        assert!(error.message.ends_with(LEGACY_OVERFLOW));
        assert!(!error.recoverable_stall);
    }
    #[test]
    fn review_resource_limits_preserve_parent_deadline_and_main_run_policy() {
        assert_eq!(output_budget(0), 8192);
        assert_eq!(output_budget(1), 16384);
        assert_eq!(output_budget(2), 32768);
        assert_eq!(invocation_timeout(None, false), None);
        assert_eq!(invocation_timeout(None, true), Some(ATTEMPT_TIMEOUT));
        assert_eq!(
            invocation_timeout(Some(Duration::from_secs(4)), true),
            Some(Duration::from_secs(4))
        );
    }
    #[test]
    fn verifier_failure_preserves_the_main_report_and_cancellation_is_final() {
        let mut error = AutomationExecutionError::new("max output");
        error.output = "partial reviewer JSON".into();
        let error = pending(error);
        assert_eq!(error.status(), "REVIEW_PENDING");
        assert!(error.output.is_empty());
        assert!(!error.recoverable_stall);
        assert_eq!(
            pending(AutomationExecutionError::new(
                "Automation cancelled by user"
            ))
            .status(),
            "CANCELLED"
        );
        assert_eq!(
            AutomationExecutionError::new("Business task failed").status(),
            "FAILED"
        );
    }
}
