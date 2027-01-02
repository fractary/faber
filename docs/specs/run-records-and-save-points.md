---
id: SPEC-20261231-run-records
title: "Run Records and Save Points: a record that code writes and that outlasts the machine"
status: proposed
type: feature
project: fractary/faber
created: 2026-12-31
updated: 2027-01-01
author: claude-code
priority: high
---

# Run Records and Save Points for FABER

## 1. Summary

FABER writes the record of a run. Other programs read it: a run viewer, a CI report, an outside collector. This spec makes that record a contract. It is milestone H1, in eight parts (H1.1 to H1.8).

A run viewer is designed in a repository of its own. Its spec refers to this one by section (Part 1, §1.1 to §1.9), by milestone (H1.1 to H1.8) and by finding (F1 to F18). Those numbers are kept here and are never given to something else. This file is complete by itself: a session that builds from it needs no other spec, and starts at §11.

**Where FABER stands.** The CLI runtime saves a run's state after every transition, with cost and tokens. The gaps are around that file:

1. CLI runs write no events and keep no transcript. The model and harness of each step are dropped when state is saved.
2. An event format exists, the Event Gateway's `FaberEvent`. Only plugin runs use it, the agent session writes it by hand, and most runs have no events.
3. Records are written where the run executes and reach git through agent steps. The committed copy is often behind, and what was never committed is lost with its worktree.
4. Nothing lists the runs of a repository across its worktrees and branches.
5. Committed state files can already hold a step's output.

**Approach.**
- Code writes the record, in one versioned form.
- A summary in git holds facts, and it outlasts the machine the run was made on. Detail that can hold secrets never enters git. It is archived to storage the project names.
- One headless reader finds every run of a repository and derives the figures.
- FABER depends on no reader. A run made while no viewer and no collector is running loses nothing.

**Three kinds of statement.** *Decided* is what the owner answered, with its date (§2, rows 1 to 4). *Designed* is the design those answers belong to: Part 1, as far as it is not marked. *Proposed* is marked with that word, here and in Part 2. Nobody has decided it.

## 2. Decisions (2026-12-31)

| # | Topic | Decision | Basis |
|---|---|---|---|
| 1 | Records outlast the machine | A run may be made on a machine that is created for it and deleted after it. So no record is kept on one machine only, and the code host alone must be enough to carry it to another machine. The means is one git ref per run (§1.7). | The owner's answer, 2026-12-31 |
| 2 | Events | FABER's existing event form, written by code: the Event Gateway's `FaberEvent` and its `events.jsonl` (§1.3). Proposed with it, and not asked separately: per-event files become read only, and the MCP event tool writes notes to detail. | The owner's answer, 2026-12-31 |
| 3 | The reader package | `@fractary/faber-records`. It is first built outside this repository, as a package of its own, and arrives here unchanged at H1.6. | The owner's answer, 2026-12-31 |
| 4 | Self-reported runs | A viewer shows them before A7 lands, each with a label. So every record names its writer, and a record that names none is read as self-reported (§1.2). | The owner's answer, 2026-12-31 |
| 5 | Who writes and who reads | FABER writes the record. Readers read it, and none is ever in the path of a run. | The design the owner agreed to on 2026-12-31. Not asked as a question of its own |
| 6 | One shared reader | One headless reader holds the types, the JSON Schema and the derived figures. A viewer, CI reports and any outside collector use it, and each draws its own pages. | As row 5 |
| 7 | Committed summary, local detail | Plan, state, events without content, and verdicts are committed, as today. Transcripts, tool output and evidence output stay local, ignored by git, and are archived through core's logs plugin. That plugin's archive command moves nothing today (F19), so the means is an open question (§9, question 2). | As row 5 |
| 8 | Outside systems | A system that gathers records from many repositories is independent of FABER and of any viewer. Sending records to it is an optional, generic sink of FABER's runner, or a separate program on the machine. FABER names no such system. | As row 5 |

## 3. Terms

| Term | Meaning | Lives in | One per |
|---|---|---|---|
| Run record | Facts about one run. This spec divides the hardening plan's "run records" (its §3) into a summary and detail | — | Run |
| Summary | The part that git carries: plan snapshot, state, event log, verdicts | `.fractary/faber/runs/<plan-id>/`, and the run's ref | Run |
| Detail | The local part: transcripts, command output, evidence output, notes a step wrote | `…/<run-suffix>/detail/`, never in git | Run |
| Event | One line the runner writes at a transition: IDs, statuses, numbers and reasons written by code | `events.jsonl` | Transition |
| Runner | The code that executes a plan's steps: `workflow-execute`, the eval runner, or a program that calls the SDK's executor | `sdk/js/src/executors/` | — |
| Writer | What wrote a record: the runner, which is code, or an agent session in a plugin run. A record that names no writer has an unknown writer and is treated as self-reported | State file | Run |
| Reader | The headless package that finds, reads, merges and derives | `@fractary/faber-records` | — |
| Run ref | A git ref of the run's own, outside branches and tags. It holds the summary | `refs/faber/runs/<run-id>` | Run |
| Save point | A moment when the runner writes the summary to the run's ref and pushes it: the end of every step, and every stop | — | Step |
| Source | Where a copy of a record was found: a working tree, another worktree, the run's ref, or a branch at a commit | — | Copy |
| Sink | An optional receiver of run records outside the repository | FABER config | — |
| Outside collector | A system that gathers records from many repositories. Not part of FABER | — | — |

## 4. How a run is recorded

```
fractary-faber workflow-execute <plan.json>              FABER writes, by code
  .fractary/faber/runs/<plan-id>/
    plan.json                     the workflow as run             committed
    state-<run-suffix>.json       status after every transition   committed
    <run-suffix>/events.jsonl     one line per transition         committed
    <run-suffix>/verdicts.json    per criterion (with C3, D1)     committed
    <run-suffix>/detail/          transcripts, output             never in git
  refs/faber/runs/<run-id>        the summary at each save point  pushed (§1.7)

fractary-faber runs list | show | events | fetch         anyone reads
  reader   the root's working tree → the repository's other worktrees → run refs → branches
           one run per run ID · the freshest copy · every source named
```

- **One writer.** The runner writes the record. No reader writes into the runs folder.
- **No daemon and no collector.** On one machine the files are the whole record. Across machines the code host carries the summary: through the run's ref at every save point (§1.7), and on branches as far as it was committed (§1.6).
- **One repository.** A root names it. Its worktrees and branches belong to it. Another repository does not.

## 5. Findings

Paths are relative to this repository's root unless another repository is named. Every file and line below was read at the commits of §10. An "observation" was taken on a maintainer's machine, from run folders of projects that use FABER. It is stated without counts and cannot be reproduced from this repository. No FABER code and no test suite was run for this spec. Two tests of git itself were run on local repositories (§10).

### The record today

