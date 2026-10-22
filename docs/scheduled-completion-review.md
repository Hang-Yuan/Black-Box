---
title: Scheduled completion verification
version: 0.14.95
updated: 2026-10-22
---

# Scheduled completion verification

Cron execution, configured filesystem receipts and final-report verification
are separate checks. Success requires all three. A valid negative report verdict
uses the existing bounded task-repair path. An unavailable or malformed verifier
result never causes business-task replay.

The verifier reads the frozen original request and the saved candidate report.
It has no tools, MCP servers, hooks, persisted session or task history. It uses
the configured auxiliary model with low effort, one native turn and a maximum
of three independent attempts. Output budgets are 8192, 16384 and 32768 tokens.
Each attempt has a 120-second ceiling; the run's earlier deadline and latched
cancellation still apply. Attempts retain the same run identity and report hash.

Verifier exhaustion produces `REVIEW_PENDING` (execution ended, verification
pending). The original report remains available and verifier failures are recorded
in the trace. `REVIEWING` identifies a verification-only retry; interrupted checks
return to pending on startup. These states are separate from the historical
`PENDING_REVIEW` status, whose compatibility migration represents completed runs.

The Retry verification action and `--automation-tool recheck <run-id>` claim the
existing run atomically, validate its persisted contract, check its configured
receipts and evaluate the original report. They do not resume the business
session or create a new scheduled run. Positive verdicts must match the run and
report hash. Negative verdicts preserve the report and show the unmet requirements.
The exact legacy 2048-output-limit failure with a saved report can use this same
path; it is never changed directly to success.

Validation uses `scripts/automation-continuation-smoke.mjs` through
`scripts/run-isolated.sh`: the actual host and native Claude CLI call only a
loopback protocol fixture. Cases cover overflow recovery and exhaustion, stalled
checks, malformed/stale verdicts, verification-only retry, legacy failures,
negative verdicts, missing report fields and missing receipts. Assertions include
one business write, preserved report/run identity, no verifier tools, increasing
output budgets, low review effort, released claims and no orphaned children.

Model-provider availability and the next live scheduled run require production
observation after installation. Offline fixture success does not establish those.
