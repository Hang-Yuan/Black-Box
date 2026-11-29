---
name: blackbox-schedule
description: Create, update, inspect, pause, resume, or delete persistent Blackbox scheduled tasks, including conversation naming, grouping, and reuse. Use for scheduled work, reminders, recurring work, or continuing a conversation later.
---

# Blackbox scheduled tasks

Use `scripts/automation_cli.py` for every task mutation. Never edit
`~/.blackbox/automations/*/automation.toml` or SQLite directly.

## Choose the conversation

Use `cron`, bound to one project directory. Set
`presentation.conversation_mode` to `new` for a new conversation each time or
`reuse` for a continuous conversation. For `reuse`, set `target_thread_id` to
an existing conversation UUID (use `BLACKBOX_SESSION_ID` for this conversation),
or leave it null to create once on the first run. Reuse requires `local`
execution. Every run retains its own execution record and completion checks.
Legacy `heartbeat` definitions remain supported; preserve them when unrelated
fields are changed.

Every trigger creates or resumes an ordinary durable Blackbox conversation and
sends the saved prompt into it. The run inherits the user's explicit Default
system configuration (default API, main model, and subagent model) at trigger
time. Optional task-level model fields may override the two model defaults. A
scheduled-task definition must never store a provider id, provider revision,
API key, or other credential binding.

## Create or update

1. Resolve relative time from the real system clock.
2. Write one temporary UTF-8 JSON definition. This is task data, not executable
   code. Use snake_case keys matching this schema:

```json
{
  "version": 1,
  "id": "",
  "kind": "cron",
  "name": "Short task name",
  "presentation": {
    "language": "auto",
    "name_mode": "auto",
    "title_mode": "auto",
    "title_template": "{name} · {date}",
    "group_mode": "auto",
    "group_id": null,
    "allow_group_creation": true,
    "conversation_mode": "new"
  },
  "prompt": "Durable instructions for every run, including what to report and when to stop.",
  "status": "ACTIVE",
  "rrule": "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0",
  "model": null,
  "auxiliary_model": "sonnet",
  "reasoning_effort": "high",
  "agent_teams_enabled": false,
  "data_write_subdirectories": [],
  "execution_environment": "local",
  "target": {"type": "project", "projectId": "/absolute/project/path"},
  "cwds": ["/absolute/project/path"],
  "target_thread_id": null,
  "created_at": 0,
  "updated_at": 0
}
```

### Resolve the write scope before upsert

- When the prompt starts with a native `/<skill-name>` invocation, read that
  skill's `SKILL.md` before constructing the definition. Inventory every path
  the workflow can write.
- Bind a cron task to the smallest common project directory that contains all
  of its project writes. A nested directory is invalid when the workflow also
  writes to a parent or sibling directory.
- For every workflow-owned write under Black Box's data directory, put the
  exact safe relative top-level directory in `data_write_subdirectories`.
  Example: a workflow writing `<black-box-data>/task-artifacts/...` needs
  `["task-artifacts"]`. Never put absolute paths, `..`, secrets, or unrelated
  directories in this list.
- Keep `data_write_subdirectories` present even when the verified list is
  empty. If the write inventory is unclear, stop and ask instead of saving an
  ACTIVE task that will fail inside the sandbox.

Use `name_mode: fixed` when the user supplies a name to keep. With `auto`, the
model refreshes a short name from task instructions at execution time; a
readable fallback is used when the naming model is unavailable. The model
preview can be requested using `presentation <id>` without running the task.
Set `language` to `zh` or `en` when the user's preferred display language is
known. The settings form saves the interface language; `auto` follows existing
group labels and the task language.

Use `title_mode: fixed` and `title_template` for a literal conversation title
or a format with `{name}`, `{date}`, and `{time}`. Use `auto` for model naming.
For groups, `fixed` requires the exact group UUID in the same project; `auto`
lets the model choose an existing group, with new group creation controlled by
`allow_group_creation`; `none` leaves new conversations ungrouped. Discover
group IDs through the conversation tools; never invent them. Equal new group
names in the same project reuse the existing group. Manual sidebar renames
and group moves take priority on subsequent runs.

3. Run:

```bash
python3 <skill-dir>/scripts/automation_cli.py upsert --file <definition.json>
```

4. Treat success only as the returned JSON object. The CLI writes TOML, reads it
   back, reconciles SQLite, and then returns. If it errors, report the error and
   do not claim the task exists.

5. Run `get <id>` after any update when the requested change is material. Confirm
   the human-readable cadence without exposing raw RRULE unless the user asks.

When updating an existing task, list first and preserve its id and unspecified
fields. Never create a duplicate because an update failed.

## Manage tasks

```bash
python3 <skill-dir>/scripts/automation_cli.py list
python3 <skill-dir>/scripts/automation_cli.py get <id>
python3 <skill-dir>/scripts/automation_cli.py pause <id>
python3 <skill-dir>/scripts/automation_cli.py resume <id>
python3 <skill-dir>/scripts/automation_cli.py run <id>
python3 <skill-dir>/scripts/automation_cli.py runs [id]
python3 <skill-dir>/scripts/automation_cli.py delete <id>
```

Deletion requires explicit user intent. Pause when the user only wants a task to
stop temporarily.

## Scheduling constraints

- Supported frequencies: MINUTELY, HOURLY, DAILY, WEEKLY, MONTHLY.
- Supported selectors: INTERVAL, BYDAY, BYHOUR, BYMINUTE, BYSECOND,
  BYMONTHDAY.
- Scheduled tasks run only while Blackbox is running. On macOS, the red close
  button exits Blackbox and stops scheduling. Use the explicit login-start
  option when the user wants the scheduler restored automatically after login.
- Test a complex prompt manually before scheduling it when practical.
- A non-trivial native-skill task is not runtime-verified until a post-save
  smoke reaches its expected terminal state and its required files or receipts
  exist. Delete the smoke task, its managed conversation, and test artifacts
  after recording the result.
- Put `/<skill-name>` at the very start of a scheduled prompt when its workflow
  must invoke a native Claude Code skill. Blackbox keeps that invocation ahead
  of the automation envelope. Legacy prompts beginning with `Use $skill-name`
  are normalized to the same native form for compatibility.