| # | Finding | Evidence |
|---|---|---|
| F1 | State is saved after every transition. Per step it holds status, times, a count of attempts, result, error, reason, duration, cost, tokens and approval time. | `sdk/js/src/state/run-state.ts:29-47,68-97` |
| F2 | The executor knows each step's role, harness, provider and model, and saves none of them. | `sdk/js/src/executors/workflow-executor.ts:471,473-480,660-691`; `sdk/js/src/executors/types.ts:120-142` |
| F3 | CLI runs write no events: neither the executor nor the state store has event code. A format exists all the same: the Event Gateway's `FaberEvent`, with 34 types, one file per event and a consolidated `events.jsonl`. Plugin runs are told to emit it. | `sdk/js/src/executors/workflow-executor.ts`; `sdk/js/src/state/run-state.ts`; `mcp/server/src/types.ts:5-40,91-106`; `mcp/server/src/backends/local-files.ts:157-209,329-334,609-672`; `plugins/faber/skills/fractary-faber-workflow-run/SKILL.md:121,148,187,223` |
| F4 | In practice the agent session writes event files by hand, or not at all. Observed: most event folders of plugin runs are empty. The events found lack the `source` field the gateway always sets, many lack an `event_id`, and a type outside the list occurs. | Observation; `mcp/server/src/backends/local-files.ts:320-321` |
| F5 | The gateway's run tools do not see plan-scoped runs. They look for `{org}/{project}/{uuid}/state.json` and `metadata.json`, while runs keep `state-{run-suffix}.json` in the plan folder. The two status lists differ as well. | `mcp/server/src/backends/local-files.ts:377-386,524-579`; `mcp/server/src/types.ts:65-71`; `sdk/js/src/state/run-state.ts:4-12,20` |
| F6 | Three schemas exist. The CLI's plan schema matches what the CLI writes. The plugin's plan schema and state schema describe other shapes, and no writer is held to them. | `cli/schemas/plan.schema.json`; `cli/src/lib/anthropic-client.ts:138-148,246`; `plugins/faber/config/schemas/plan.schema.json`; `plugins/faber/config/state.schema.json` |
| F7 | No transcript and no session ID are kept: an agent step's session is read for its result message only. An agent step has no wall-clock timeout. A shell step has a fixed one of 120 seconds. | `sdk/js/src/executors/providers/claude-agent.ts:144-151,200-272` |
| F8 | Step output reaches committed files. A failed shell step's whole output, and a failed agent step's own error text, are saved as `error` in the state file. | `sdk/js/src/executors/providers/claude-agent.ts:116-122`; `sdk/js/src/executors/step-response.ts:115,126-130`; `sdk/js/src/executors/workflow-executor.ts:473-476,528-532,585` |
| F9 | A plan made by `workflow-plan` lacks what `workflow-execute` reads under `workflow`: `autonomy`, `defaults`, `phase_defaults`, `result_handling`, `prompt` and `phase_executors`. Workflow-level approval gates would not reach the executor (read in code, not run). The plan also records a fixed CLI version, 1.3.2, and the branch `feat/N` where `workflow-plan` creates `feature/N`. | `cli/src/lib/anthropic-client.ts:184,206-213,229`; `cli/src/commands/workflow/index.ts:846-856`; `cli/src/commands/plan/index.ts:456`; `cli/package.json:3` |
| F10 | `run-inspect` lists and shows runs as JSON, for one root's folder only. `runs` has path queries and `verify-complete`. Nothing cancels a run, and the run status has no cancelled value. | `cli/src/commands/workflow/index.ts:40-161`; `cli/src/commands/runs.ts:43-178`; `sdk/js/src/state/run-state.ts:20,282-311` |
| F11 | Hardening milestones. A1–A4 and A6 landed. A5 landed as state and `--resume`, without events. B1 landed; this repository holds eval fixtures and no pilot results. A7 has not landed: the plugin run still executes every step itself. S4 landed as a run budget only, which the eval runner sets and `workflow-execute` has no option for. C3 and D1 have not landed. | Commits `1fc3eed`, `4ece10c`, `3ed7e84`, `33d8d79`, `056a048`, `1d43557`; `plugins/faber/skills/fractary-faber-workflow-run/SKILL.md:10,15`; `sdk/js/src/executors/workflow-executor.ts:110,292-294`; `sdk/js/src/evals/runner.ts:142`; `cli/src/commands/workflow/index.ts:693-701`; `cli/src/index.ts:57-82`; `evals/`; `.gitignore:9` |

### Where records live

| # | Finding | Evidence |
|---|---|---|
| F12 | Records are written in the root the run executes in: a worktree at `~/.claude-worktrees/{org}-{project}-{issue}` when a flag or the config asks for one, the project directory otherwise. State sits next to the plan, and steps run in that root. | `cli/src/commands/plan/index.ts:426-435,457,478,562-572`; `cli/src/commands/workflow/index.ts:745-751` |
| F13 | The runs folder is meant to be committed, and FABER's setup ignores only `.active-run-id`. Other sources disagree: a core standard shows a block that ignores `runs/`, a FABER doc says to commit `.active-run-id`, the plugin run calls the state file ignored while a run is active, and eval trials exclude the folder. Observed: a project may ignore `.fractary/` altogether. | `sdk/js/src/paths.ts:14-17`; `plugins/faber/skills/fractary-faber-config-manager/docs/init-protocol.md:72-78`; core `docs/standards/config-management-standards.md:72-76`; `plugins/faber/docs/CONTEXT-MANAGEMENT.md:194`; `plugins/faber/skills/fractary-faber-workflow-run/workflow-runner-finalize.md:64`; `sdk/js/src/evals/workspace.ts:103-104`; observation |
| F14 | Records reach git through agent steps, not code. The core workflow's commit steps call a skill that stages everything. A plugin run ends with a cleanup commit and a merge that the agent makes. A CLI run has no close-out. Without a worktree, `workflow-plan` creates the branch and does not check it out. | `plugins/faber/.fractary/faber/workflows/core.json:55,82,109,171`; core `plugins/repo/skills/fractary-repo-commit-push/SKILL.md:28`; core `cli/src/commands/repo/commit.ts:18-26`; `plugins/faber/skills/fractary-faber-workflow-run/workflow-runner-finalize.md:58-106`; `cli/src/commands/plan/index.ts:460-474` |
| F15 | The committed copy is behind. Observed: state files on a default branch that still say `in_progress` after their runs ended, and a run folder in a worktree that was never committed. | Observation |
| F16 | Older shapes are on disk. Observed: older state files hold `phases` as a list, with `current_step`, `sessions` and `work_items`. The current shape holds `phases` as a map. The older `{org}/{project}/{uuid}` layout also remains. Code and schemas describe two more shapes: the plugin's state schema, and the gateway's `state.json` with `metadata.json`. | Observation; `sdk/js/src/state/run-state.ts:68-97`; `plugins/faber/docs/RUN-ID-SYSTEM.md`; `plugins/faber/config/state.schema.json`; `mcp/server/src/types.ts:122-168` |
| F17 | Eval results are written to `evals/results/<suite>-<timestamp>/` as `results.json`, holding `summary` and `trials`, and `results.md`, with each trial's state, `gh` log and grade beside them. FABER's own repository ignores that folder. | `cli/src/commands/eval.ts:63,73`; `sdk/js/src/evals/results.ts:122-130`; `sdk/js/src/evals/types.ts:107-161`; `sdk/js/src/evals/runner.ts:67-76`; `.gitignore:9` |
| F18 | Two other records exist: core's `workflow` log type, which a skill writes, and FABER's per-run changelog. Neither is the run's event log. Observed: no changelog file in the run folders examined. Both stay what they are. | core `plugins/logs/skills/fractary-logs-workflow-event-emitter/SKILL.md`; `sdk/js/src/changelog/types.ts:18-51`; observation |

### Found while writing this file

