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

### What the schemas do not check

These checks are the reader's:

- **IDs agree.** `run_id` is `{plan_id}-run-{run_suffix}`, the file is named `state-{run_suffix}.json`, and its folder is named `{plan_id}`. The state schema checks the form of each ID, not that they agree.
- **The writer is known.** Any name passes. Count only `runner` as code, and treat every other name as self-reported.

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
| `version-1/` | The current shape: one plan with five runs. One completed after an approval, one failed after a retry, one waits for an approval, and one stopped while a step ran: the `-2` at the end of its name means it started in the same second as another. The fifth, of 15:00, is a run that a session took over, so its writer is `session` |
| `version-0/` | The same shape without `record_version` and `writer`: a failed and a completed CLI run, a plugin run with its `sessions` and its `events/` folder, and a plugin run that names its writer, `session`. The failed run's `error` holds step output, as it did before version 1 |
| `phases-as-list/` | An older shape: `phases` and `steps` are lists, with `current_step`, `sessions` and `work_items` |
| `plugin-state-schema/` | The shape of the state schema the plugin had before this folder existed |
| `org-project-uuid/` | The older layout `{org}/{project}/{uuid}/` with the Event Gateway's `state.json`, `metadata.json` and `events/`. Events 5 to 8 are as agent sessions wrote them by hand: without `source`, two without `event_id`, and one of a type that is not in the list. `events.jsonl` is that folder as the gateway consolidates it |
| `hostile/` | Version 1 records a careless reader would trust. One is valid, and its text is hard to handle: markup, terminal escape sequences, orders to the reader, paths, ref names, hidden characters, half of a surrogate pair, very long strings, and keys such as `__proto__` (`acme-widgets-13`). Also a record whose IDs are not in FABER's forms, which is not valid (`acme-widgets-14`), and a valid one whose `run_id` and `plan_id` name another run than its file and folder (`acme-widgets-15`) |
| `unreadable/` | Two state files that are not JSON: one is cut off, one never was. A reader counts them and does not drop them silently |

`fixtures/index.json` lists every file:

| Field | Meaning |
|---|---|
| `path` | The file, relative to `fixtures/` |
| `shape` | `current`, `phases-as-list`, `plugin-state-schema`, `org-project-uuid` or `unreadable` |
| `record_version` | Version of the record the file belongs to: 1 or 0, or `null` when it cannot be read |
| `schema` | The schema in `schemas/` to check the file against, or `null` when none describes it |
| `valid` | Whether the file matches that schema, or `null` when there is none. An `events.jsonl` matches when every line does |
| `invalid_lines` | Only for `events.jsonl`: the lines that do not match, counted from 1 |

A version 0 state file never matches the state schema, which describes version 1. Version 0 plans and events can match theirs: those schemas ask for no version.

The CLI's tests check every file against this list, and check what the runner writes against the schemas.
