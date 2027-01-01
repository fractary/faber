# Run records

FABER writes a record of every run. Other programs read it: a run viewer, a CI report, an outside collector. This folder holds the contract between them: JSON Schemas of the files, and sample records to test against. The design is in [run-records-and-save-points.md](../docs/specs/run-records-and-save-points.md), Part 1.

Nothing here is published in a package. `cli/schemas/plan.schema.json` and `plugins/faber/config/state.schema.json` are copies, and tests keep them equal.

## Schemas

The schemas use JSON Schema draft-07.

| Schema | Describes | Comes from |
|---|---|---|
| `schemas/plan.schema.json` | `plan.json`: the resolved workflow as run, and the work item | Written by hand. This file is the definition |
| `schemas/state.schema.json` | `state-{run_suffix}.json`, version 1: status, times, cost and tokens of a run, its phases and its steps | Generated from the SDK's `RunRecord` type |
| `schemas/event.schema.json` | One event: a line of `events.jsonl`, or a file of an `events/` folder | Written by hand from the Event Gateway's `FaberEvent` type |

A cost or a token count that was not reported is absent. It is never zero.

Most text in a record comes from outside: work item titles, prompts, messages. Treat every string as untrusted, also in a valid record.

### The event log

The runner writes one line to `{run_suffix}/events.jsonl`, beside the state file, at every transition of a run: the run, a phase or a step attempt starts or ends, a step runs again, an approval is asked for or given, and a warning. It writes the line after it has saved the state. The writer is `sdk/js/src/state/run-events.ts`.

- **Only a line with `source: "runner"` counts as a fact,** and only when it matches the schema. An agent session writes files of its own in `{run_suffix}/events/`. Their IDs count separately.
- **No content, but names.** The names of phases, steps, handlers and the workflow are the workflow's own, as in the state file. A step's ID starts with a lower-case letter and holds only lower-case letters, digits and hyphens: the CLI plans no workflow with another, and the runner starts no run with one. A run from before that check can have one (see below). Everything else in a line is written by code: IDs, times, statuses, numbers, and codes and sentences from fixed lists. It leaves out `user`, `message` and `artifacts`, and an `error` never quotes the step. The state file may keep a failed step's own `message`; an event does not.
- **`workflow_id`** is `null` when the workflow's ID is not in the form `widgets-default` or `plugin@marketplace:widgets-default`. The runner starts no run with such an ID, but resumes one from before this was checked. That run's state file has the ID as it is. `workflow_id` is also `null` when the run names no workflow.
- **Only real numbers.** A cost, a token count, a duration or an exit code that a provider did not report as a number is absent, in the state file too. So is a token count with only one of its two sides. A total counts only what was reported, so it can be too low.
- **`event_id`** counts from 1 and goes on when the run is resumed. A line that was cut off stays alone on its line, and its ID is used again. An ID above 10^12 is not counted on from.
- **A log can lack lines.** The run goes on when its log cannot be written. Once a line can be written again, a `warning` with the code `events_not_written` comes before it: lines between that warning and the line above it may be missing. The IDs do not show it, because they go on without a gap. Lines lost at the end of a log, or before the runner was killed, have no warning, so a log without one can still lack lines. Take a run's status from its state file.
- **Only FABER's five phases have lines.** A plan can hold another phase. The runner never runs it, and only the state file names it.

| `type` | `status` | In `metadata` |
|---|---|---|
| `workflow_start`, `workflow_resumed` | `started` | `record_version` of the state file (0 when it names none), `writer` of these lines, `workflow_id` |
| `phase_start`, `phase_complete`, `phase_error`, `phase_skip` | `started`, `completed`, `failed`, `skipped` | Nothing. A phase that was under way when the run stopped does not start again |
| `step_start` | `started` | `attempt`, counted across resumes |
| `step_complete`, `step_error` | `completed`, `failed` | `attempt`, `result`, `decided_by`, `exit_code` of a command, `cost_usd`, `tokens_used`. The attempt's `duration_ms` is beside `metadata` |
| `step_complete` | `skipped` | Nothing: a step of a phase that is disabled |
| `step_retry` | None | `attempt` that will run, `reason`, and for an `on_failure` handler that ran `handler`, `handler_cost_usd` and `handler_tokens_used` |
| `approval_request` | `pending` | `reasons`. The run stops, and this is its last line until it is resumed |
| `approval_granted` | `completed` | Nothing |
| `workflow_complete`, `workflow_error` | `completed`, `failed` | `run_status`, `steps_completed`, `cost_usd`, `tokens_used` and `failure_recoveries` of the whole run |
| `checkpoint` | `pending` | The same, for a run that stopped `paused` |
| `warning` | None | `code`, and `steps` when it is about a number of steps |