| # | Finding | Evidence |
|---|---|---|
| F19 | No log archive moves a file today. `fractary-core logs archive` selects logs older than a number of days and only lists them in its result. FABER's SDK holds the same code. Core's logs plugin has settings for storage and retention, and a script that uploads one file, whose callers are archived. The storage itself is in core's file module: local, S3, R2, GCS and Google Drive behind one interface, named as sources in a project's config. The Event Gateway has an S3 archive of its own, for events. | core `cli/src/commands/logs/index.ts:623-629`; core `sdk/js/src/logs/manager.ts:630-658`; `sdk/js/src/logs/manager.ts:570-598`; core `plugins/logs/config/config.example.json:3-21`; core `plugins/logs/scripts/upload-to-cloud.sh`; core `sdk/js/src/file/types.ts`, `manager.ts:52,106`, `factory.ts:27,127-132`; `mcp/server/src/backends/s3-archive.ts` |
| F20 | The plan snapshot holds text. It carries the work item's number, title and URL, and every step's prompt as the workflow defines it. It is committed today, and it is part of the summary. | `cli/src/lib/anthropic-client.ts:206-226` |
| F21 | Output and error text reach the state file by more paths than F8 names: the error list of a failed session, a step's message when it waits for input, an invalid status string, an exception from the executor, and the reason of a failure recovery, which can quote a handler's error or its recovery plan. The run's own `error` repeats the step's. | `sdk/js/src/executors/providers/claude-agent.ts:255-259`; `sdk/js/src/executors/step-response.ts:93-99,102-108`; `sdk/js/src/executors/workflow-executor.ts:463-468,526-533,585,806,816,829-835` |
| F22 | IDs have fixed forms. A plan ID holds lower-case letters, digits and hyphens. A run suffix is a UTC timestamp, with a counter when two runs start in one second. A run ID is `{plan_id}-run-{run_suffix}`. Such an ID is a valid ref name (local test, §10). The gateway accepts other forms as well. | `cli/src/utils/validation.ts:270-285`; `sdk/js/src/paths.ts:37,40-43,50-56`; `sdk/js/src/state/run-state.ts:160-163,207-216`; `mcp/server/src/backends/local-files.ts:92-110` |
| F23 | The gateway's event has more fields than §1.3 names: `user`, `message` and `artifacts`. The gateway always sets `user` from the environment. Its lists already hold `workflow_cancelled`, `approval_denied` and a `cancelled` status, and no type for a warning. Its run metadata holds the machine's host name and working directory. | `mcp/server/src/types.ts:9,38,60,70,91-106,149-154`; `mcp/server/src/backends/local-files.ts:320` |
| F24 | `workflow-execute` takes a plan path as a required argument, and loads a resumed run's state from the plan's folder. On a fresh clone neither file exists. | `cli/src/commands/workflow/index.ts:693,718-720,746,805-813` |
| F25 | What an agent step is given. The runner passes the prompt, an addition to the system prompt, the model, turn and budget limits, allowed tools, MCP servers, plugin directories, a settings file and the permission mode. The harness then loads the project's own settings, skills and instruction file by itself. No hash of the resolved workflow exists; the resolver keeps the inheritance chain. The eval runner reads a plugin directory's commit, and returns the directory's path with it. | `sdk/js/src/executors/providers/claude-agent.ts:200-236`; `sdk/js/src/workflow/resolver.ts:279-283`; `sdk/js/src/evals/workspace.ts:247-253` |
| F26 | The runs folder can be configured: `faber.runs.path`, with the default `.fractary/faber/runs`. A second definition holds the default as a constant, and the ignore entry names the default path. | `sdk/js/src/config.ts:721-725,920-925`; `sdk/js/src/defaults.ts:17`; `sdk/js/src/paths.ts:26` |

## Part 1 — The run record as a contract

### 1.1 Principles

1. **Code writes the record.** A line counts as a fact only if the runner wrote it. What a step says about itself is a note.
2. **The record is the interface.** A viewer, CI reports and any outside collector read the same files through the same schema. None depends on another.
3. **What can hold a secret stays out of git.** History is permanent, and every clone and fork carries a copy.
4. **Every fact names where it came from:** its source, its writer and, when read from git, its commit.
5. **Nothing is kept on one machine only.** A run may be made on a machine that is deleted when the run ends. A working tree holds a working copy. The summary reaches the code host at every save point, and detail reaches storage the project names (decision 1).

### 1.2 Files and versions

| File | Holds | Written by | In git | Today |
|---|---|---|---|---|
| `plan.json` | The resolved workflow as run, the work item, versions | `workflow-plan` | Yes | Exists; lacks fields the executor reads (F9) |
| `state-<run-suffix>.json` | Status of the run, its phases and steps; cost, tokens, approvals, recoveries | The runner | Yes | Exists (F1) |
| `<run-suffix>/events.jsonl` | The event log, one `FaberEvent` per line | The runner | Yes | New writer. The path and line form are the Event Gateway's consolidated file (F3) |
| `<run-suffix>/events/NNN-<type>.json` | Events and notes an agent session wrote | Plugin runs | As found | Read only from H1 on |
| `<run-suffix>/verdicts.json` | Per-criterion verdicts, and the facts of each evidence file | The runner | Yes | Later, after C3 and D1 |
| `<run-suffix>/detail/` | Transcripts, command output, evidence output, step notes | The runner | Never | New (§1.4) |
| `refs/faber/runs/<run-id>` | The summary files above, one commit per save point | The runner | A ref of its own | New (§1.7) |

- **Version and writer.** State and the first event carry `record_version: 1` and `writer` (name and version). A minor version adds fields. A major one changes meaning; the reader then shows what it can and says so. A record without `record_version` is version 0: what FABER wrote before H1.1. The reader also normalizes the older shapes (F16). It counts what it cannot read and never drops a record silently.
- **Proposed: the writer's value.** `writer.name` is `runner` for what the runner writes, as `source: "runner"` marks its event lines (§1.3), and `writer.version` is the SDK's version. A plugin run that keeps writing its own files names itself `session`.
- **Schemas.** Plan: `cli/schemas/plan.schema.json`, extended by H1.4. State: generated from the SDK's `RunState` type; it replaces `plugins/faber/config/state.schema.json`. Event: from the gateway's `FaberEvent`. The plugin's second plan schema is retired (F6).
- **Fixtures.** Sample records of every shape, one of them with hostile content, live beside the schemas. `faber` tests its writer against them. A viewer tests its pages against them.
- **Two places until H1.6.** Until the reader arrives, this repository holds the schema of what the runner writes, and the reader holds what it accepts. H1.6 makes them one definition. Proposed: H1.1 keeps its schemas and fixtures in one folder of their own, `records/` at the repository root, so that the package is built around them in one step.

### 1.3 Events

- **Adopted, not invented.** The envelope and type names are the Event Gateway's (F3): `event_id`, `type`, `timestamp`, `run_id`, `phase`, `step`, `status`, `source`, `duration_ms`, `metadata`, `error`.
- **Written by code** at the executor's existing transition points: the callbacks in `WorkflowExecuteOptions` and the `RunStateStore` calls beside them (`sdk/js/src/executors/workflow-executor.ts:67-135`). The CLI, the eval runner and any library caller get the same log.
- **`source: "runner"`** marks a line written by code. Only such lines count as facts.
- **`event_id`** counts from 1 within a run and continues across resumes. A follower keeps the last ID it read.
- **No content.** IDs, statuses, numbers and reasons written by code. Never model output, command output, a prompt or work-item text.

