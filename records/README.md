# Run records

FABER writes a record of every run. Other programs read it: a run viewer, a CI report, an outside collector. This folder holds the contract between them: JSON Schemas of the files, and sample records to test against. The design is in [run-records-and-save-points.md](../docs/specs/run-records-and-save-points.md), Part 1.

Nothing here is published in a package. `cli/schemas/plan.schema.json` and `plugins/faber/config/state.schema.json` are copies, and tests keep them equal.

## Schemas

The schemas use JSON Schema draft-07.

| Schema | Describes | Comes from |
|---|---|---|
| `schemas/plan.schema.json` | `plan.json`: the resolved workflow as run, and the work item | Written by hand. This file is the definition |
| `schemas/state.schema.json` | `state-{run_suffix}.json`, version 1: status, times, cost and tokens of a run, its phases and its steps, and the facts of each step | Generated from the SDK's `RunRecord` type |
| `schemas/event.schema.json` | One event: a line of `events.jsonl`, or a file of an `events/` folder | Written by hand from the Event Gateway's `FaberEvent` type |

A cost or a token count that was not reported is absent. It is never zero.

Most text in a record comes from outside: work item titles, prompts, messages. Treat every string as untrusted, also in a valid record.

### The event log

The runner writes one line to `{run_suffix}/events.jsonl`, beside the state file, at every transition of a run: the run, a phase or a step attempt starts or ends, a step runs again, an approval is asked for or given, and a warning. Each stop of the run ends with a line that says what of its detail was archived ([Detail](#detail)). It writes the line after it has saved the state. The writer is `sdk/js/src/state/run-events.ts`.

- **Only a line with `source: "runner"` counts as a fact,** and only when it matches the schema. An agent session that records a run itself, or took it over, writes files of its own in `{run_suffix}/events/`. Their IDs count separately. What a session says through the Event Gateway about a run that the runner records is a note in the run's [detail](#detail).
- **No content, but names and facts.** The names of phases, steps, handlers and the workflow are the workflow's own, as in the state file. A step's ID starts with a lower-case letter and holds only lower-case letters, digits and hyphens: the CLI plans no workflow with another, and the runner starts no run with one. A run from before that check can have one (see below). The facts of a run and its steps are tokens of a fixed form ([Facts](#facts)). Everything else in a line is written by code: IDs, times, statuses, numbers, and codes and sentences from fixed lists. It leaves out `message` and `artifacts`, has `user` on `approval_granted` only, and an `error` never quotes the step. The state file may keep a failed step's own `message`; an event does not.
- **`workflow_id`** is `null` when the workflow's ID is not in the form `widgets-default` or `plugin@marketplace:widgets-default`. The runner starts no run with such an ID, but resumes one from before this was checked. That run's state file has the ID as it is. `workflow_id` is also `null` when the run names no workflow.
- **Only real numbers.** A cost, a token count, a duration or an exit code that a provider did not report as a number is absent, in the state file too. So is a token count with only one of its two sides. A total counts only what was reported, so it can be too low.
- **`event_id`** counts from 1 and goes on when the run is resumed. A line that was cut off stays alone on its line, and its ID is used again. An ID above 10^12 is not counted on from.
- **A log can lack lines.** The run goes on when its log cannot be written. Once a line can be written again, a `warning` with the code `events_not_written` comes before it: lines between that warning and the line above it may be missing. The IDs do not show it, because they go on without a gap. Lines lost at the end of a log, or before the runner was killed, have no warning, so a log without one can still lack lines. Take a run's status from its state file.
- **Only FABER's five phases have lines.** A plan can hold another phase. The runner never runs it, and only the state file names it.

| `type` | `status` | In `metadata` |
|---|---|---|
| `workflow_start`, `workflow_resumed` | `started` | `record_version` of the state file (0 when it names none), `writer` of these lines, `workflow_id`, and the run's facts: `sdk_version`, `cli_version`, `plugins`, `inheritance_chain`, `workflow_hash`. A resume says them again, because they can have changed |
| `phase_start`, `phase_complete`, `phase_error`, `phase_skip` | `started`, `completed`, `failed`, `skipped` | Nothing. A phase that was under way when the run stopped does not start again |
| `step_start` | `started` | `attempt`, counted across resumes, and the attempt's facts: `role`, `kind`, `harness`, `provider`, `model`, `session_id`, `given` |
| `step_complete`, `step_error` | `completed`, `failed` | `attempt`, `result`, `decided_by`, `exit_code` of a command, `cost_usd`, `tokens_used`, and `loaded`. The attempt's `duration_ms` is beside `metadata` |
| `step_complete` | `skipped` | Nothing: a step of a phase that is disabled |
| `step_retry` | None | `attempt` that will run, `reason`, and for an `on_failure` handler that ran `handler`, `handler_cost_usd` and `handler_tokens_used` |
| `approval_request` | `pending` | `reasons`. The run stops. Until it is resumed, only the lines about its archive come after this one |
| `approval_granted` | `completed` | Nothing. `user` is beside `metadata`: who approved, when the record has the name |
| `workflow_complete`, `workflow_error` | `completed`, `failed` | `run_status`, `steps_completed`, `cost_usd`, `tokens_used` and `failure_recoveries` of the whole run |
| `checkpoint` | `pending` | The same, for a run that stopped `paused` |
| `checkpoint` | None | `detail_archive`: what this stop archived. It is the last line of every stop ([Detail](#detail)) |
| `warning` | None | `code`, `steps` when it is about a number of steps, `field` when it is about a fact, and `reason` when detail is not archived or a save is not written or not pushed |

| Field | Values |
|---|---|
| `decided_by` | `exit_code`, `response_block`, `no_block`, `invalid_block` (a block whose status is unknown), `executor_error` |
| `reason` of a `step_retry` | `on_failure_retry`, `handler_asked_retry` |
| `reason` of a `warning` | `config_not_readable`, `source_name_form`, `source_not_found`, `source_not_usable`, `local_source_not_ignored`, `local_source_in_detail`, `read_failed`, `write_failed`, `timeout` ([Detail](#detail)). `no_repository`, `run_id_form`, `summary_not_readable`, `ref_not_usable`, `git_failed`, `no_remote`, `push_refused`, `push_failed`, `push_timeout` ([Saves](#saves)) |
| `reasons` | `require_approval_for`, `phase_require_approval`, `pause_before_release` |
| `code` of a warning | `detail_not_ignored`, `detail_not_written`, `transcript_not_written`, `detail_not_archived`, `permissions_bypassed`, `events_not_written`, `fact_not_written`, `save_not_written`, `save_not_pushed`, `save_setting_not_read` ([Saves](#saves)) |
| `field` of a warning | The fact's name, as in [Facts](#facts): `model`, `plugins.commit`, `loaded.skills`, `user` and so on, or `detail_archive.attempts`. Never its value |
| `error.code` of a step | `exit_code`, `reported_failure`, `pending_input`, `no_response_block`, `invalid_response_block`, `executor_error`, `step_failed` (the program that ran the step did not say how its result was decided) |
| `error.code` of a phase or a run | `step_failed`, `steps_failed`, `budget_spent`, `unknown_permission_mode`, `other_runner`, `save_required`, `run_failed`. The state file has the two about saves in `error_code` |

A later minor change can add types, fields and values.

### Facts

The facts say what ran a run and its steps. Those of the run are only in the log. Those of a step attempt are on its `step_start`, and the state file has those of the step's latest attempt, under the same names. `loaded` is only in the log. The writer is `sdk/js/src/state/run-facts.ts`.

Facts come from plugins, workflows, providers and the machine, so the runner writes only a token that is in its form, and never the path of a folder outside the run's root.

- **`null` means not known.** It never means that there was none: the runner can name nothing here. A record from before facts were written does not have the fields.
- **An empty list means that there was none.** An entry that is not known stays in its list, as `null`, or as an object with `null` in it.
- **A value that is not in its form is left out.** The record has `null` in its place, and no `session_id` or `user` at all. A `warning` with the code `fact_not_written` names the field and the first step it happened on, once for each field while the command runs. A list that is too long is cut, with the same warning.

| Fact | What it is | `null` or absent |
|---|---|---|
| `sdk_version`, `cli_version` | Versions of the SDK and of the CLI that ran it | `cli_version` is `null` when another program called the SDK |
| `plugins` | The plugins that the runner passes to every session, each with `name`, `version` and `commit`. `modified: true` when the plugin's folder has uncommitted changes that git does not ignore | `null` when the runner passed none, and so does not know here what the harness loaded: see `loaded`. `commit` is `null` when git names no commit that holds the folder, or does not say whether it has changes |
| `inheritance_chain` | IDs of the workflow and those it extends, as in the plan | `null` when the caller gave none |
| `workflow_hash` | SHA-256 of the workflow as it was planned: the fields that the executor reads, as JSON with sorted keys. Two runs with the same hash ran the same workflow, in the command or in an eval trial. Options of a run such as `--model` are not part of it. A step that an eval task skips is not in the trial's plan, so the hash is another. Each step names the workflow it comes from, so the same file under another ID has another hash too | `null` when the workflow cannot be written as JSON |
| `role` | `validator` for a step with that role, else `maker` | |
| `kind` | `agent`, or `shell` for a command | |
| `harness` | What the step ran in: `claude-code`, `opencode`, `codex` or `api`. A configured harness that has no executor of its own is recorded as the one that ran: today a step with `opencode` or `codex` runs in, and says, `claude-code` | `null` when the executor is not one of FABER's agent executors. Absent for a shell step |
| `provider` | The executor's name, such as `claude-agent`, or `command` for a shell step | |
| `model` | The model that the session was asked to use | Absent for a shell step |
| `session_id` | The session's ID, a new one for every attempt. An `on_failure` handler's session has another, which is not recorded | Absent when the executor takes no ID, and for a shell step |
| `given.command` | The slash command that the prompt starts with: its `name`, and the `hash` of its file | `null` when the runner can name no command: the prompt starts with none, which does not say that the session used no skill, or its name is not in the form. `hash` is `null` when the file is not found or not hashed (see below). The runner looks for `plugin:name` in the plugins it passes, and for `name` in the project's `.claude/` |
| `given.context_files` | The files that the runner can name for the session, each with its `path` in the run's root and its `hash`: `CLAUDE.md`, `.claude/settings.json`, and the run's settings file. A settings file outside the root, or one in it whose path is not in the form, has `path: null` and `name: "run_settings"` | `null` when it can name none. A harness can load more than it names. `[]` for an executor that calls a model's API and sends no files |
| `loaded` | What the session itself reported at its start: `harness_version`, `model`, `plugins`, and the names of its `skills`. The runner looks up each plugin's `commit` and `modified` at that moment, as for `plugins` above | Absent when it reported nothing, and when its report could not be read. Each part is `null` when it was not reported |
| `user`, in the state file `approved_by` | The operating-system user who ran the command that approved the step. **It is a label, not proof:** anyone who can write the file can write a name | Absent when the project sets `faber.runs.approver_name: false`, when its config cannot be read, or when the system has no name |

Only a regular file of at most 10 MiB is hashed. A command file or a context file that is a link to a file outside the plugin's folder or the run's root has `hash: null`, so that the record does not confirm what a file elsewhere holds. The run's settings file is hashed wherever it is. A `plugin.json` above 256 KiB is not read.

| Form | Pattern |
|---|---|
| Version | `^[0-9]{1,6}(\.[0-9]{1,6}){1,3}([-+][0-9A-Za-z.+-]{1,40})?$` |
| Commit | `^([0-9a-f]{40}\|[0-9a-f]{64})$` |
| Hash | `^sha256:[0-9a-f]{64}$` |
| Plugin name | `^[a-z0-9][a-z0-9-]{0,99}$` |
| Skill name | `^([a-z0-9][a-z0-9-]{0,99}:)?[a-z0-9][a-z0-9-]{0,99}$` |
| Command name | `^([a-z][a-z0-9-]{0,99}:)?[a-z][a-z0-9-]{0,99}$` |
| Provider | `^[a-z][a-z0-9-]{0,63}$` |
| Model | `^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}(@([0-9]{8}\|default\|latest))?(\[[a-z0-9]{1,8}\])?$`. A name with a slash cannot be told from a path, so it is left out |
| Session ID | A UUID in lower case |
| Path | Relative, at most 20 parts of at most 101 characters: letters, digits, `.`, `_` and `-`. No part is `.` or `..` |
| User | `^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$` |
| Storage name | `^[a-z0-9][a-z0-9_-]{0,63}$` |
| Entry of `inheritance_chain` | As `workflow_id` |

A list holds at most 100 `plugins`, 500 `skills`, 50 entries of `inheritance_chain`, 20 `context_files` and 500 `attempts` of a `detail_archive`.

### Detail

What a run's steps printed and said is not in the record. It can hold anything, a secret too, so it is in the run's local detail, `{run_suffix}/detail/`, which git never carries. The folder holds a `.gitignore` with `*`, and every file is made only after git confirmed that it ignores it. The steps of a run can change the folder, so the runner looks at the `.gitignore` before each write and at every stop: when the rule is gone it is put back, with a `detail_not_ignored` warning. The runner follows no link in the folder, and does not write to what is not a plain file. It cannot prevent that a session stages a file by force, or while the rule is gone. The record says whether the detail can be read elsewhere. The writers are `run-detail.ts` and `run-detail-archive.ts` in `sdk/js/src/state/`.

| File in `detail/` | Holds |
|---|---|
| `steps/{phase}.{step-id}.{attempt}/transcript.jsonl` | The session of an agent step's attempt |
| `steps/{phase}.{step-id}.{attempt}/handler-transcript.jsonl` | The session of the `on_failure` handler that ran after the attempt failed |
| `steps/{phase}.{step-id}.{attempt}/output.txt` | All that a shell step printed. It has no transcript |
| `errors.json`, `error.txt`, `step-context.json`, `handler-error.txt` in the same folder | What is known of a failure |
| `notes/{NNN}-{type}.json` | A note that a session left with the Event Gateway's tool `fractary_faber_event_emit`. It has the form of an event, and its number counts the notes only. It is in the session's words: it is no fact, and never decides a status. `notes/.next-id` holds the next number |
| `replaced/{n}/state-{run_suffix}.json`, `replaced/{n}/events.jsonl` | What `--restore` replaced, in a new folder each time |
| `.archive.json` | What is in storage: size and SHA-256 of each file. It stays on the machine, like `.gitignore` |

**Notes.** The Event Gateway's tool decides for each run where it writes. A run whose `events.jsonl` holds a line with `source: "runner"` gets notes, unless its state file says `writer.name: "session"`: then a session took it over. Notes are under the same rules as the rest of the run's detail: when git does not confirm that a note is ignored, or a link is in the way, the tool returns an error and writes nothing. Any other run, such as a run of the plugin or one that a session took over, keeps `{run_suffix}/events/`, where the plugin's verifier looks for a session's events. Notes are archived with the rest of `detail/`, at the run's next stop. Their writer is `mcp/server/src/backends/run-notes.ts`.

In a folder's name, each character of the step's ID that is not a letter, a digit, `_`, `.` or `-` is `_`. Only an ID from before IDs were checked has one.

**Transcripts.** Each line is one JSON value, written as soon as it is known, so a crash keeps the lines before it.

- A session of the Claude Agent SDK: the first line is the prompt that was sent, in the SDK's form of a user message (`{"type":"user","message":{"role":"user","content":…},"parent_tool_use_id":null}`, with `session_id` when the runner chose the session's ID). Every other line is a message of the session, as the SDK gave it. Its form is the SDK's own and can change with it.
- An executor that hands over no message, such as one that calls a model's API: two lines, `{"type":"request","provider":…,"model":…,"prompt":…}` and `{"type":"response","status":…,"output":…}`. The prompt is the step's own, before the executor changes it. An executor that threw has the status `failure` and an empty `output`, and its message is in `error.txt`.
- `{"type":"not_written","reason":"not_json"}` stands for a message that JSON has no form for.

The runner tells the harness to keep no copy of a session, so the transcript in `detail/` is the one copy, and a step's session cannot be opened again with the harness's own resume. A session also gets no connector of the account that is signed in on the machine. The servers that the step and the project name stay.

When a line cannot be added midway, because the file is gone or is no longer a plain one, no line comes after it, and the log has a `warning` with the code `transcript_not_written`, once while the command runs.

**The archive.** A project can name a storage for detail: `faber.runs.detail_archive` in `.fractary/config.yaml` is the name of an entry under `file.handlers`. At every stop (the run completes, fails, pauses, waits for an approval, or ends early) the runner sends each file that is new or has changed, once the state of the stop is saved. Nothing is deleted, here or in storage. The key of a file, under the storage's own prefix or folder, is:

```
runs/{plan_id}/{run_suffix}/detail/{path in detail/, with forward slashes}
```

| Field | Where | What it says |
|---|---|---|
| `detail` | A step in the state file | `{archived, storage}` for the step's latest attempt, set at a stop. Absent until the run stops after the attempt, for a step that never ran, and in a record from before this was written. A later stop without storage does not take back what an earlier one archived |
| `detail_archive` | `metadata` of the `checkpoint` that ends a stop | `{storage, archived, files, attempts}` |

- **`storage`** is the name in the project's config, never an address. It is `null` when the project names none, and when the name is not in its form.
- **`archived`** is true only when there is at least one file, of the attempt or of the whole run, and all of them are in storage. For the whole run it is also false when the state file says of any step that its detail is not archived, such as one whose detail was lost with another machine.
- **`files`** is the number of files that this stop sent.
- **`attempts`** lists the attempts that ran since the last stop, earlier ones that still had files to send, and earlier ones of a step whose state did not say yet that its detail is archived, such as after an archive that was cut off, each as `{phase, step, attempt, archived}`. An attempt can be in the lists of several stops: the last one counts. It is absent when no storage is configured. An attempt that a log does not list is not known to be archived. Only attempts that the state file counts are listed, of FABER's five phases. What is left out (a step whose ID is not in FABER's form, files in a folder of no such attempt, and what is over the limit of the list) comes with a `fact_not_written` warning for `detail_archive.attempts`.
- **The line is the last one of its stop, so a reader that takes a log's last line for the run's outcome must skip it.** It comes after `workflow_complete`, `workflow_error`, `approval_request` or the `checkpoint` of a paused run, and after the warnings about the archive. Tell it from the other `checkpoint` by `detail_archive`, which no other line has. A run that was killed, or whose log could not be written, can lack it.

When detail is not all in storage although one is configured, the run goes on as if it was, and a `warning` with the code `detail_not_archived` names the first `reason`, or `timeout` when the time was over:

| `reason` | What happened |
|---|---|
| `config_not_readable` | The project's config cannot be read, so it may name a storage. `storage` is `null` |
| `source_name_form` | The name is not in its form. `storage` is `null` |
| `source_not_found` | The config has no entry with the name |
| `source_not_usable` | The entry's settings are not complete, name a variable that is not set, ask for a place that FABER cannot reach (such as an `endpoint`), or have a type that cannot hold detail |
| `local_source_not_ignored` | The storage is a folder in a git work tree, and git did not confirm that it ignores the files there. Or, in any folder, something in the way of a file is a link, a file with a second name, or not a plain file |
| `local_source_in_detail` | The storage is a folder in the detail it would hold, or that folder itself |
| `read_failed` | A file or a folder could not be read, `detail/` is a link, a folder was swapped while it was read, or folders are more than 32 deep. The other files are still sent |
| `write_failed` | The storage did not take a file. The package for a cloud storage may be missing. The other files are still sent |
| `timeout` | The stop's archive took longer than it may, 120 seconds. What was not looked at counts as not archived. If the run is resumed, its next stop sends the rest |

The time limit counts from the start of a stop's archive, with the listing of files, and is checked before each file is read and before it is sent. A write that storage does not answer ends at the limit. What the runner does itself is not interrupted: the read of one file, a question to git (10 seconds at most), and a write to a local folder.

**A completed run has no later stop.** It cannot be resumed, and no command sends its detail afterwards: what its last stop did not archive is only on the machine.

**What the record cannot know.** The runner trusts its list in `detail/.archive.json` and reads nothing back from storage. When a step forged the list, or someone removed files from storage between two stops, the record says `archived: true` of detail that is not there.

### Saves

A run's working tree can be removed, and its machine can be deleted. So the runner saves the summary of a run to a git ref of the run's own, at the end of every step attempt and at every stop. The writer is `sdk/js/src/state/run-save.ts`, and `scripts/run-ref-host-test.sh` tests the same form against a code host. Runs of `workflow-execute` are saved. Eval trials are not, nor are runs of another caller of the SDK that does not ask for it.

| Part | Form |
|---|---|
| Ref | `refs/faber/runs/{run_id}`, outside branches and tags. All worktrees of the repository share it. An ordinary clone or fetch does not bring it: `fractary-faber runs fetch` does (see "Fetch" below) |
| Tree | The summary files under the paths they have in the plan's folder: `plan.json`, `state-{run_suffix}.json`, `{run_suffix}/events.jsonl`. Nothing else: no `detail/`, and no file of another run. A plan or a log that was never in the folder is not in the save |
| Parents | The save before it, then the head commit of the work. The first save has only the second, and a repository without a commit only the first. So a fetch of the ref brings the record and the work, also when no branch on the code host has that commit |
| Author and committer | `FABER runner <runner@faber.invalid>`. The date is the state file's `updated_at`, in whole seconds |
| Message | `run {run_id}, event {event_id}`: the highest event ID in the saved log, or 0 without one |

A save is made through git objects. It touches no branch, no index and no working tree. It names no host and no person: only the record in it can name a person, who approved a step. The plan snapshot is in it as it is in the folder, with the work item's title and the prompts of the steps.

**The work.** The state file says what the save stands on, in `work`. It is set just before each save, also when that save then fails, and is absent in a run that was never saved.

| Field | What it says |
|---|---|
| `work.commit` | The head commit of the repository that the steps work in. `null` when there is none |
| `work.unsaved` | The number of paths with changes that no commit holds: changed, staged, deleted and new files that git does not ignore. **They are not in the save.** The run's own files are not counted, and those of other runs are. A renamed file counts as two. `null` when git did not say, or not within 10 seconds, and when the worktree is gone |

A step can remove the worktree that the run works in, for example after a merge. The saves go on: they are written to the repository itself, with the last head commit that the runner saw. The state file and the whole log are then written again where the folder was.

**When a run is saved.** At a stop, the state of the stop is saved first, then the detail is archived, then the run is saved and pushed. So the last save of a run that stopped holds the stop's state and its `checkpoint` line. A warning about that last save comes after it, and is only in the log on the machine. With `required` there is one more save, before the first step of each start or resume.

`faber.runs.save` in `.fractary/config.yaml`, or `FABER_RUNS_SAVE` in the environment, which takes its place, says what becomes of a save:

| Value | What the runner does |
|---|---|
| None, or `local` | Writes the ref and pushes nothing. With none, the command says so at the start of every run |
| `push` | Pushes the ref after each save, to the remote `origin`. When that fails the run goes on, and the next save point pushes everything |
| `required` | The same, and starts no step, no retry and no `on_failure` handler until the last save is on the code host. It tries a push once more, unless the code host did not answer in time, and then stops the run: `status` is `failed` and `error_code` is `save_required`. A retry that did not start is not counted and has no `step_retry`. In a resume the run goes on |

The config is that of the plan's own root. When a linked worktree has none, it is that of the same project in the main checkout: for a project in a subfolder, the one in that subfolder there, and not that of the repository's root. When it is there and cannot be read, the run goes on as with `local`, and the log has a `warning` with the code `save_setting_not_read`.

**How long it takes.** One push may take 120 seconds, and that includes the question to the remote after a push that failed. With a code host that never answers, each save point takes that long. So a run can take up to 4 minutes to stop after its last step: 2 for the step's save and 2 for the stop's. With `required` it can be 6 minutes when the pushes fail slowly and do not time out, because one is tried again. The question to the remote when a run starts may take 30 seconds. Each other call to git may take 10 seconds. A call that is over its limit is asked to end, so that it removes its locks, and is killed 2 seconds later. The archive of detail has its own limit.

**When a save is missing.** The log has a `warning` with the code `save_not_written`, or `save_not_pushed` when the ref is only on this machine. There is one for as long as the same thing is wrong, and another one when it is wrong again after a save that succeeded. So a log that ends without one more does not say that the code host has the last save.

| `reason` | Code | What happened |
|---|---|---|
| `no_repository` | `save_not_written` | The steps work in no git repository, or git cannot be run there |
| `run_id_form` | `save_not_written` | The plan's ID is not in FABER's form, in a run from before it was checked |
| `summary_not_readable` | `save_not_written` | The plan, the state or the log is not a plain file, is larger than 16 MiB, or cannot be read or written |
| `ref_not_usable` | `save_not_written` | The run's ref stands for another ref, such as a branch, or names no commit. Or it holds a save that this record does not go on from, and that could not be read when the run started |
| `git_failed` | `save_not_written` | Git did not write an object or the ref |
| `no_remote` | `save_not_pushed` | The repository has no remote `origin` |
| `push_refused` | `save_not_pushed` | The code host answers, and does not have the save: it did not take it, for example by a rule, or a `pre-push` hook of the project stopped the push |
| `push_failed` | `save_not_pushed` | The code host did not say what it has: no connection, or no sign-in. The runner does not ask for a password on the terminal. Git uses an SSH key, a credential helper or an askpass program when one is set |
| `push_timeout` | `save_not_pushed` | The code host did not answer in time, or nobody answered the prompt of an askpass program |

**One runner at a time.** Before a run starts or is resumed, and before its record is changed, the runner checks that no other has it, and that the record here is not older than its last save. If one of these is not so, the command exits with code 1 and one sentence, no step runs, and the state file and the log stay as they were:

| Reason | The start is refused when | What to do |
|---|---|---|
| `runner_alive` | The run's liveness file names a process that is alive on this machine | Wait for that runner. When the process is another program that got the same ID, delete the file |
| `record_changed` | The state file changed while the command started. Or the record changed between the decision to restore it and the first write: a file of it, or the events of a session beside it. Nothing is written then | Look at the run, and resume it if it is not complete |
| `copy_refused` | The state file has the `error_code` `other_runner` | Resume the run where it ran last, or go on here with `--restore`, as below |
| `copy_behind` | The state or the log here is older than the one in the newest save on the run's ref here: see the table below. Or the state is not here, and the log, or the events that a session wrote beside it, have steps that ended and that the save lacks | The command restores the first by itself when git holds what is overwritten and no finished step runs again. Otherwise resume the run where it ran last, or go on here with `--restore` |
| `copy_differs` | The log here and the one in that save went on in different ways | Resume the run where it ran last, or go on here with `--restore` |
| `record_complete` | The record here does not go on from that save, and its `status` is `completed` while the save's is not. `--restore` does not replace it either, because steps would run again. Only the status counts: a copy that another runner overtook is `failed`, and can be replaced also when all its steps are done | Nothing is left to run. To go on from that save all the same, move the record here away |
| `remote_ahead` | With `push` or `required`: the remote has a save that is not among those of the ref here. It is asked each time | Resume the run where it ran last, or fetch the run's ref and resume it. When the ref here is broken, delete it first |
| `no_record` | The record is not here, or `--restore` was asked for, and the run has no ref here | `fractary-faber runs fetch {run_id}`, and resume the run |
| `save_not_usable` | The record is to be restored, and the ref here names no save, or its save lacks the state or the plan, has a link or a submodule in the place of a file, or has a state or a plan that is not this run's or that cannot be run. The plan is looked at as that of a new run is. The state needs a known status for every step, and every phase that the plan runs | When the ref is broken, delete it, fetch it, and resume the run |
| `record_not_readable` | The state file here is empty, cut off, or holds no state. Or it is a link, or something else that is not a plain file | `--restore` puts the last save in its place. For a link, `--restore` is refused too: put a plain file there, or remove the link. The record is then restored as one that is not here, by the rules below |
| `record_elsewhere` | The command got no plan path, something would be restored here, and another worktree of the repository has a record of the run in the same folder. Or git did not say. A worktree that cannot be read does not count | Resume the run where it ran last: give the command the plan path of that place. The sentence names the path in every worktree that has a record, and the one here |
| `plan_differs` | The record is to be restored, and the `plan.json` here is not the one in the save | Move that file away, and resume the run. `--restore` does not replace it |
| `work_not_here` | The record is to be restored, and `work.commit` of the save is not in this repository, or the checkout here does not contain it | Check out that commit, or a branch that holds it, and resume the run |
| `not_written` | The files of the record could not be written, a link or a folder is in the place of one, the plan's folder is a link that leads out, or `--restore` could not keep what it would replace | See to the folder, and resume the run |

**How the record here stands to the save** is decided by two things, and by nothing else that the two have:

- **The log.** It is the same, longer, shorter or gone, or it went another way.
- **The state is *behind*** when its `updated_at` is earlier than the saved one's, **and** the saved one has a step as completed that the state here does not have as completed. The clock alone never decides, because two machines can have different clocks. A missing step alone does not either, because a session runs steps again and sets them back. So a state that is newer than the save looks older only when the clock here is behind and the state also lacks a step that is completed in the save.

| Log here, next to the saved one | State behind | Any other state |
|---|---|---|
| The same, or longer | `copy_behind` | Goes on |
| Shorter, or gone | `copy_behind` | `copy_behind` |
| Went another way | `copy_differs` | `copy_differs` |

A longer log beside an older state is what a runner that was killed leaves when the state file is then put back, for example by `git checkout -- .` in a project that commits the state and ignores the log. A record that goes on does so from its state: a step that only its log has as completed runs again when the run gets to it. Before the first step, the command names these steps in one warning line. That is a notice only: the log gets no line about it, and the exit code is the same. A session that started a finished step again on purpose gets it too.

The command restores a `copy_behind` without being asked when both of these are certain, and refuses it otherwise:

- **Git holds what is overwritten.** Each file that would be overwritten, the state or the log, has the same content as in one of the last 1,000 saves on this run's ref, or as in the commit that is checked out (`HEAD`), or is not there. An older save is not looked at, so a file that only such a one has is refused.
- **Nothing that was finished runs again.** The log here has no `step_complete` that the saved log lacks, and the record here has no step as completed that the saved state has neither as completed nor as skipped. Nor did a session finish one: what it writes through the event tool is in `{run_suffix}/events/`, as `{NNN}-step_complete.json`, and counts like the log. An event file that cannot be read, is a link, or is above 1 MiB can be of any step, so nothing is restored beside it without being asked.

With a log that is shorter or gone, the state and the log are written. With one that is the same or longer, only the state is, and the log stays. When the record here has steps as completed that the save lacks, the sentence of a refusal names them: after `--restore` they run again when the run gets to them. A step that the save has as skipped does not run, and is not named.

Just before the first file gets its place, the record here is compared with the one that was looked at. When it changed in the meantime, nothing is written (`record_changed`), with `--restore` too. A record that is known to be older and is not restored is refused at once, also when git fails after that.

The reason is in the `RunNotStartedError` of the SDK. The command prints its sentence. Line breaks do not count when the logs are compared, nor does a missing one at the end, because a checkout or an editor can change them. The next save holds the log as it is on disk. A state file that was only written again in another form is accepted.

**Fetch.** `fractary-faber runs fetch` brings the refs of all runs from the remote `origin`, and `runs fetch {run_id}…` only those that are named. It writes refs under `refs/faber/runs/` and nothing else: no tag, no branch, no index and no file of the working tree. **It never forces.** A ref moves only to a save that continues the one it names, whatever the project has set for its own fetches, and there is no option that changes that. A name that is not a run ID in FABER's form is not fetched and not listed. For each run it says one of these, with `--json` as `{"runs":[{"run_id":…,"status":…}]}`, and with `"timed_out":true` for one that is not fetched because the time was too short:

| `status` | What became of the ref here |
|---|---|
| `new` | It was not here, and is now |
| `moved` | The remote's save continues the one here, and the ref moved to it |
| `same` | It was the same already |
| `kept_ahead` | Kept: it has saves that the remote lacks, also when the remote has no such run |
| `kept_differs` | Kept: it has saves that the remote's do not continue |
| `kept` | Kept: it names no save, stands for another ref, or git did not say how the two stand to each other |
| `not_on_remote` | A run that was named is neither on the remote nor here |
| `not_written` | Git here did not write the ref, or what the remote has under the name is no save |
| `not_fetched` | The remote has the run, and its download failed, did not end in time, or was not tried any more. The ref here is as it was |

`runs fetch --list` downloads nothing. It names the runs of the remote, each with `same`, `different` or `not_here`, or `not_on_remote` for a named one. A ref here that git cannot read is `different`. All runs are downloaded at once. When that fails, for example because the remote has one that is damaged, or takes more than half of the time limit, each is downloaded by itself, in the order of the run IDs, for at most an eighth of it. The limit is 120 seconds for all of it, so 60 for all runs and 15 for each, and `--timeout <seconds>` sets another one, up to a day. The listing that comes first may take a quarter of it. With `--list` the limit is 30 seconds when none is given, and the listing has all of it. After three single downloads in a row that failed, the remote counts as gone and is not asked any more, because a sign-in that fails again and again can lock an account. What was not reached is `not_fetched`. The next `runs fetch` starts at the first run that is not here, and so at the same ones that failed: to get a run after them, name it. A run that is fetched alone has one try, with all that is left of the limit. So on a slow link, give a higher `--timeout`, or name one run: the lines of the runs that had too little time say so. The exit code is 0 when the remote answered, also when refs were kept or a named run is not there. It is 1 when a run is `not_written` or `not_fetched`, and when nothing is known of the remote's runs: `run_id_form`, `no_repository`, `no_remote`, `remote_failed` or `remote_timeout`.

**Where a run is resumed.** `workflow-execute --resume {run_id}` needs no plan path: the plan's folder is found from the run ID, under the runs folder of the project that the command is run in. A record is never written into another place than that without being asked for:

- A plan path that is given decides the place. Nothing need be there when it is the place for this run in the runs folder of a project, `{project}/.fractary/faber/runs/{plan_id}/plan.json`, inside a work tree of this repository: the record is restored there, also when another worktree has one, and the steps run there. That can be another project of the same repository, for example one in a subfolder. The command does not ask about it, because the path was typed. With any other path where there is no plan, and no state file or log of the run beside it, the command is refused and writes nothing.
- Without a plan path, nothing is restored while another worktree of the repository has a record of the run in the same folder (`record_elsewhere`), also when there is a copy here. A project that commits its runs folder has an old copy in every checkout, and the command cannot tell which one counts. A record that goes on from its last save is resumed without that question.
- The commands that the sentences name have the plan path whenever the run ID alone does not lead to the record from the folder where they are printed.
- The line about a restore names the folder it wrote into. The record names no folder, so on another machine run the command where the project's `.fractary` folder is, or is to be. In a project in a subfolder of the repository, and without a `.fractary` folder in the clone, the project is taken to be at the top of the repository.

**Restore.** Before the run starts, its record there is written from the newest save on the run's ref in this repository, when one of these is so:

- **The record is not here,** as in a fresh clone after `runs fetch`. When only the log is left and has more lines than the save, it stays and only the state is written. When one of these lines ends a step, or an event of a session does, the restore is refused, because that step would run again. When only `plan.json` is not here, only that is written.
- **The record here is older, git holds what is overwritten, and no finished step runs again,** as the rules above say. So it is after `git stash -u` or `git checkout -- .` when an old copy of the record is committed, and in a fresh clone of a project that commits its runs folder. What is overwritten is not copied to `detail/replaced/`: it is in a commit already.
- **`--restore` asks for it,** and the record here is one that does not go on from the save, one that another runner overtook, or one that cannot be read. It takes the save as a whole, the state and the log, and never replaces a `plan.json` that differs. Before a step runs, it names the steps that the record here had as completed, by its state, its log or the events of a session, and that are not done in the save: they run again when the run gets to them. `--step` and `--phase` can leave them out. The events of a session stay where they are. A record that goes on from its last save is not replaced: the command says that nothing is to restore, runs no step, and exits with code 1, or with 0 when the run is complete. A complete record is never replaced by a save that is not complete (`record_complete`). The state file and the log that it replaces are always kept first, in `detail/replaced/{n}/`. When they cannot be, the command is refused (`not_written`) and writes nothing. With `--dry-run` it says the same about the record and its steps, and writes nothing. `--restore` also takes a run that is complete: its record is restored, no step runs, and the exit code is 0. Without it, `--resume` of a complete run is refused.

The files are `plan.json`, `state-{run_suffix}.json` and `{run_suffix}/events.jsonl`, byte for byte as in the save. A `plan.json` that is the same stays. The detail of the run is not restored: it was never on the code host. The command says in one line what it took from the last save, and in another how many changed paths were in no commit at that save. The log gets no line about it.

Everything that can refuse a restore is looked at before the first file is written: the arguments of the command, and that the files in the save are plain files which hold a plan and a state of this run that it can go on from. So after a refusal the working tree, the refs and the remote are as they were. That is another runner on this machine, a newer save on the remote (with `push` or `required`), a run that is complete (without `--restore`), an approval that the run does not wait for, and the reasons in the table above. The work's commit must be in the repository, and `HEAD` must contain it: the runner moves no branch and checks nothing out. A save whose `work.commit` is `null` needs no commit. In a shallow clone git can fail to see that `HEAD` contains the commit: check out the commit itself, or fetch the whole history.

**A restore that is cut off** leaves a record that the next `--resume` restores again or refuses. Of a missing record the state file is written last. Of an older one it is written first: the log beside it is still older, and git still holds it. Of one that is replaced it is written first too, or last when the log here is the longer one. What was replaced is in `detail/replaced/` by then, and the refusal names `--restore`, also when the run is complete. The files are made in `{run_suffix}/.restore/`, which git ignores, and put in place from there. The next restore of the run removes what is left of it.

**A resume never fetches.** When neither the record nor the ref is here, it names the command that fetches.

With `push`, a remote that cannot be asked is a warning, `save_not_pushed`, and the run starts. With `required` the run stops with `save_required`, and no push is tried when the question got no answer in time. The same holds when git here does not say how the two saves stand to each other. **A remote that takes pushes and does not list the ref,** for example with `uploadpack.hideRefs`, hides another runner: this one is not stopped, its pushes fail with a warning, and nothing of the other's is overwritten.

Another runner can still continue the run in another clone after that. The ref moves only from the save that this runner knows, and a push is never forced. When the ref in the repository has moved, or the remote has a save that this one does not continue, this runner stops, in every setting, and writes no more saves. Its state file says `failed` with the `error_code` `other_runner`, also when the run had just completed or waits for an approval. **Such a log can hold `workflow_complete` and then `workflow_error`, each with a `checkpoint` after it: the last end line counts.** The saves of the other runner stay as they are, and they are the record to trust.

A clone whose runner was stopped like this can have saves of its own on the run's ref, which the other's do not continue. Then `runs fetch` keeps the ref (`kept_differs`), and the copy of the record stays refused. To go on there, give up those saves by hand and take the other's. Nothing does it for you:

```bash
git update-ref --no-deref -d refs/faber/runs/{run_id}
fractary-faber runs fetch {run_id}
fractary-faber workflow-execute --resume {run_id} --restore
```

The last command goes on with the run when the other runner left steps to do. When that one completed the run, it only brings the record here up to date, and runs no step.

**Liveness.** While it works, the runner keeps a small file in the repository's common git directory (`git rev-parse --git-common-dir`), where no commit step can stage it and every worktree finds it. It is not part of the record and is in no save.

```
{git common dir}/faber/runs/{run_id}.alive
{"host":"build-1","pid":4711,"updated_at":"2030-03-07T10:00:04.000Z"}
```

- `host` is the machine's host name, `pid` the runner's process ID there, and `updated_at` the time of the last write, in UTC. The runner makes the file when it starts, and replaces it as a whole at every save point and every 30 seconds.
- It also keeps a second runner on this machine from starting the run, in every worktree of the repository. The file of a process that is gone, of another host, or one that cannot be read is taken over. Starts take turns at the file, with a folder `{run_id}.alive.lock` beside it, so only one of several gets the run. A start that was killed in its turn leaves that folder, and the next start waits about 5 seconds and removes it.
- A runner that was killed counts as alive until its parent process has collected it. Two calls of `execute` for one run in one process both start, because the file names their process. The ref then stops the second of them that saves.
- It is removed when the runner stops. A file that stays is of a runner that was killed: a run whose state says `in_progress` is interrupted when there is no file, or when the process it names, on this host, is gone.
- It can be missing although the runner works: when it could not be written, outside a repository, or when the run is not saved. A process ID can be used again by another program, so look at `updated_at` too.

### What the schemas do not check

These checks are the reader's:

- **IDs agree.** `run_id` is `{plan_id}-run-{run_suffix}`, the file is named `state-{run_suffix}.json`, and its folder is named `{plan_id}`. The state schema checks the form of each ID, not that they agree.
- **The writer is known.** Any name passes. Count only `runner` as code, and treat every other name as self-reported.
- **Event IDs are unique and in order.** The event schema checks one line at a time.
- **An older run can have a plan ID outside FABER's form,** such as `Acme_Widgets.7`, from before plan IDs were checked. The runner still resumes it and writes its lines, but none of them matches the schema, because of its `run_id`. Do not count them as facts.
- **An older run can have a step ID outside FABER's form,** such as `Run_Tests` or a whole sentence, from before step IDs were checked. The runner still resumes it and writes its lines, but a line that names such a step does not match the schema, because of its `step`. Do not count that line as a fact. The run's other lines can match. The state schema does not check step IDs, so the state file can be valid: treat the ID there as untrusted text.

### Change the state schema

Change the types in `sdk/js/src/state/run-state.ts`, and the form of a fact also in `run-facts.ts` beside it and in `schemas/event.schema.json`. Then run this in `sdk/js`, and commit the result:

```bash
npm run generate:schema
```

It writes the schema here and the plugin's copy. The SDK's tests fail while either differs from the types.

### Change the plan schema

Edit `schemas/plan.schema.json` and make the same change in `cli/schemas/plan.schema.json`, which the published CLI ships. The CLI's tests fail while the two differ.

## Versions

- A state file names its version in `record_version`, a whole number, and what wrote it in `writer` (`name` and `version`). For a run that the runner created, `writer.name` is `runner` and `writer.version` is the version of the SDK that created the record.
- `writer.name` is `session` when an agent session of a plugin run wrote to the record, and `writer.version` is then the plugin's version. What a session says about its steps is self-reported. A session that takes over a run of the runner changes `writer` and keeps `record_version`, so a version 1 record can name `session`. Such a record is self-reported as a whole, the steps that the runner ran included. It stays so when the runner resumes it. Sessions are not held to the schema, so what they add to a version 1 record can break it.
- A minor change adds fields and keeps the number. All objects allow fields that the schema does not name, so ignore what you do not know.
- A major change gives a field another meaning, and raises the number.
- A state file without `record_version` is version 0: what FABER wrote before version 1, and what plugin runs write today. Without a `writer`, treat it as self-reported. A version 0 run stays version 0 when the runner resumes it.
- A plan has no version of its own.

## Fixtures

`fixtures/` holds a sample of every shape that is on disk. All of it is made up: **no real run record belongs here**, whole or in part. A real record can hold a step's output and the names of private projects.

Each folder is laid out as a runs folder (`.fractary/faber/runs/`), so a reader can be pointed at it.

| Folder | Holds |
|---|---|
| `version-1/` | The current shape: runs of four plans. `acme-widgets-7` has five runs, from before facts were written. One completed after an approval, one failed after a retry, one waits for an approval, and one stopped while a step ran: the `-2` at the end of its name means it started in the same second as another. The fifth, of 15:00, is a run that a session took over, so its writer is `session`. Each has the event log the runner would have written. The log of the fifth ends with the failed test: the runner was killed while the step's `on_failure` handler ran, and what the session did afterwards is in no line. `acme-widgets-8`, whose plan is not here, has one run with every fact: shell and agent steps, a retry, a step on a plain API, a validator, a model and a skill name that were left out, an approval by `jdoe`, and another `workflow_hash` after the resume. `acme-widgets-9`, whose plan is not here either, has one run that archived its detail at three stops: it failed and its storage did not take one file, then it waited for an approval, then it completed. Each step says where its detail is. `acme-widgets-10`, whose plan is not here, has two runs that were saved: the push of one save failed in the first, and another runner continued the second |
| `version-0/` | The same shape without `record_version` and `writer`: a failed and a completed CLI run, a plugin run with its `sessions` and its `events/` folder, and a plugin run that names its writer, `session`. The failed run's `error` holds step output, as it did before version 1 |
| `phases-as-list/` | An older shape: `phases` and `steps` are lists, with `current_step`, `sessions` and `work_items` |
| `plugin-state-schema/` | The shape of the state schema the plugin had before this folder existed |
| `org-project-uuid/` | The older layout `{org}/{project}/{uuid}/` with the Event Gateway's `state.json`, `metadata.json` and `events/`. Events 5 to 8 are as agent sessions wrote them by hand: without `source`, two without `event_id`, and one of a type that is not in the list. `events.jsonl` is that folder as the gateway consolidates it |
| `hostile/` | Version 1 records a careless reader would trust. One is valid, and its text is hard to handle: markup, terminal escape sequences, orders to the reader, paths, ref names, hidden characters, half of a surrogate pair, very long strings, and keys such as `__proto__` (`acme-widgets-13`). Also a record whose IDs are not in FABER's forms, which is not valid (`acme-widgets-14`), and a valid one whose `run_id` and `plan_id` name another run than its file and folder (`acme-widgets-15`). The run `acme-widgets-16` failed, and its event log is hard to read: a line of another source and a line with text that the runner never writes both say that it passed, a line with text in the place of a token count and a line whose step ID is a sentence say so too, two IDs occur twice, one is out of order, one line is a list, and the last line is cut off. The run `acme-widgets-17` has text in the place of facts, in its state file and its log: markup, orders to the reader, folders, and a user on a line that may have none. The run `acme-widgets-18` has markup, orders, folders and addresses where its files say what was archived and why not. The run `acme-widgets-19` has them where its files say what a save stands on, why one is missing, and why the run stopped |
| `unreadable/` | Two state files that are not JSON: one is cut off, one never was. A reader counts them and does not drop them silently |

`fixtures/index.json` lists every file:

| Field | Meaning |
|---|---|
| `path` | The file, relative to `fixtures/` |
| `shape` | `current`, `phases-as-list`, `plugin-state-schema`, `org-project-uuid` or `unreadable` |
| `record_version` | Version of the record the file belongs to: 1 or 0, or `null` when it cannot be read |
| `schema` | The schema in `schemas/` to check the file against, or `null` when none describes it |
| `valid` | Whether the file matches that schema, or `null` when there is none. An `events.jsonl` matches when every line does |
| `invalid_lines` | Only for `events.jsonl`: the lines that do not match or are not JSON, counted from 1 |

A version 0 state file never matches the state schema, which describes version 1. Version 0 plans and events can match theirs: those schemas ask for no version.

The CLI's tests check every file against this list, and check what the runner writes against the schemas.