| Field | Values |
|---|---|
| `decided_by` | `exit_code`, `response_block`, `no_block`, `invalid_block` (a block whose status is unknown), `executor_error` |
| `reason` | `on_failure_retry`, `handler_asked_retry` |
| `reasons` | `require_approval_for`, `phase_require_approval`, `pause_before_release` |
| `code` of a warning | `detail_not_ignored`, `detail_not_written`, `permissions_bypassed`, `events_not_written` |
| `error.code` of a step | `exit_code`, `reported_failure`, `pending_input`, `no_response_block`, `invalid_response_block`, `executor_error`, `step_failed` (the program that ran the step did not say how its result was decided) |
| `error.code` of a phase or a run | `step_failed`, `steps_failed`, `budget_spent`, `unknown_permission_mode`, `run_failed` |

A later minor change can add types, fields and values.

### What the schemas do not check

These checks are the reader's:

- **IDs agree.** `run_id` is `{plan_id}-run-{run_suffix}`, the file is named `state-{run_suffix}.json`, and its folder is named `{plan_id}`. The state schema checks the form of each ID, not that they agree.
- **The writer is known.** Any name passes. Count only `runner` as code, and treat every other name as self-reported.
- **Event IDs are unique and in order.** The event schema checks one line at a time.
- **An older run can have a plan ID outside FABER's form,** such as `Acme_Widgets.7`, from before plan IDs were checked. The runner still resumes it and writes its lines, but none of them matches the schema, because of its `run_id`. Do not count them as facts.
- **An older run can have a step ID outside FABER's form,** such as `Run_Tests` or a whole sentence, from before step IDs were checked. The runner still resumes it and writes its lines, but a line that names such a step does not match the schema, because of its `step`. Do not count that line as a fact. The run's other lines can match. The state schema does not check step IDs, so the state file can be valid: treat the ID there as untrusted text.

### Change the state schema

Change the types in `sdk/js/src/state/run-state.ts`, then run this in `sdk/js`, and commit the result:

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
| `version-1/` | The current shape: one plan with five runs. One completed after an approval, one failed after a retry, one waits for an approval, and one stopped while a step ran: the `-2` at the end of its name means it started in the same second as another. The fifth, of 15:00, is a run that a session took over, so its writer is `session`. Each has the event log the runner would have written. The log of the fifth ends with the failed test: the runner was killed while the step's `on_failure` handler ran, and what the session did afterwards is in no line |
| `version-0/` | The same shape without `record_version` and `writer`: a failed and a completed CLI run, a plugin run with its `sessions` and its `events/` folder, and a plugin run that names its writer, `session`. The failed run's `error` holds step output, as it did before version 1 |
| `phases-as-list/` | An older shape: `phases` and `steps` are lists, with `current_step`, `sessions` and `work_items` |
| `plugin-state-schema/` | The shape of the state schema the plugin had before this folder existed |
| `org-project-uuid/` | The older layout `{org}/{project}/{uuid}/` with the Event Gateway's `state.json`, `metadata.json` and `events/`. Events 5 to 8 are as agent sessions wrote them by hand: without `source`, two without `event_id`, and one of a type that is not in the list. `events.jsonl` is that folder as the gateway consolidates it |
| `hostile/` | Version 1 records a careless reader would trust. One is valid, and its text is hard to handle: markup, terminal escape sequences, orders to the reader, paths, ref names, hidden characters, half of a surrogate pair, very long strings, and keys such as `__proto__` (`acme-widgets-13`). Also a record whose IDs are not in FABER's forms, which is not valid (`acme-widgets-14`), and a valid one whose `run_id` and `plan_id` name another run than its file and folder (`acme-widgets-15`). The run `acme-widgets-16` failed, and its event log is hard to read: a line of another source and a line with text that the runner never writes both say that it passed, a line with text in the place of a token count and a line whose step ID is a sentence say so too, two IDs occur twice, one is out of order, one line is a list, and the last line is cut off |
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