| Transition | Type | Carries |
|---|---|---|
| Run starts or resumes | `workflow_start`, `workflow_resumed` | Record version; FABER SDK and CLI versions; each plugin loaded, with name, version and commit; workflow ID, inheritance chain and hash of the resolved workflow |
| Phase starts, ends or is skipped | `phase_start`, `phase_complete` or `phase_error`, `phase_skip` | Phase |
| Step attempt starts | `step_start` | Role, kind (agent or shell), harness, provider, model, attempt, session ID when the provider gives one. What the step was given: its skill or command by name and hash, and the context files it loaded by path and hash |
| Step attempt ends | `step_complete` or `step_error` | Result; how it was decided (exit code, valid response block, no block, invalid block, executor error); duration, cost, tokens |
| Step runs again | `step_retry` | Attempt, reason, the failure handler and its cost |
| Approval is asked for, then given | `approval_request`, `approval_granted` | Step; the reason FABER built; time; the operating-system user who ran the command. That name is a label, not proof |
| Run ends | `workflow_complete` or `workflow_error` | Status and totals |

- **State gains the same facts.** Each step in the state file gains `role`, `kind`, `harness`, `provider`, `model` and `session_id`, and what it was given, as the `step_start` event names it. If FABER adds model tiers, the tier is saved beside the model.
- **Notes.** The MCP tool `fractary_faber_event_emit` stays, for notes a step wants to leave. From H1 it writes them to `detail/notes/`, with a `source` other than `runner`. A note never decides a status.
- **Proposed: the fields the table does not name.** The gateway's envelope also has `user`, `message` and `artifacts` (F23). Runner lines leave `message` and `artifacts` out, since both invite text. `user` appears only on `approval_granted`, and only while the project lets the approver's name into the summary (§7). Reasons and numbers go in `metadata`. `error` carries a code and a message that code wrote, never a stack.
- **Proposed: a type for warnings.** §1.4 and §1.7 record warnings, and the gateway's list has no type for one (F23). `warning` is added to the list in the pull request that first needs it. It carries a code and numbers, as every runner line does.
- **What the runner cannot name.** The runner records what it passes to a step and what it can resolve by code. A harness loads more by itself (F25). What the runner cannot name is recorded as not known, never as none. A plugin is named by name, version and commit, and never by a directory path, which can hold a user's name.

### 1.4 Committed summary, local detail

Why: a transcript or a command's output can hold a secret, and git history is permanent. Every clone and fork carries it, and removing it afterwards is costly and never certain.

- **No step output in committed files.** For a failed shell step, `error` is the exit code and the output goes to detail. For an agent step, the state file may keep the step's own `message`, at most the 500 characters its schema allows; its `errors` list goes to detail. Events never hold either (F8). F21 lists every path that must change. The runner cuts the message at that length itself, because a block that breaks the schema still decides the step's status (`sdk/js/src/executors/step-response.ts:26,111-119`).
- **Evidence splits the same way.** The facts of an evidence file (check, exit code, asset version, hash of the output) are committed with the verdicts. The output stays in detail.
- **Layout.** `detail/steps/<phase>.<step-id>.<attempt>/` holds `transcript.jsonl`, with every message of the session, and `output.txt` for a shell step. `detail/notes/` holds step notes.
- **Ignore rule.** The managed `fractary-faber` block ignores `faber/runs/**/detail/` and keeps ignoring `.active-run-id`. The block, the standard and the docs are brought into line (F13). A project may still ignore the whole runs folder; a reader then finds its runs in the working trees of this machine and in run refs (§1.6).
- **Fail closed.** Before the runner writes a detail file it asks git whether the path is ignored. If it is not, the runner writes no detail and records a warning event. A commit step stages everything (F14), so detail must never be stageable. The question is asked of the real path, so it holds for a runs folder that a project moved (F26).
- **Proposed: a folder that ignores itself.** The runner also writes a `.gitignore` that holds `*` into every `detail/` folder it creates. In a local test, `git add .` and `git add -A` then staged nothing from the folder with no other rule present (§10). The check above stays.
- **Archive.** At each stop the runner hands the run's detail to core's logs plugin, under the project's own storage and retention settings (core `cli/src/commands/logs/index.ts:623-629`). Without configured storage, detail stays where it is and is lost with the machine. The summary says which: each step attempt records whether its detail was archived and under which storage name, never an address. A machine that is deleted after its run needs storage configured, or a program outside FABER that saves the machine's files first.
- **The archive does not exist yet.** The command named above moves nothing (F19). Which code moves detail is open (§9, question 2). Until it is answered, the second part of H1.5 can land everything but its last acceptance line.

### 1.5 The reader, and what it needs from FABER

- **Package.** `@fractary/faber-records`. Its home is this repository, beside `sdk`, `cli` and `mcp`. It is first built outside this repository and arrives at H1.6 (decision 3). A package of its own is recommended over a place inside `@fractary/faber`, for three reasons. Reading JSON must not pull in the runner: `@fractary/faber` depends on `@fractary/core`, `jsonwebtoken`, `commander`, `js-yaml` and zod 3, and its agent steps need an SDK that needs zod 4 (`sdk/js/package.json:87-91`; `sdk/js/src/executors/providers/claude-agent.ts:38-48`). Schema, fixtures, writer types and reader change in one pull request, and `@fractary/faber` imports its record types from the package, so there is one definition. The record's version moves separately from the SDK's.
- **The schema is the contract.** The package is a convenience for JavaScript. A collector in another language reads the same files.
- **Limits.** No runtime dependency except git on the path, used read-only. No network. It never writes. It provides find (§1.6), read and normalize, merge copies, and derive.
- **Derived figures.** Per run: duration, cost, tokens, and time spent waiting for a person. Cost by phase, step, model and workflow. Cost of failed attempts and of failure handlers. Steps by how their result was decided. Per repository: runs completed, failed and interrupted, and cost per completed run. A cost the provider did not report is "not reported", never zero.
- **CLI.** `fractary-faber runs list`, `runs show <run-id>` and `runs events <run-id> --since <event-id> [--follow]`, each with `--json` in the contract's shape. They join the existing `runs` group (F10). `run-inspect` and the MCP run tools stay and use the same reader (F5, F10).
- **What FABER owes the reader.** A version and a writer in every record (§1.2). Event lines marked `runner` (§1.3). IDs in FABER's own forms (F22). One fixed layout for the tree of a save, and one fixed place for the liveness file (§1.7). Fixtures of every shape (H1.1).

### 1.6 Where the reader looks

| Source | How | Gives |
|---|---|---|
| The root's working tree | Files under `.fractary/faber/runs/` | The whole record, live |
| The repository's other worktrees | `git worktree list --porcelain`, then the same folder in each | The whole record, live, while the worktree exists |
| Run refs, `refs/faber/runs/*` | Tree and blob reads through git objects. No checkout and no fetch. The runner's saves write them here, and `fractary-faber runs fetch` brings them from the code host | The summary as of the run's last save point, on whatever machine the run was made |
| Branches, local and remote-tracking | The same reads | The committed summary, as of each branch's commit |
| Eval results, later | `evals/results/*/results.json` and the trial folders | Suites, trials, grades |

- **One run per run ID.** Copies are compared by last event ID, then by `updated_at`. The freshest is shown, every source is listed, and a committed copy that is behind is marked.
- **Cheap on many branches.** Refs whose runs tree has the same object ID are read once.
- **Checked IDs.** Run and plan IDs are checked against FABER's patterns before any is used in a path or a ref name, as the gateway does (`mcp/server/src/backends/local-files.ts:92-110,115-125`; F22). The plan's branch field is not trusted (F9); the branch is the one the copy was found on.

**When a fetch is enough.**

| The run was made | This machine shows | Condition |
|---|---|---|
| In this working tree, or another worktree of this repository here | The whole record, live | The worktree still exists |
| The same, after its worktree was removed | The summary, up to its last save point | The run's ref stays in the repository, which all its worktrees share |
| On another machine: another clone, CI, or a machine that was deleted since | The summary, up to the last save point that was pushed. Never the detail | A person ran `fractary-faber runs fetch`. A reader never fetches |
| The same, for a run without a ref: a plugin run before A7, or a project that turned saves off | The committed summary, up to the last commit that included the run's folder. The final status only if something committed after the end | That commit was pushed and a person fetched (F14, F15) |
| In CI, with a report of the run attached as an artifact | The whole summary of that run, in the artifact | — |
| In a project that ignores the runs folder | Every run that has a ref | Saves are on |

So nobody needs a collector to see a run, alone or in a team: the code host carries every run's summary to every machine, and a reader says how old each copy is. The code host does not carry detail, and it does not prove that a record was never rewritten (§7).

### 1.7 Save points, close-out and liveness

A run may be made on a machine that is created for it and deleted after it (decision 1). So the runner saves the summary off the machine as it goes, by code. The owner confirmed one git ref per run on 2026-12-31. The bullets below are the form that answer was given to. Lines marked Proposed were added in this file.

- **The run's ref.** Each run has a git ref of its own, `refs/faber/runs/<run-id>`. Its tree holds the summary files of §1.2 and nothing else. The runner writes it through git objects, so it touches no branch, no index and no working tree. The ref sits in the repository, so all its worktrees share it and it stays when a worktree is removed.
- **Save points.** The runner writes the ref at the end of every step and at every stop: completed, failed or waiting for approval. Each save is a commit on top of the previous one. Then the runner pushes the ref.
- **The code a save stands on.** A save names the head commit of the work at that moment and carries it along. One fetch of the ref then brings the record and that commit together, also when no branch on the code host has it. Changes that no commit holds are counted in the save as not saved. Saving them too is a later option.
- **Close-out.** The last save is the close-out. It depends on no agent step, no worktree and no machine.
- **Another machine.** `fractary-faber runs fetch` brings the run refs from the code host, and `runs fetch --list` names them without downloading. On a fresh clone, `workflow-execute --resume <run-id>` restores the run's files from its ref, checks that the work's commit is present, and continues at the next step.
- **One runner at a time.** The code host refuses a push that is not a fast-forward. A runner whose save is refused stops and says that another runner continued the run.
- **The setting.** `faber.runs.save` takes `local`, `push` or `required`, and a machine can set it through its environment. `local` writes the ref and never pushes. `push` records a warning event when a push fails, goes on, and tries again at the next save point. `required` starts no step until the last save is on the code host. It is the setting for a machine that will be deleted. Without a setting the runner saves locally and says at the start of every run, in one line, that the record stays on this machine. It never begins to push by itself.
- **What a save holds.** The summary only, so the rules of §1.4 hold: no step output, no prompt and no work-item text. It names no host.
- **A tension to settle.** The plan snapshot is part of the summary, and it holds the work item's title and each step's prompt (F20). They are in committed files today. The rule above is true of state and events. Whether the title stays in the snapshot is an open question (§9, question 3).
- **Liveness.** While it works, the runner refreshes a small local file with its host, process ID and time. The reader reports a run as `interrupted` when state says `in_progress` and no such runner is alive on this machine. For a copy made elsewhere, or read from a branch, it reports "as of" the last save or the commit and derives nothing. It never concludes that a run finished because its branch merged.

**Proposed details.** The reader and the writer must agree on each, so they are fixed in the pull request of H1.7 and written into the schema's notes.

| Detail | Proposed | Why |
|---|---|---|
| The tree of a save | The run's files under the paths they have in the plan's folder: `plan.json`, `state-<run-suffix>.json`, `<run-suffix>/events.jsonl`, later `<run-suffix>/verdicts.json`. A restore writes them back under the runs folder | One layout to read from a working tree and from a ref. Tested locally with a private index file (§10) |
| The save's parents | The previous save, and the work's head commit | The local tests: one fetch brought the record and the work together |
| Who a save names | A fixed identity that the runner sets for these commits, such as `FABER runner <runner@faber.invalid>`, as eval trials set one (`sdk/js/src/evals/workspace.ts:101-102`). The message holds the run ID and the last event ID | Without a configured identity git refuses the commit, or guesses one from the machine's user and host names. A save names no host and no person |
| Where the work's commit and the unsaved count are written | Two fields of the state file, set just before each save | The save then holds them, and so does every copy |
| `runs fetch` | Fetches without forcing | In a local test a forced fetch discarded a save that was not pushed yet, and a plain fetch refused to (§10) |
| The liveness file | In the repository's common git directory, under `faber/runs/<run-id>.alive` | No commit step can stage it, and every worktree of the repository on the machine sees it |
| The environment's name for the setting | `FABER_RUNS_SAVE` | A machine sets it without a config file |
| A resume from a ref | `--resume <run-id>` finds the plan's path from the run ID when no plan file is in the working tree (F24) | The plan path is a required argument today |

### 1.8 Sinks

- **Follow.** Any program can follow a run with `runs events --since <event-id> --follow`, or read the files. It needs nothing from FABER but the contract.
- **Push.** A later, optional FABER feature. Its rules when it is built: off by default; summary records only; a sink's failure never changes a run's result; credentials come from the environment, never from the config file.
- **One list.** The config key `faber.runs.sinks` names every sink of a project, pushed to or following. It sits beside `faber.runs.path` (F26). A viewer may show each sink's name and kind. It shows no address and no credential, sends nothing and installs nothing.

### 1.9 Milestones in `fractary/faber`

Sizes as in the hardening plan: **S** ≤ 1 day, **M** 2–4 days, **L** 1–2 weeks.

| ID | Change | Acceptance | Size |
|---|---|---|---|
| H1.1 | Record contract: `record_version`, `writer`, schemas for plan, state and event, fixtures for every shape on disk | CI validates what the runner writes against the schemas; one fixture holds hostile content | M |
| H1.2 | Event log written by code to `events.jsonl` | Every transition of a CLI run and of an eval trial has one line with `source: runner`; a resumed run continues the IDs; no line holds step output | M |
| H1.3 | Step and run facts: role, kind, harness, provider, model, session ID, who approved, FABER and plugin versions, workflow hash, and what each step was given | `runs show --json` names the model, the pack version, the skill or command and the context files behind every step | M |
| H1.4 | The plan carries what the executor reads, the real CLI version and the real branch (F9) | A plan made by `workflow-plan` from a workflow with `autonomy.require_approval_for` stops before that step with exit code 3 | S |
| H1.5 | Local detail: a transcript per step attempt (the transcript part of S4), command output, notes; no step output in committed files | Every agent step has a transcript; `git add .` in the run's root never stages a detail file, also when the ignore rule is missing; a failed shell step's output is absent from the state file; with storage configured, a run's detail can be read after its machine is deleted | M |
| H1.6 | Reader package, moved in from the repository where it is first built (decision 3); `runs list`, `runs show`, `runs events` | With runs in two worktrees and on one remote-tracking branch, `runs list --json` returns each run once with its sources; unreadable records are counted | M |
| H1.7 | Save points, close-out and liveness (§1.7): the run's ref, `runs fetch`, resume on another machine | A first test proves that the code host in use accepts, keeps and returns a ref outside branches and tags. After a run ends and its worktree is removed, `runs show` still gives its final status. After a run ends and its machine is deleted, a fresh clone on another machine gives its final status after `runs fetch`. A run stopped after step 3 on one machine continues at step 4 on another. A second runner on the same run is refused. A killed run is listed as interrupted | L |
| H1.8 | Sink list in config | `runs events --follow` delivers every event once, in order; a listed sink appears in `runs list --json` by name and kind | S |

**What is built (2027-01-01).** Five milestones are on `main`, in the order of §11.2, H1.5 with both its parts. No version was changed and nothing was published.

| ID | State | Pull request | Notes |
|---|---|---|---|
| H1.4 | Built | #287 | Closes F9. #288 restored the line endings of one file after it |
| H1.5 | Built | #289, #296, #298 | #289 closes F8 and F21, and corrects the documents of F13 that are in this repository. #296 adds a transcript for every agent step and the archive. Question 2 of §9 is answered with (a): the runner writes detail through core's file storage, to the `file.handlers` entry that `faber.runs.detail_archive` names, and not through core's logs plugin as §1.4 words it. Nothing is deleted for retention, and the key check of §2.4 (question 7) is not in it. `records/README.md` lists the layout, the fields, the codes and the reasons. #298 adds step notes (§1.3) for runs that the runner records: the MCP tool writes `detail/notes/` when the run's log holds runner lines and no session took the run over. For every other run it still writes `events/`, because the plugin's verifier reads `events/` for what sessions write through the tool; plugin runs get notes once they go through the runner |
| H1.1 | Built | #290 | Schemas and fixtures are in `records/`. The state schema is generated from the SDK's `RunRecord` type. The plugin's state schema is a copy of it, and the plugin's second plan schema is deleted (F6) |
| H1.2 | Built | #291 | `records/README.md` lists the types, fields and codes of a runner line |
| H1.3 | Built | #295 | `records/README.md` lists every fact and its form. Question 8 of §9 is answered: the approver's name is in the record unless `faber.runs.approver_name` is `false`. The basis of a cost (question 6) is not in it. What a session reports that it loaded is on the attempt's end line, as `loaded`. The skill a step used is not named when its prompt is prose; that needs the transcripts of H1.5's second part. `runs show` is H1.6, so the acceptance was checked in the state file and the event log |
| H1.6 | Not started | | Waits for the reader package |
| H1.7 | The first test is done, and the writer's half is built. The reader's half waits for H1.6 | #297, #299, #300 | `scripts/run-ref-host-test.sh` was run against a private throwaway repository on GitHub (§10). A ref under `refs/faber/runs/` was accepted, listed, fetched with the work commit that no branch holds, and refused when a push was not a fast-forward. Not tested: branch protection and rulesets, which the account's plan does not offer on a private repository. #299 builds the run's ref, the save points, the setting, the push, one runner at a time and the liveness file, with the proposed details of §1.7 as they are written. It adds what §1.7 leaves open: the state fields `work.commit` and `work.unsaved`, the remote `origin`, the `error_code` of a run that another runner took or that `required` stopped, and a start that is refused before the record is touched when another runner has the run. `records/README.md` lists the form of a save, the codes and the reasons. The script of #297 wrote its save under the runs folder's full path; #299 corrects it to the proposed layout, and it passed again. #300 builds `runs fetch`, `runs fetch --list`, and a resume that restores a run from its ref without a plan path (F24). It adds what §1.7 leaves open: a resume never fetches by itself; a record is restored without being asked only when it is provable that nothing is lost and no finished step runs again, and otherwise with the new option `--restore`, which keeps what it replaces in the run's local detail and names the steps that run again; and the checkout must contain the work's commit, where §1.7 asks only that the commit is present. Nothing about a restore is in the record. With the built command and the throwaway repository, a run that stopped on one clone went on and completed on a fresh one. Not checked yet: the acceptance lines that name `runs show`, and a killed run listed as interrupted, which are the reader's |
| H1.8 | Not started | | |

- **Two pull requests followed H1.2.** #292 added a CI job for `mcp/server`. #293 refuses a new run, and a new plan, when the ID of a step or of the workflow is not in the form that `plugins/faber/config/workflow.schema.json` asks for, so that free text cannot reach the record through an ID.
- **Built from details of question 9 (§9),** each as this file proposes it: the `.gitignore` inside `detail/` (#289), the writer's value and the `records/` folder (#290), the fields runner lines leave out and the `warning` type (#291), and the first of the two parts of H1.5. Each is named at the top of its pull request and is still the owner's to change.
- **The rest of this file is as written on 2026-12-31.** The findings and Part 1 describe the code before these pull requests, and the line numbers in the table below have moved. Each pull request lists what it built, the names it chose and what it left alone.

**Where each milestone met the code on 2026-12-31.**

| ID | Code |
|---|---|
| H1.1 | The `RunState` type and the store that writes it (`sdk/js/src/state/run-state.ts:68-97,207-249,553-559`); `cli/schemas/plan.schema.json`; the two plugin schemas of F6 |
| H1.2 | The store's transitions, from `begin` to `finish` (`sdk/js/src/state/run-state.ts:339-527`), and the executor's callbacks (`sdk/js/src/executors/workflow-executor.ts:67-135`). The eval runner copies a trial's state beside the results and would copy its events too (`sdk/js/src/evals/runner.ts:67-76`) |
| H1.3 | Where a step's runtime is resolved (`sdk/js/src/executors/workflow-executor.ts:660-691`); the result's metadata (`sdk/js/src/executors/types.ts:120-142`); the session's messages (`sdk/js/src/executors/providers/claude-agent.ts:200-272`); the approval (`sdk/js/src/state/run-state.ts:363-383`; `cli/src/commands/workflow/index.ts:699,817-825`); F25 |
| H1.4 | Where the plan is built (`cli/src/lib/anthropic-client.ts:180-243`) and read (`cli/src/commands/workflow/index.ts:846-856`); the gate (`sdk/js/src/executors/workflow-executor.ts:738-757`); the exit code (`cli/src/commands/workflow/index.ts:688,979-982`) |
| H1.5 | The paths of F21; the ignore entry and the documents of F13; the session loop (`sdk/js/src/executors/providers/claude-agent.ts:200-272`) |
| H1.6 | The `runs` group (`cli/src/commands/runs.ts`); `run-inspect` (`cli/src/commands/workflow/index.ts:40-161`); the MCP run tools (`mcp/server/src/tools/events.ts:115,151`) |
| H1.7 | `workflow-execute` (`cli/src/commands/workflow/index.ts:690-990`); the store's save (`sdk/js/src/state/run-state.ts:553-559`); git called as a child process, as eval trials do (`sdk/js/src/evals/workspace.ts:97-104`) |
| H1.8 | The config's `runs` section (`sdk/js/src/config.ts:721-725`) |

## Part 2 — Proposed, not decided

Nothing in this part is built until the owner says yes to it (§9). It is written down so that the contract of Part 1 does not close the door on it.

### 2.1 Cancel

- **Today** nothing cancels a run, and the SDK's run status has no cancelled value (F10). The gateway's lists already hold `workflow_cancelled` and `cancelled` (F23).
- **Proposed.** A status `cancelled`, and a command `fractary-faber runs cancel <run-id>`. With a live runner on this machine, the command asks that runner to stop. The runner ends the step's session, records the step as not finished with the reason `cancelled`, writes `workflow_cancelled`, makes its last save and exits with a code of its own. With no live runner, the command writes the status and the event itself and saves.
- **Limits.** A run whose runner works on another machine cannot be cancelled from here, and the command says so. A cancelled run is not resumed. The plan is run again as a new run.
- **Why it belongs here.** A viewer's cancel button and an outside system's cancel both need it. Neither may add a second way to stop a run.

### 2.2 Four commands toward an outside system

Proposed: an outside system needs four commands from FABER and nothing else. No import of FABER's code, no database, no port.

| Need | Command | State |
|---|---|---|
| Start | `workflow-plan`, then `workflow-execute <plan>`. A resume and an approval are the same command with `--resume` and `--approve` | Exists |
| Status | `runs show <run-id> --json` | H1.6 |
| Events since a cursor | `runs events <run-id> --since <event-id> [--follow] --json` | H1.6 |
| Cancel | `runs cancel <run-id>` | §2.1 |

- **What the system may rely on:** the JSON shapes of the schema, the event IDs as a cursor, and the exit codes. Today 0 means completed, 1 failed and 3 waiting for approval (`cli/src/commands/workflow/index.ts:688,976-982`).
- **What it may not rely on:** a file's place on disk, the wording of a console line, or any text inside a record as an instruction.
- **Proposed with it: a start whose inputs the caller fixes.** Today `workflow-plan` fetches the work item from the code host by its number, and takes the workflow from a label on the issue unless `--workflow` names one (`cli/src/commands/plan/index.ts:73,156`). An outside system may already have shown the work item to a person, and may have its own rule for which workflow runs. It then needs the run to work from exactly that text, and a label to choose nothing. Proposed: `workflow-plan` can take the work item from a file, and when the caller names the workflow, no label is read.

### 2.3 The basis of every cost

- **Today** FABER saves the figure that a session's result reports, when it reports one, and does not say what kind of figure it is (`sdk/js/src/executors/providers/claude-agent.ts:247-248`; `sdk/js/src/state/run-state.ts:41-42`).
- **Proposed.** Every cost carries its basis: `billed` by the provider, `estimated` from a price table, or `notional`, a price for use under a subscription. A cost that nobody reported stays "not reported". It joins H1.3.
- **Costs by day and by work item** are figures the reader derives. They need nothing new: state has the times and the work item's ID.

### 2.4 A check for keys before detail leaves the machine

- **Proposed.** Before detail is archived, the runner looks in each file for the values of the keys the run itself could read. A hit keeps that file on the machine. The summary says that a file was kept back and why, and never which key or where. It joins H1.5.
- **What it is not.** It finds only values it was given. It is no proof that a file is clean, and it replaces none of the rules of §1.4.

## Part 3 — What comes after

Two later subjects are specified in `docs/specs/learning-over-time.md`: what agents learn from one run to the next, and trials that keep a change to a skill, an agent's definition or a workflow only when it is proven. Neither is part of a run's record.

The record must already carry one thing for both: what each step was given, by name and hash (§1.3, H1.3). With it, a later reader can tell which version of a skill, a command or a context file stood behind which result.

## 6. Sequencing

```
H1.4 ─► H1.5 first part ─► H1.1 ─► H1.2 ─► H1.3 ─┬─► H1.5 second part (with S4) ─► H1.7, the writer's half ─┐
                                                  └─► H1.6, when the reader is ready ─────────────────────────┴─► H1.7, the reader's half ─► H1.8
A7 (hardening plan) turns self-reported runs into runner-written ones.
C3 and D1 (hardening plan) bring verdicts.json.
```

- **First the two defects.** F9: approval gates that do not reach the executor. F8: step output in committed files. Each is its own pull request.
- **H1.5 in two parts.** The first part moves output from the state file to local detail: the ignore rule, the fail-closed check, `output.txt` for shell steps and the `errors` list for agent steps. Without the detail file a failed step's output would be lost, so both belong in one pull request. The second part adds transcripts, notes and the archive.
- **H1.7 in two halves.** The writer's half is the ref, the save points, the push, the restore on a resume, the liveness file and `runs fetch`. It needs no reader. The acceptance lines that name `runs show` are checked once H1.6 has landed. This split is a reading of the milestone, not a decision.
- **Where runs are made on machines that are deleted,** the writer's half of H1.7 moves forward. It needs nothing after H1.1.
- **H1.6 waits for the reader,** which is built outside this repository (decision 3). H1.8 needs its `runs events`.

## 7. Risks and trade-offs

| Risk | Mitigation |
|---|---|
| A secret reaches git through a committed record (F8, F21) | No step output in committed files; the fail-closed ignore check; a report leaves detail out unless asked |
| Another machine sees a finished run as in progress (F15) | The run's ref is pushed at every step end and at every stop (H1.7); the reader shows "as of" for every copy and marks copies that are behind |
| The end of a run or its detail is lost with a worktree, or with a machine that is deleted. Git removes a worktree's ignored files without asking (local test, §10) | The run's ref, which every worktree shares and the code host keeps (H1.7); `required` saves on machines that are deleted; detail archived at each stop, and each step says whether it was (§1.4) |
| Detail cannot be archived, because no archive moves a file today (F19) | Open question 2. Until then every step attempt says that its detail was not archived |
| The code host refuses a ref outside branches and tags, or the machine's token may not push one | The first test of H1.7. GitHub's API documentation accepts a reference name that starts with `refs` and has two slashes, and lists what is outside heads and tags (§10). If a code host refuses: one branch per run under `faber/runs/`, at the cost of a long branch list |
| A run's ref is rewritten or deleted. Branch protection is made for branches and tags (to confirm in H1.7), and an agent on the machine can push as the runner can | The record is evidence for people and never the input of a gate. A gate takes results from a machine that no agent controls. A copy that nobody can rewrite needs an outside collector |
| Records pushed to a public repository are public: costs, models, branch names, the work item's title (F20), and the name of the operating-system user who approved | Pushing is a setting the project makes and never begins by itself (§1.7). A setting leaves the approver's name out of the summary. Open question 3 covers the title |
| Thousands of run refs weigh on the repository | With git's current protocol a fetch asks the code host only for the names it wants, so an ordinary fetch does not list run refs. Finished runs can later be folded into one ref per month |
| Two writers and older shapes (F4, F16) | `writer` and `record_version`; the reader normalizes and counts what it cannot read; A7 removes the second writer |
| The contract moves while H1 lands, and the schema has two places until H1.6 (§1.2) | Versioned records; fixtures shared by writer and reader; a reader pins the version it reads |
| A save takes a name or a host from the machine | A fixed identity for save commits, and no path of the machine in any record (§1.3, §1.7) |

## 8. Success metrics

| Metric | Target |
|---|---|
| Committed record files that hold step output | 0 |
| Records of version 1 that the reader cannot read | 0 |
| Runs shown as in progress with no live runner | 0 |
| Runs whose final status is lost when a worktree is removed or a machine is deleted | 0 |

## 9. Open questions for the owner

1. **The runs folder on work branches.** Whether it stays committed there once the ref exists. Recommended: as today until H1.7 is proven and A7 has landed, then ignored, because a branch copy is always behind.
2. **How detail reaches storage (F19).** (a) The runner writes detail through core's file storage, to a source the project names. (b) Core's logs archive learns to move files, and the runner calls it. (c) The gateway's own archive, which knows S3 only. Recommended: (a) for the write, with the retention settings of core's logs plugin read where they exist. It is code that exists, it covers five kinds of storage, and `@fractary/core` is a dependency already. (b) needs a change in `core` first.
3. **The work item's title in the plan snapshot (F20).** Keep it, as today, or keep only the number and the URL. Recommended: keep it until a project pushes records to a repository that is more public than its tracker. Every reader treats it as untrusted text.
4. **Cancel (§2.1).** Yes or no, and whether a cancelled run may ever be resumed.
5. **Four commands as the whole contract toward an outside system (§2.2),** and with them a start that takes the work item from a file.
6. **The basis of every cost (§2.3).**
7. **The key check before detail leaves the machine (§2.4).**
8. **The approver's name.** In the summary unless a setting takes it out, or out unless a setting puts it in. Recommended: in, because pushing is itself a choice the project makes.
9. **The details this file proposes in Part 1.** The writer's value and the `records/` folder (§1.2). The fields runner lines leave out, and the `warning` type (§1.3). The `.gitignore` inside `detail/` (§1.4). The table of §1.7. The two parts of H1.5 and the two halves of H1.7 (§6). Each can be accepted or changed in review of the pull request that first needs it.

## 10. Sources

| Source | Version |
|---|---|
| `fractary/faber` | `64dfd4c` (2026-12-24). Every file and line cited was read again at this commit for this file |
| `fractary/core` | `aecc00d` (2026-09-14) |
| Harness hardening plan | `docs/specs/harness-hardening-plan.md` (2026-10-06) |
| The run viewer's spec | 2026-12-31, in a repository of its own. Part 1 of it and this file say the same about what FABER writes. Where this file adds something, it is marked Proposed |
| GitHub's REST documentation, Git references | Read 2026-12-31. Of a reference name: "If it doesn't start with 'refs' and have at least two slashes, it will be rejected." Of a listing: "Anything in the namespace is returned, not just heads and tags." No push to a code host was made for this spec |
| A first test on local repositories | git 2.43.0, 2026-12-31, over git's own transport, with no code host. A save through git objects left the branch, index and working tree untouched. A ref under `refs/faber/runs/` was pushed, and it survived the removal of a worktree. A plain clone did not bring it, a listing named it, and a fetch that asked for it brought the record together with a work commit that no branch held. A second writer's push to the same ref was refused |
| A second test on local repositories | The same git, the same day, for this file. A run ID in FABER's form passed git's check of ref names. A save whose tree has a folder, written through a private index file, left status, index, head and branch as they were, and held no detail. On a fresh clone the files were restored from the fetched ref. With the ignore rule of §1.4, git reported a detail file as ignored and the state file as not. A `.gitignore` holding `*` inside the detail folder kept `git add .` and `git add -A` from staging anything in it. Removing a worktree deleted its ignored files without asking. A plain fetch refused to move a local run ref that was ahead, and a forced fetch discarded the save that was not pushed. A commit with no identity configured was refused, and one with a fixed identity from the environment carried only that identity. That git can guess an identity from the machine is its documented behaviour and was not seen in the test |
| A test on a code host | `scripts/run-ref-host-test.sh`, 2027-01-01, against a private throwaway repository on GitHub: over HTTPS with a user's token (git 2.43.0), over HTTPS with the token a workflow is given (git 2.56.1) and over SSH. Every check passed in each. A run ref was accepted, named by a listing and by the REST API's `git/matching-refs`, and listed neither as a branch nor as a tag. A plain clone brought neither the ref nor the work commit; a fetch that asked for run refs brought both. A second save on top was accepted, a push that was not a fast-forward was refused, and a plain fetch did not replace a save that was not pushed. A push of a run ref started no workflow. A workflow's token with read access only could not push. Branch protection and rulesets were not tested: the account's plan does not offer them on a private repository |
| Observations | A maintainer's machine, 2026-12-31: run folders of projects that use FABER. Field names and patterns only |
| Not run | No FABER code, no test suite and no command of the CLI. F9 in particular is read in code. Its first test is part of H1.4 |

## 11. Build brief

This section is for the person or the session that builds from this spec. It adds no decision.

### 11.1 Before any session starts

| Needed | Who | State on 2026-12-31 |
|---|---|---|
| The four answers of §2 | The owner | Given on 2026-12-31 |
| This file read | The owner | Not yet. Its status is `proposed`. A session builds what is decided or designed, and stops where it would have to rely on a line marked Proposed |
| Question 2 of §9, how detail reaches storage | The owner | Needed before the second part of H1.5, not before |
| A repository on the code host for the first test of H1.7, and the kind of token a machine will push with | The owner | Needed before H1.7 |
| The reader package | Built outside this repository | Needed for H1.6 |

### 11.2 The order of work

| Step | Milestone | Pull request |
|---|---|---|
| 1 | H1.4 | One. It starts with a test that shows F9 |
| 2 | H1.5, first part: output leaves the state file and goes to local detail | One. It starts with a test that shows F8 |
| 3 | H1.1 | One |
| 4 | H1.2 | One |
| 5 | H1.3 | One |
| 6 | H1.5, second part: transcripts, notes, the archive | One, after question 2 |
| 7 | H1.7. It begins with a real test that the code host accepts, keeps and returns a ref outside branches and tags | The test first, with its results written into the pull request. Then the writer's half |
| 8 | H1.6, then the reader's half of H1.7 | One, when the reader is ready |
| 9 | H1.8 | One |

- **Steps 1 to 6 are built** (§1.9, "What is built"). Of step 7, H1.7, the real test is done and the writer's half is built. Step 8 is next, when the reader is ready.
- **One branch and one pull request per milestone,** in this repository's conventions: a feature branch from `main`, Conventional Commits, one concern per pull request (`CONTRIBUTING.md`).
- **The real test of H1.7** pushes a ref under `refs/faber/runs/` to a throwaway repository on the code host, lists it, fetches it into a fresh clone, tries a push that is not a fast-forward, and tries the push with the kind of token a machine will have. It also notes whether branch protection or a ruleset touched the ref. The test ref is deleted afterwards.
- **Before H1.2 exists,** a warning has no event to go to. It goes to the caller through the executor's warning callback (`sdk/js/src/executors/workflow-executor.ts:134-135`).

### 11.3 The first session

- **In:** H1.4 as one pull request. Then the first part of H1.5 as a second one: every path of F21, the ignore entry, the fail-closed check, `output.txt` for a shell step, and the `errors` list of an agent step in detail.
- **Out:** any change outside this repository; the reader package; events; run refs; transcripts and the archive; a version bump or a published package; anything in Part 2.
- **Done when:** a plan made by `workflow-plan` from a workflow with `autonomy.require_approval_for` stops before that step with exit code 3; the plan records the CLI's real version and the branch that `workflow-plan` created; a failed shell step's output is absent from the state file, at step and at run level; `git add .` in the run's root never stages a detail file, also when the ignore rule is missing.
- **State on 2027-01-01:** done (#287, #289). The same session went on to H1.1 and H1.2, as §11.6 asks (§1.9, "What is built").

### 11.4 Technical choices

- **As the repository is:** TypeScript, Node 18 or later, npm workspaces (`sdk/js`, `cli`, `mcp/server`), `tsc` and ESLint. Tests run on jest in `sdk/js` and `cli`, and on vitest in `mcp/server`. CI runs lint, typecheck, tests and build.
- **Git is a child process,** as in the eval workspace. No git library is added.
- **The event writer sits beside the state store,** so every caller of the executor gets the same log (§1.3).
- **No new runtime dependency** without its reason in the pull request.

### 11.5 Fixtures and real records

- **Fixtures are written by hand** from the shapes FABER writes: the current one (`sdk/js/src/state/run-state.ts`) and the older ones of F16. One holds hostile content.
- **No real run record enters the repository,** whole or in part. A real record can hold a step's output (F8) and the names of private projects.
- **Tests make their repositories in a temporary folder,** with a local remote, as eval trials do. Only the first test of H1.7 touches a code host, and it is not part of CI.

### 11.6 The first message to a session

> Read `docs/specs/run-records-and-save-points.md`, section 11 first. Build H1.4, then the first part of H1.5, each as its own pull request, as §11.3 scopes them. Then H1.1 and H1.2. Where §9 still asks the owner something, or you would have to rely on a line marked Proposed, stop and ask. Show the plan before writing code.
