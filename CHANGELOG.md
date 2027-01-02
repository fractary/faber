# Changelog

All notable changes to the FABER project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Version Bumps

| Component | Version | Change |
|-----------|---------|--------|
| faber plugin | 5.3.1 | Patch |
| Marketplace | 5.3.1 | Patch |

### Added

- **A run can go on on another machine** (the second part of H1.7 of `docs/specs/run-records-and-save-points.md`). `records/README.md` has the rules, the status words and the reasons of a refusal
  - **The new command `runs fetch`** brings the saves of runs from `origin`, all or those that are named, and says of each what became of it. It never replaces a save that is here, and touches no branch, tag or file. `runs fetch --list` names the runs that the remote has without a download. A run that cannot be downloaded is `not_fetched`, and the others are tried one by one, until three in a row have failed. `--timeout <seconds>` sets how long all of it may take (default 120)
  - **`workflow-execute --resume <run-id>` needs no plan path.** When the run's record is not in the working tree, the command writes the plan, the state file and the event log from its last save, and the run goes on at the next step. An older record is restored too, when git holds what is overwritten, in the last 1,000 saves or in the commit that is checked out, and no step that the runner or a session finished runs again. A record that changes in the meantime is not overwritten. Before, every older record was refused, and the others still are. The checkout must contain the commit that the work stood on, and nothing is checked out or fetched by the command
  - **The new option `--restore`** replaces a record here that does not go on from the run's last save, or that another runner overtook, with that save. What it replaces is always kept in the run's `detail/replaced/` folder, and it is refused when that cannot be done. It names the steps that only the record here had as completed: they run again when the run gets to them. Of a run that is complete it restores the record and runs no step. It does not replace a record that goes on from its last save, nor a complete one with a save that is not complete
  - **A record is restored only where the run is.** A plan path that is given decides the place. It is refused when neither a plan nor the run's record is there, unless it is the place for this run in a project's runs folder, inside a work tree of this repository. Without one, nothing is restored while another worktree of the repository has a record of the run, and the command names the path in each
  - **A state file is older than the save only when its clock is behind and it lacks a step that is completed there.** Before, the clock alone decided. A record in which a session ran steps again goes on
  - **A resume warns of steps that only the event log has as completed.** The state file decides, so they run again. The warning names them before the first step, and changes neither the record nor the exit code
  - A state file that is a link, or no plain file, is refused (`record_not_readable`). Before, a link was followed
  - `workflow-execute` refuses a plan with a step that has no prompt, or no list of steps, before the run has a record
  - A refused restore writes nothing, exits with code 1 and says why. The sentences of a refused start name the new commands. The hints "To resume" and "To approve and continue" have no plan path when the run ID leads to the plan
  - `workflow-execute` refuses a `--harness`, a `--phase` and a `--step` that it does not know, before a run starts. Before, an unknown harness ran as `claude-code`, and an unknown phase or step ran nothing
  - JS SDK: `fetchRuns`, `listRemoteRuns` and `restoreRun`, with `RunFetchError`. `RunNotStartedError` has the new reasons `no_record`, `save_not_usable`, `plan_differs`, `work_not_here`, `not_written`, `record_not_readable`, `record_elsewhere` and `record_complete`. `RunDetail` has `keepReplaced`. `RUN_PHASES`, `resumeCommand`, `findPlanFault` and `isRunPlace` are new too
- **The record of a run outlasts its working tree, and can outlast its machine** (the first part of H1.7 of `docs/specs/run-records-and-save-points.md`). `records/README.md` has the form of a save, the new fields, codes and reasons
  - At the end of every step attempt and at every stop, `workflow-execute` commits the run's plan, state file and event log to a git ref of the run's own, `refs/faber/runs/{run_id}`. It touches no branch, no index and no working tree, and never holds the run's local detail. The ref also carries the head commit of the work
  - **The new setting `faber.runs.save`**, or `FABER_RUNS_SAVE` in the environment, is `local`, `push` or `required`. `push` pushes the ref to `origin` after each save, never by force, and goes on with a warning when that fails. `required` starts no step until the last save is on the code host, for a machine that will be deleted. Any other value is refused before the run starts. **Nothing is pushed unless the setting asks for it.** Without it, the command says at the start of every run that the record stays on the machine
  - **One runner at a time**: a run does not start while another runner works on it on the same machine, nor from a copy of its record that the newest save, here or on `origin`, does not belong to. Other line breaks in the log do not count. One that is older than its last save, for example after `git stash -u`, is not started from either (the second part restores it). Then no step runs, the record stays as it is, and the command exits with code 1. When another runner saves the run later, this one stops, and its state says `failed` with the new `error_code` `other_runner`. Such a copy is not resumed without `--restore`. A run that `required` stopped has `save_required`
  - The saves go on when a step removes the worktree, and the run's log is then written again as a whole
  - The runner does not ask for a password on the terminal. A credential helper or an askpass program that is set is used, and a prompt that nobody answers ends at the time limit
  - When the config cannot be read, the run goes on, its record stays on the machine, and the log has the new warning `save_setting_not_read`. A linked worktree without a config uses that of the same project in the main checkout
  - The state file has the new `work`: the head commit, and how many changed paths no commit holds. Those changes are not saved
  - What goes wrong with a save never fails a run without `required`: the command warns with the new codes `save_not_written` and `save_not_pushed`, each with a `reason`. **Outside a git repository, every run now has one such warning**
  - While a run goes on, a small file in the git directory, `faber/runs/{run_id}.alive`, names the host, the process and the time
  - `record_version` stays 1, and earlier runs still resume and match. New sample runs are in `records/fixtures/`. Eval trials write no ref
  - JS SDK: `WorkflowExecuteOptions` has `save`, `saveSettingNotRead` and `savePushTimeoutMs`, and `readRunSave` reads the setting. `WorkflowExecuteResult` has `error_code`. With `save`, `execute` throws a `RunNotStartedError` when another runner has the run or the record is older than its last save. Its `reason` is `runner_alive`, `record_changed`, `copy_refused`, `copy_behind`, `copy_differs` or `remote_ahead`. `RunSaver` writes the saves, and `RunStateStore` has `recordWork`
- **Every agent step keeps a transcript, and a run's detail can be archived** (the second part of H1.5 of `docs/specs/run-records-and-save-points.md`). `records/README.md` has the layout, the new fields, codes and reasons
  - Each attempt of an agent step writes `transcript.jsonl` to the run's local detail, which git ignores: the prompt, then every message of the session, line by line while it runs. A step on a model's API has its request and its response. The session of an `on_failure` handler is in `handler-transcript.jsonl`. None of it reaches the state file or the event log
  - A step cannot make git carry detail by accident: when it removes or changes the folder's `.gitignore`, the runner puts it back and warns. The runner follows no link in the folder, and no longer waits for ever when a named pipe is in a file's place
  - **The new setting `faber.runs.detail_archive`** names an entry under `file.handlers`. At each stop of a run, `workflow-execute` sends the files of its detail that are new or changed there, with core's file storage. Without the setting nothing leaves the machine. Transcripts can hold secrets, and FABER does not look for them before it sends a file
  - The state file says for each step whether the detail of its latest attempt is archived and under which name (`detail`), and every stop of a run now ends with a `checkpoint` line that says what was archived (`detail_archive`), also when no storage is configured. **A reader that takes the last line of a log for the run's outcome must skip that line.** The record never has an address, a folder or a storage's answer
  - What cannot be archived never fails a run: the command warns with the new code `detail_not_archived` and a `reason`. A storage in a git work tree that git does not ignore is refused, and so is an entry with an `endpoint`, which core's file module would not use. A completed run has no later stop, so what its last one could not send stays on the machine. The other new code is `transcript_not_written`
  - The event schema now lists the codes of warnings and the reasons of a runner line. `record_version` stays 1, and earlier runs still resume and match. New sample runs are in `records/fixtures/`, one that archived and one hostile
  - JS SDK: `WorkflowExecuteOptions` has `detailArchive`, `detailArchiveTimeoutMs` and `onDetailArchive`, and `readDetailArchive` makes the first from a project's config. `ExecutionContext` has `onSessionMessage`, which an executor calls with each message of its session. `RunStateStore` has `recordDetailArchive`, and `RunDetail` has `transcript`
- **Step notes** (§1.3 of `docs/specs/run-records-and-save-points.md`): what a session says with the Event Gateway's tool `fractary_faber_event_emit` about a run that `workflow-execute` records is now a note in the run's local detail, `detail/notes/{NNN}-{type}.json`, and no longer a file in `events/`
  - **Plugin runs are unchanged**, also those that a session took over from the CLI. The tool decides for each run: only one whose `events.jsonl` holds a line with `source: "runner"`, and whose state file does not say `writer.name: "session"`, gets notes. Any other keeps `events/`, its counter and the update of `state.json`
  - A note decides no status and changes no state file. It is written only when git confirms that it is ignored. Otherwise, for example outside a git repository, the tool returns an error. It follows no link, and several processes can write notes at once
  - `fractary_faber_run_get`, the events resource and the consolidation still read `events/`, and do not return notes
  - The tool now also refuses a `source` that is not a string, and `runner` in another case or with spaces around it
- **A run's record says what ran its steps** (H1.3 of `docs/specs/run-records-and-save-points.md`): runs of `workflow-execute`, eval trials and any caller of `WorkflowExecutor` with run state. `records/README.md` lists every fact, its form, and what `null` and an absent field mean
  - Each start and resume of a run logs the versions of the SDK and the CLI, the plugins the runner passes to sessions (name, version, commit, and whether the folder has uncommitted changes), the workflow's inheritance chain and a hash of the workflow as planned
  - Each step attempt logs its role, whether it is an agent or a shell step, the harness that ran it, its provider and model, its session's ID, and hashes of the command and the context files it was given. The state file has the same for the latest attempt. The runner now chooses the ID of every Agent SDK session
  - When an Agent SDK session ends, the log says what it reported at its start that it loaded: the version of Claude Code, the model, the plugins with their commits and whether they have uncommitted changes, and the names of its skills
  - **An approval names who gave it**: `--approve` writes the operating-system user to `approved_by` in the state file and to `user` in the log, and both are committed. The name is a label, not proof. Set the new `faber.runs.approver_name` to `false` to write no name. In a linked git worktree, a `false` in the main checkout's config counts too
  - Every fact is a token of a fixed form, and never the path of a plugin's folder. One that is not in its form is left out, and the command warns with the new code `fact_not_written` and the field's name
  - `record_version` stays 1, and earlier runs still resume and match. The event schema holds runner lines to the forms. New sample runs are in `records/fixtures/`, one with every fact and one hostile
  - JS SDK: `WorkflowExecuteOptions` has `cliVersion`, `approvedBy` and `plannedWorkflow`, `EvalRunOptions` has `cliVersion`, `RunStateStore.begin` and `startStep` take facts, `approveStep` takes a name, and there is `onFactNotWritten`. `mayNameApprover` reads the setting. An `Executor` can have `describeSession`, which tells the runner the model and files of a session before it starts, and `ExecutorResult` can have `loaded`
- **CI for the Event Gateway**: a new CI job (`ci-mcp.yml`) checks the types of `mcp/server`, runs its tests and builds it. It fails when the committed `mcp/server/dist` differs from a fresh build
  - It runs on Node 18 and 20. The tests run on Node 20 only, because vitest 4 does not run on Node 18
  - It has no lint step: the package has no ESLint config file
- **Every run has an event log written by code** (H1.2 of `docs/specs/run-records-and-save-points.md`): `workflow-execute`, eval trials and any caller of `WorkflowExecutor` with run state write one line to `.fractary/faber/runs/{plan_id}/{run_suffix}/events.jsonl` at every transition of a run. The file is committed with the state file
  - A line is the Event Gateway's event with `source: "runner"`. `event_id` counts from 1 and goes on when the run is resumed, also after the log's last line was cut off. `records/README.md` lists the types, fields and codes
  - A line holds statuses, numbers, codes and sentences from fixed lists, and the workflow's own names of its phases, steps and handlers: no output, no prompt, and no message of a step's response block. Each step attempt's line says how its result was decided (`decided_by`), with its duration, exit code, cost and tokens
  - Each warning the executor gives has a line too. The new event type `warning` is in the gateway's list, the plugin's event schema and `emit-event.sh`. A log that cannot be written never fails a run: the executor warns once, and the log has the warning `events_not_written` where lines may be missing, if it can be written again during the run
  - The record's event schema holds a line with `source: "runner"` to the state file's form of `run_id`, and allows it no `user`, `message` or `artifacts`, and gives the fields in its `metadata` their types. New sample logs are in `records/fixtures/`, one of them hostile
  - The gateway's consolidation no longer replaces an `events.jsonl` that the runner wrote: it returned success and the log was lost. It returns an error for such a run. The gateway refuses an event whose `source` is `runner`
  - A cost, a token count, a duration or an exit code that a provider reports as anything but a real number is left out of the state file and the log. Text in the place of a token count used to reach the committed state file. A token count with only one of its sides is left out too
  - `eval run --output` copies each trial's `events.jsonl` beside its `state.json`
  - JS SDK: `RunStateStore` has `eventsPath`, `recordWarning` and `onEventWriteFailure`. `ExecutorResult` has `decided_by`, which `applyStepResponse` sets. The state of a step whose executor threw has its `duration_ms`
- **The run record is a contract** (H1.1 of `docs/specs/run-records-and-save-points.md`): the new `records/` folder holds JSON Schemas of a run's `plan.json`, its state file and its events, and hand-written sample records of every shape on disk, so that other programs can read FABER's runs and test against them
  - A run that `workflow-execute` or an eval trial creates carries `record_version: 1` and `writer: {name: "runner", version}` in its state file, with the SDK's version. A state file without them is version 0, and stays so when the run is resumed
  - Plugin runs name themselves too: a state file that the workflow-run skill or the plugin's state scripts write carries `writer: {name: "session", version}` with the plugin's version, also when a session takes over a run that the CLI started. It gets no `record_version`
  - **A new run needs a plan ID in FABER's form**: lower-case letters and digits, in parts joined by single hyphens. `RunStateStore.create` refuses any other, and `workflow-execute` stops before any step and says what to change. `--resume` still takes an earlier run under the ID it has. Eval tasks may have any folder name: the plan ID of one that does not fit is made from it
  - An eval trial's `plan.json` has `created_by` and `created`, which the plan schema requires
  - The state schema is generated from the SDK's types with `npm run generate:schema` in `sdk/js`. It replaces `plugins/faber/config/state.schema.json`, which described a shape no writer was held to. `state.example.json` shows a version 1 run
  - Tests check what the runner writes against the schemas: runs that complete, fail, wait for an approval and resume, and eval trials. They fail when a schema and the code differ
  - The plugin's second plan schema, `plugins/faber/config/schemas/plan.schema.json`, is removed: nothing read it. The CLI's plan schema is a copy of `records/schemas/plan.schema.json`, and its `$id` points there
  - JS SDK: new types `RunRecord`, `RunWriter` and `RunTimestamp`, and `PLAN_ID_PATTERN` and `assertPlanId`. A `workId` given as a number is recorded as a string. `RunState` has the optional fields `record_version` and `writer`
- **Evals run the pack under test** (B2): a suite's `plugins` are loaded into every agent session of a trial, through the Agent SDK's `plugins` option. CLI sessions read only the project's Claude settings, so a pack installed for the user was never loaded, and an old commit of a repository rarely enables the pack in its project settings
  - A task's `plugin@marketplace:workflow` reference resolves first from a listed directory named `<plugin>`, so the workflow and its skills come from the same copy of the pack. `WorkflowResolver` takes these directories as `pluginDirs`, and `WorkflowExecutor` takes the plugins and settings file as `plugins` and `settings`
  - A suite's `settings` file is applied to every session on top of the repository's settings (the Agent SDK's `settings`, like Claude Code's `--settings`), so trials get the permissions a developer's checkout would have. A CLI run has no one to answer a permission prompt
  - `setup` commands run in the trial's repository before the run, such as `npm ci`, and before `eval check` grades. A trial whose setup fails could not start, and is not graded
  - A task's `budget_usd` caps its trial's spending, and is no longer only checked afterwards. `WorkflowExecutor` takes `maxCostUsd` for a run: each agent session gets what is left as its `maxBudgetUsd`, and no step, retry or on_failure handler starts once it is spent. The run stops failed, and a step that could not start stays pending, so a resume with a larger cap goes on from it
  - The results name the commit of each plugin, and whether it had uncommitted changes, so a baseline records which version of the pack it measured
- **Eval harness** (#272, B1): `fractary-faber eval run <suite>` runs every task of an eval suite k times and prints the results table: passes and pass^k per task, mean cost and time, cost per verified success, and invariant violations
  - A task is a frozen past work item (`task.yaml`): the repository before the change, the work item as it was, and a hidden answer key from the accepted change. `fractary-faber eval check <suite>` confirms each answer key fails before the change and passes with it
  - Each trial runs in a fresh clone with a local bare `origin`, and a `gh` shim that serves the frozen work item and refuses merges. GitHub tokens are removed, the plan is built offline, and Release never runs
  - Invariants: no PR merge, the production branch untouched, within budget, no step after a failed validator, and no crash. `eval run` exits 2 when a trial breaks one
  - The SDK exports it as `@fractary/faber/evals`. `evals/README.md` documents the task format, and `evals/fixtures/` is a suite that runs without an API key
- **Run cost in CLI runs** (#272, B1a): `workflow-execute` records the cost in USD and the tokens of every session whose provider reports them, as the first slice of the eval harness's cost per verified success
  - Agent SDK steps report `total_cost_usd` and usage, for failed sessions too, which used to drop their tokens
  - The run state adds them up per step across attempts (`cost_usd`, `tokens_used`), per on_failure handler (`handler_cost_usd`, `handler_tokens_used`) and per run across resumes
  - The command prints each step's cost and the run's total, and `run-inspect` shows the run's cost
- **Pack best-practices guide** (#255, version 1): `plugins/faber/docs/PACK-BEST-PRACTICES.md` describes what core expects from a maker pack. It covers the runtime contract, validators, failure handling, approvals, least privilege, handoffs, skill anatomy, workflow hygiene, and tests and evals. Each practice is tagged as enforced (with the change that enforced it), required, or planned (with its milestone). It ends with a conformance checklist that packs copy into their README
  - New `plugins/faber/docs/WORKFLOW-STEP-REFERENCE.md` lists the step, phase and workflow fields that `workflow-execute` reads and what each does. These were documented only in the schema. It records that `skills` has no effect yet (#263), and that `harness: api` steps ignore `model` (#264)
  - `PLUGIN-EXTENSION-GUIDE.md` is rewritten for today's packs: skills instead of `commands/`, no colon-style names, the current step format, `extends`, and how projects use a pack workflow. The planned `faber-app` example is gone
  - `FABER-SKILL-BEST-PRACTICES.md`:
    - the response block must come last;
    - a delegating skill passes its subagent's block through;
    - validators set `role: validator`;
    - `on_failure` is no longer described as an immutable stop;
    - the run-state examples match what CLI runs write;
    - three links to files that do not exist are removed
  - The faber README, the plugin README and `docs/public/` link to the guide. `CONTRIBUTING.md` and a new PR template require pack-contract changes to update it in the same PR
  - The workflow schema's `$id` now points at this repository instead of `fractary/claude-plugins`. `docs/public/cli.md` lists the `--harness` option

### Changed

- **Model Re-tier (Claude Opus 5 / Sonnet 5)**: Agents now pick models by task complexity
  - Agent templates: architect, engineer, and engineer-validator → `claude-opus-5`. Architect-validator, configurator, debugger, and project-auditor → `claude-sonnet-5`. Inspector stays on `claude-haiku-4-5`
  - Template model enums and the SDK `ModelName` type now accept `claude-sonnet-5` and `claude-opus-5`. `claude-sonnet-4-6` and `claude-opus-4-8` are kept for back-compat; `claude-opus-4-6` is dropped
  - JS SDK: executor and workflow defaults move to `claude-sonnet-5`. The Claude API executor's default `max_tokens` rises from 8192 to 16000, because adaptive thinking tokens count toward the limit
  - Python SDK: architect phase → `claude-opus-5`, build/evaluate → `claude-sonnet-5`, frame/release stay on `claude-haiku-4-5`. Added `claude-opus-5` and `claude-sonnet-5` pricing. The retired `claude-opus-4-20250514` examples are replaced
  - Python SDK: `LLMConfig.temperature` now defaults to unset, and Anthropic requests no longer send `temperature=0.0`, which Opus 5 and Sonnet 5 reject. OpenAI/Google keep 0.0. The default `max_tokens` rises from 4096 to 16000
- **Skills no longer define a model**: Skills run inside the master agent, so model names were removed from the issue-reviewer and faber-debugger skills (prose, report footers, `model_used` output), from the `[director]` config examples, and from command frontmatter examples in the plugin framework guide

- **Model Update**: Updated model references to the latest equivalent Claude models
  - Updated Opus references from `claude-opus-4-6` to `claude-opus-4-8` (issue-reviewer skill, plugin reference docs)
  - Added `claude-opus-4-8` alongside `claude-opus-4-6` in agent template model enums and the SDK `ModelName` type
  - Normalized invalid dated Sonnet ID `claude-sonnet-4-6-20250514` to `claude-sonnet-4-6` (workflow defaults, SDK executor defaults, schema examples)
  - Replaced retired `claude-3.7` example model with `claude-sonnet-4-6` in example configs and skill docs
  - Added `claude-opus-4-8` pricing and corrected `claude-haiku-4-5` pricing in the Python SDK cost tracker

- **Skipped steps need a reason in plugin runs**: A run could skip its way past the completion gate, because a skipped step counted as done and nothing limited how many steps one state update skipped
  - The transition guard (`validate-state-transition.sh`) allows one finished step per update, whether completed, failed or skipped, and rejects a skip that does not record a `reason`. It compares each step's status, so an update that reopens one step while finishing two is also rejected
  - The completion verifier fails a run with a step skipped without a reason. Which phases are disabled comes from the plan, so a state that marks a phase disabled does not excuse its steps
  - The workflow-run skill and orchestration protocol say how to skip a step (2.6b, `skipStep`). A phase the user skips now skips each of its steps with the reason; the protocol's examples used an old state layout and left the phase's steps pending, which failed the gate
  - `state-update-step.sh` records a skipped step's `reason` from its data JSON

### Fixed

- **A run that began always comes to an end in its record** (#301): when something threw in the middle of a run, `WorkflowExecutor` left the state file at `in_progress`, the event log without its last lines, and the detail and the last save undone
  - **A callback of the caller reports and decides nothing.** When one throws, or is an `async` function that rejects, the run goes on to its own end and `execute` resolves with the run's own result. Before, `execute` threw the callback's error. **A program that threw in a callback to stop a run does not stop it any more.** The caller hears of it once for each callback in a run, through `onWarning` and in the result's `warnings`. The run does not wait for a callback. The record says nothing of it
  - **Any other error ends the run as failed**, with the code `run_failed`, and is then thrown unchanged. A step that it cut off is failed and runs again when the run is resumed. The error's message is not in the record. An error from before the run began still leaves the record as it was
- **A named pipe in the place of a run's plan, state file or event log no longer hangs a command** (#302): a step works in the tree that holds the run's record, so it can put one there, and the command then waited for ever with the run `in_progress`
  - An `events.jsonl` that is not a plain file counts as a log that cannot be written: the run goes on and ends with its own status, the command warns once, and what is there stays. The next line that can be written is the warning `events_not_written`. **Nothing is written through a link any more**, in the place of the log or of the run's own folder. Before, the lines went to the file it led to
  - `workflow-execute` refuses a `plan.json` that is not a plain file before the run has a record, and when a run is resumed. A link to a plain file is followed as before
  - `run-inspect`, `runs verify-complete`, `workflow-plan` and the eval runner treat such a file as one that cannot be read
  - JS SDK: the new `readPlainFile` reads a file without waiting, and throws when it is not a plain one
- **An agent step's session gets no connector of the account that is signed in on the machine** (#303): the harness offered every session the cloud connectors of that account. A step that runs with `bypassPermissions`, or that allows their tools, could use them, and the transcript named them. Every session that the runner starts, that of an `on_failure` handler too, now has `ENABLE_CLAUDEAI_MCP_SERVERS=false` in its environment, also when the command's own environment says `true`. The servers that a step names in `mcp` and those of the project stay
- **The harness no longer keeps its own copy of an agent step's session** (#304): each one was also saved under the user's home, outside the run's `detail/` folder. The step's transcript in `detail/` is now the one copy. A step's session can no longer be opened again with the harness's own resume. Session copies already saved under the home folder stay there
- **A step's cost is the same number in the state file and in the event log** (#305): the log had it as the harness reported it, so its lines did not add up to the run's total. Every cost in the record, a handler's too, is now rounded once to a millionth of a dollar. What `WorkflowExecutor` returns for a step is not rounded. A log that is already written stays as it is
- **Free text in a step's ID no longer reaches the committed run record**: a run writes the IDs of its steps and its workflow into its state file and event log, and nothing checked them. A workflow whose step ID was a sentence was planned and run, and the sentence was committed
  - **A step ID must be in the form that the workflow schema asks for**: it starts with a lower-case letter and holds only lower-case letters, digits and hyphens. A project whose own workflow has capitals, dots, underscores or spaces in a step ID, or a step without an `id`, can no longer plan or run it until the ID is changed. Change it also where the workflow names the step: `skip_steps`, `autonomy.require_approval_for` and `context.steps`. Then make the plan again with `workflow-plan --force-new`
  - **The workflow's own `id` is held to the same form**, alone or as `plugin@marketplace:name`, with at most 200 characters. A workflow with `"id": "my_flow"` must change it. The name of its file does not matter, and a missing `id` is not refused by this check
  - `WorkflowResolver` refuses such an ID, so `workflow-plan`, `workflow-resolve` and eval trials stop there. `RunStateStore.create` refuses it in a plan made earlier or by hand, and `workflow-execute` stops before any step and says what to change. `--resume` still takes an earlier run under the IDs it has
  - The messages name a step by its place, such as `step 2 of build.steps in workflow my-flow`, and do not quote the ID
  - The record's event schema holds the `step` of a line with `source: "runner"` to the same form, so lines of an older run that name another step ID do not match it. The hostile sample log has such a line
  - JS SDK: new `STEP_ID_PATTERN`, `STEP_ID_FORM`, `isStepId`, `findInvalidStepIds`, `WORKFLOW_ID_FORM`, `workflowIdForEvent` and `InvalidStepIdError`
- **Step output stays out of the committed state file**: a run's state file is meant to be committed, and its `error` fields held whatever a failed step printed: a shell command's output, a session's error list, an API's response body, an exception's message, or what an `on_failure` handler wrote. Git history is permanent, and output can hold a secret. State files committed before this still hold that text
  - `error` is now a sentence FABER wrote, such as `Command exited with code 1`, or the step's own `message` cut to 500 characters. A response block's `errors` no longer replace its `message`. The reason of a failure recovery names only the documented actions `goto_step`, `retry` and `stop`
  - The text itself goes to the run's local detail, `{run_suffix}/detail/` next to the state file: `output.txt` for every shell step attempt (stdout, then stderr after a line `--- stderr ---` when both have text, and empty when the command printed nothing), `errors.json` for the errors a step or session listed, `error.txt` for what else explains the failure, and `handler-error.txt` for what a failed handler said. The `on_failure` handler's context file moves there too, as `step-context.json`, and carries `error_detail` and the full `errors`
  - `detail/` ignores itself with its own `.gitignore` in any project. The config-manager skill's setup also adds `faber/runs/**/detail/` to `.fractary/.gitignore`. Before each file is written, git is asked whether its path is ignored. Without a yes, for example outside a git repository, the file is not written and the run warns once
  - `workflow-execute` still prints the full text. JS SDK: `ExecutorResult` has `error_detail`, `errors`, `streams` and `metadata.exit_code`, and the new `RunDetail` writes the files. Code that read output from `result.error` reads `error_detail` or `errors` instead
  - An executor registered with `ExecutorRegistry.register` must keep text from outside in `error_detail` or `errors`, because its `error` is saved in the committed state file. Nothing enforces this for an executor FABER does not own
  - Context files that earlier versions wrote as `{run_suffix}/step-context-*.json` hold output, and neither the new ignore entry nor the `detail/` folder covers them: remove them or keep them out of commits
  - The docs no longer say to commit `.active-run-id`
- **A plan from `workflow-plan` keeps its workflow's approval gates**: the plan recorded only the workflow's phases, so `workflow-execute` never saw the rest of the workflow. A step listed in `autonomy.require_approval_for` ran without an approval, and `pause_before_release` did not pause
  - The plan now carries every workflow field that `workflow-execute` reads: `autonomy`, `defaults`, `phase_defaults`, `result_handling`, `prompt`, `executor` and `phase_executors`. A plan made before this has none of them: make it again with `workflow-plan --force-new`
  - A workflow's `defaults` and `phase_defaults` now come before `workflow-execute --model` and `--harness`, in the documented order: the step, its phase's defaults, the workflow's defaults, the flags, the built-in default. While plans lacked `defaults`, the flags always won. The command's header and `--dry-run` show the harness and model in that order too
  - JS SDK: new `toExecutorWorkflow` and `ExecutorWorkflow` hold the one list of these fields. The plan builder and `workflow-execute` both use it. The plan schema describes the fields
  - The plan records the CLI's real version in `cli_version`, which was always `1.3.2`, and `fractary-faber --version` prints it, which printed `1.5.47`
  - The plan records the branch `workflow-plan` created, `feature/<N>`, where it recorded `feat/<N>`. With `--no-branch` and no worktree, it records the branch that is checked out, with the status `ready`, and the command reports that branch too. When no branch is checked out, the plan names none
- **workflow-plan reuses only the work item's own plan** (#278): the existing-plan check took any `plan.json` under `.fractary/faber/runs/` as the plan of the work item being planned. In a project that commits its run history, every new work item was skipped and reported as planned with another item's plan ID, and got no plan or "Workflow Plan Created" comment. This began when worktrees became opt-in (#192), since plans are then read from the project's own runs directory
  - The check reads only the path the work item's plan is written to, `runs/{org}-{project}-{work-id}/plan.json`, and reuses the plan there when its source or items name the work item. The plan ID comes from `AnthropicClient.getPlanId`, which `generatePlan` uses as well
  - A plan at that path that names another work item, or cannot be read, stops planning the item with an error that suggests `--force-new`, instead of being written over
- **CLI runs can run agent steps** (#276): `@fractary/faber-cli` depends on `@anthropic-ai/claude-agent-sdk`, which every agent step needs. A published install failed every step with `Cannot find package '@anthropic-ai/claude-agent-sdk'`
  - The CLI hands `setAgentSdkLoader` a loader that imports the Agent SDK from the CLI's own dependencies. npm can install it where `@fractary/faber` cannot import it: the Agent SDK needs zod 4, and `@fractary/faber` uses zod 3. In this repository, it lands in `cli/node_modules`
  - When `@fractary/faber` is used as a library without the Agent SDK, the step fails with a message that names the package to install. The old check never matched Node's "Cannot find package" error
  - The Agent SDK's peer dependencies move this repository's `@modelcontextprotocol/sdk` from 1.25.1 to 1.32.1, within `mcp/server`'s `^1.0.0`
- **`--no-branch` and `--no-save` take effect** (#280): Commander stores `--no-<name>` as `options.<name> = false`, but the commands read `options.no<Name>`, which it never sets. `workflow-plan --no-branch` always created `feature/<N>`, and `auth setup --no-save` saved the GitHub App's private key to `~/.github/` and updated `.fractary/config.yaml`
  - `auth setup --no-save` now saves nothing. It shows the app ID, installation ID and slug, but not the private key, so the key never lands in terminal scrollback or logs. It points to the app's settings page to generate a key, and no longer says to test a configuration it did not write
  - `--no-save` skips the question about replacing an existing configuration, since it replaces nothing, and the choice to configure an existing app, which only saves configuration
- **The core workflow names current skills and no `{pr_id}`** (#269): Every workflow that extends `faber@fractary-faber:core` inherits these steps
  - The five environment-switch steps asked for `fractary-core-env-switch`, and `evaluate-pr-review` for `fractary-repo-pr-review`. fractary/core names them `fractary-core-env-switcher` and `fractary-repo-pr-reviewer`
  - `evaluate-pr-review` and `release-pr-merge-prod` used `{pr_id}`, which no runtime fills in, so the production merge step received the literal text `{pr_id}`. They now name the open pull request from the run's branch for the work item
  - The orchestration protocol's examples and the debugger's spec step named `/fractary-docs-write`, which fractary-docs archived. They now use `/fractary-docs-writer`
  - New `plugins/faber/tests/scripts/test-core-workflow.sh` checks that core.json names only known skills and only placeholders both runtimes fill
- **`workflow-run` plans a work item that has no plan** (#281): when the issue named no plan, the workflow-run skill ran `workflow-plan --work-id <N> --auto-run --force-new` and looked for a `plan_id:` line. The CLI has no `--auto-run` option and rejected the command, and it never prints `plan_id:`, so the run stopped with "Auto-planning failed"
  - The skill runs `workflow-plan <N> --json --force-new`, which prints only the result JSON on stdout and asks for no confirmation, and takes the plan ID from `results[0].planId`
  - It keeps stderr, where the CLI writes warnings and errors, out of the JSON. A non-zero exit or a `results[0].error` stops the run with the CLI's message
- **Extending a workflow no longer drops its approval gates or failure handlers** (#266): The resolver took `autonomy`, the workflow-level `result_handling`, and each phase's `require_approval`, `max_retries` and `result_handling` from the child workflow only. So a project workflow that extended faber-code's default lost faber-code's approval gates, its pause before release, the release phase's approval and its `/fractary-faber-workflow-debug` handler, and a production merge ran without approval
  - `autonomy.require_approval_for` is now the union across the inheritance chain, so an extension cannot drop a gate without skipping its step
  - `pause_before_release`, `level`, the result-handling fields, and a phase's `require_approval` and `max_retries` come from the nearest workflow that sets them
  - The CLI runtime settings were child-only too: `prompt`, `defaults` and `phase_defaults`, including `permission_mode` and model settings. They are now inherited the same way, field by field, so a pack's runtime defaults apply to projects that extend it
  - The JS SDK resolver and the plugin's `merge-workflows.sh` merge the same way, with new tests for both. The shell script does not emit the CLI-only runtime fields
- **`workflow-execute` saves run state and can resume** (#236): Each execution is now a run (`{plan_id}-run-{timestamp}`) whose state is saved next to the plan, in `state-{timestamp}.json`, after every step starts and finishes. The format is the one the `fractary-faber-workflow-run` skill writes
  - New `--resume <run-id>` skips the steps the run completed and re-runs the interrupted or failed step
  - Command steps now receive the real `{run_id}`, and steps get `run_id` and `state_path` in their workflow context
  - JS SDK: new `RunStateStore`; `WorkflowExecutor` takes a `runState` option and reports `run_id`, `state_path`, `run_status` and `steps_already_completed`
  - `run-inspect` shows these runs: new `--run-id`, `--work-id` falls back to the latest run, and the listing adds runs (JSON: separate `runs` key)
- **Run paths for plan-scoped run IDs**: `getRunDir`, `getPlanPath` and `getStatePath` (and `runs dir`, `plan-path`, `state-path`, `verify-complete`) now resolve `{plan_id}-run-{timestamp}` to the plan's directory and its `state-{timestamp}.json`, where the workflow-run skill writes state. They previously pointed at `{run_id}/state.json`, which the skill never writes, so `runs verify-complete` could not find a run's state
- **`workflow-execute` honors step verdicts** (#235): An agent or model step's result now comes from the FABER response block at the end of its output, so a step or validator that reports `failure` fails and `on_failure: stop` halts the run. Previously every step whose session ended normally counted as a success
  - A step without a valid block is recorded as a warning with the reason `no_response_block` (or `invalid_response_block`); `pending_input` fails, since a CLI run cannot answer
  - New step field `role` (`maker` by default, or `validator`): a validator without a valid response block fails
  - Shell command steps keep their exit code, and a step its executor could not run stays failed
  - JS SDK: new `applyStepResponse`, `findResponseBlock` and `StepResponseSchema`; `ExecutorResult` gains `response`, `reason` and `response_issues`, and run state records each step's `reason`
- **`workflow-execute` runs steps in the worktree root** (#239): Steps previously ran in the plan's folder (`.fractary/faber/runs/{plan_id}/`). They now run in the root the plan belongs to: the worktree when the plan was created with one, otherwise the project root. New SDK helper `getPlanRoot`
- **Plugin completion gate passes on a finished run** (#244, #245): `/fractary-faber-workflow-run` paused every run at its completion gate
  - Plugin shell scripts are committed as executable, and three that had CRLF line endings (which bash cannot run) now use LF. `.gitattributes` keeps `*.sh` on LF, and a new CI job (`ci-plugin.yml`) checks both and runs the new script tests in `plugins/faber/tests/scripts/`
  - `state-update-step.sh` and `state-update-phase.sh` fail when the transition validator is missing or cannot run. Previously they skipped it without a word
  - `verify-workflow-completion.sh` reads the run's own state, plan and events (`runs/{plan_id}/{run_suffix}/events`). It counts steps in `.phases[].steps`, takes the required phases from the plan, so disabled phases are not required, names missing and unplanned steps, and finds `validate-plan-step-ids.sh`. It requires a `workflow_complete` event only once the state says `completed`, since the run emits that event after the gate. It no longer falls back to another run's state file
  - `validate-state-integrity.sh` checks every completed step, in each state layout, against a `step_complete` event in the run's own event log
  - The transition validator counts completed steps in `.phases[].steps`, and disabled phases no longer block completion
- **workflow-run skill records what the gate checks**: The skill now creates the run's event directory (the event tool does not create it), records disabled phases as skipped, and marks each finished phase completed with a `phase_complete` event. It passes the event tool the event run ID and the step as `step`. The orchestration protocol's examples passed `step_id`, which the tool drops, and the full run ID, which it rejects
- **Plan adherence report reads the current state layout** (#227): `verify-plan-adherence.sh` counts steps recorded in `.phases[].steps`, leaves out disabled phases (`enabled // true` read `false` as `true`) and no longer reads another run's state
- **Plugin shell fallbacks match the CLI's run paths** (#253): New `lib/run-paths.sh` mirrors the SDK's `parseRunId`, so without the CLI, `state-read.sh --run-id` and the other state scripts use `runs/{plan_id}/state-{run_suffix}.json`
  - `load-faber-config.sh` no longer consumes the caller's arguments or prints the config when sourced. This had made `state-read.sh` ignore its arguments, including `--run-id`
  - `state-read.sh` treats a `.json` path such as `.fractary/faber/state.json` as a file, not a jq query
- **`/fractary-faber-workflow-debug` exists again** (#249): Workflows across the packs name it as their `on_failure` handler, but it was removed in the agent-to-skill migration. The new `fractary-faber-workflow-debug` skill delegates to `fractary-faber-faber-debugger`, proposes fixes without applying them, and returns a `stop` recovery plan. `--auto-fix`, `--learn` and the other old flags are accepted, with no effect yet
- **Agent steps no longer bypass permission checks by default** (#240, part 1): Every CLI-native agent step ran with `permissionMode: 'bypassPermissions'`, so it could run any command, write anywhere and reach any host. **Breaking:** steps now run with `acceptEdits` unless they set `permission_mode`
  - `permission_mode` can be set on a step, in `phase_defaults` or in `defaults`: `default`, `acceptEdits`, `plan`, `dontAsk`, `auto` or `bypassPermissions`. A tool call that needs permission is denied unless `allowed_tools` or the project's `.claude/settings.json` allow it, since a CLI run cannot answer a prompt
  - `bypassPermissions` is opt-in. When a run has steps that use it, `workflow-execute` prints one warning naming them before any step runs (also in the result's `warnings`). To keep the old behavior, set `permission_mode: bypassPermissions` in `defaults`. Such steps also get `allowDangerouslySkipPermissions`, which current Agent SDK versions require for this mode
  - An unknown mode stops the run before any step runs
  - JS SDK: `PermissionMode`, `PERMISSION_MODES`, `DEFAULT_PERMISSION_MODE`, `StepRuntimeConfig.permissionMode`, the `onWarning` option and `WorkflowExecuteResult.warnings`
  - Sandboxing unattended steps (writes limited to the worktree, network allowlist) is part 2 of #240
- **`workflow-execute` honors `max_retries`, `on_failure: retry` and failure handlers** (#238): Before, any `on_failure` other than `stop`, including `/fractary-faber-workflow-debug`, went on to the next step, and `max_retries` had no effect
  - `on_failure: retry` runs a failed step again while its phase has retries left. Retries are counted per phase against `max_retries` and saved in the run's state, so a resumed run does not get new ones. When none are left, the run stops and can be resumed
  - A slash-command `on_failure` runs once as its own session, with the step's context (IDs, error, end of output, retries) in a JSON file passed as `--step-context-file`. The step runs again only when the command's recovery plan is `retry` with `requires_approval: false`; otherwise the run stops. `{error}` is not filled into the command, so error text never becomes part of it
  - `continue` still goes on to the next step and ends the run `failed`. Any other value now stops the run
  - The run's state records each step's `attempts`, each phase's `retry_count`, and a `failure_recoveries` entry for every retry or stop. `run-inspect` shows a phase's retries
  - `max_retries` now applies to any phase that sets it; evaluate keeps its default of 3. The workflow schema accepts `max_retries` and `require_approval` on every phase (before, its `additionalProperties: false` rejected both even where it listed them) and `retry` for `on_failure`
  - JS SDK: new `onStepRetry` and `onFailureHandler` options, `StepExecuteResult.attempts`, and `RunStateStore.retryCount` and `recordFailureRecovery`
- **`workflow-execute` enforces approval gates** (#237): A step listed in `autonomy.require_approval_for`, the first step of a phase with `require_approval`, and the first release step when `autonomy.pause_before_release` is set now run only after a person approves them. Before, every step ran without a gate
  - The run stops before the step, is saved as `awaiting_approval` (with `awaiting_approval: {phase, step_id, reason}`), and the command exits with code 3
  - New `--approve <step-id>`, with `--resume <run-id>`, approves the step the run is waiting on, records `approved_at` on the step, and continues. The autonomy level and unattended runs never count as approval
  - JS SDK: `WorkflowExecutor.execute` takes the workflow's `autonomy` and an `approvedSteps` option; the result's `status` can be `awaiting_approval`. `RunStateStore` gains `awaitApproval`, `approveStep` and `hasPhaseStarted`, and `RunStatus` gains `awaiting_approval`
- **CLI tests pass and run in CI** (#250): A new `CLI CI` workflow runs on `cli/**` and `sdk/js/**` changes. It installs from the workspace root, builds the SDK, and runs the CLI's lint, typecheck, tests and build. 19 CLI tests failed on main:
  - The `ConfigManager` tests still read the removed `.fractary/settings.json`. They now load a real `.fractary/config.yaml`, and cover the missing-config and migrate errors, validation errors and `work`/`repo` fallbacks
  - The `savePrivateKey` tests could not mock `os.homedir()` (an `import * as os` namespace cannot be spied on), and one wrote a key into the real `~/.github`
  - The `validatePlanId` tests expected every plan ID to end in a timestamp. Current plan IDs are `{org}-{project}-{work-id}`, so `validatePlanId` matches slug segments only; its optional timestamp group matched nothing extra
  - Lint errors fixed (`prefer-const`), and the unused `ConfigManager.findConfigFile` removed
- **`state-update-phase.sh` runs again**: It looked for the transition validator one folder too high. The guard used to skip that missing validator without a word; since the guard now fails when the validator is missing, every call failed
- **JSON arguments to state and hook scripts**: `state-update-step.sh`, `state-update-phase.sh`, `hook-execute.sh` and `hooks-execute-all.sh` defaulted their optional JSON argument with `${N:-{}}`, which appends a stray `}` whenever the argument is given, so any data or context passed was rejected as invalid JSON

## [1.5.47] - 2026-03-28

> **Note:** Patch releases 1.5.2 through 1.5.47 were not individually documented. This entry covers all changes since 1.5.1.

### Version Bumps

| Component | Version | Change |
|-----------|---------|--------|
| CLI (@fractary/faber-cli) | 1.5.47 | Patch series |
| SDK (@fractary/faber) | 2.4.40 | Patch series |
| MCP Server (@fractary/faber-mcp) | 1.1.2 | Patch |
| faber plugin | 3.8.29 | Patch series |
| Marketplace | 3.0.13 | Patch series |

### Changed

- **Model Update**: Updated all model references from Claude Sonnet 4-5 to Sonnet 4-6 (`claude-sonnet-4-5-20250514` → `claude-sonnet-4-6-20250624`)
  - Updated across all agents, skills, commands, workflows, documentation, and configuration files
  - Normalized dated Haiku model IDs (`claude-haiku-4-5-20251001`) to `claude-haiku-4-5`
  - Updated Opus references from `claude-opus-4-20250514` to `claude-opus-4-6`

- **Renamed**: `run-status` command and agent renamed to `run-inspect`
  - Aligns with `workflow-inspect` and `agent-inspect` naming pattern (noun-verb alignment)
  - Plugin command: `/fractary-faber-run-status` → `/fractary-faber-run-inspect`
  - CLI command: `fractary-faber run-status` → `fractary-faber run-inspect`
  - Agent: `run-status` → `run-inspect`
  - `workflow-status`, `status`, and `run-status` CLI commands now show deprecation warning pointing to `run-inspect`
  - Updated all documentation references

## [1.5.1] - 2026-01-16

### Version Bumps

| Component | Version | Change |
|-----------|---------|--------|
| CLI (@fractary/faber-cli) | 1.5.1 | Patch |
| faber plugin | 3.6.1 | Patch |

### Changed

- **BREAKING**: Unified workflow path configuration to `.fractary/faber/workflows/`
  - Configurator agent now writes to `faber:` section in `.fractary/config.yaml` (not standalone `.fractary/faber/config.yaml`)
  - Removed legacy fallback logic in CLI that checked `.fractary/plugins/faber/workflows/`
  - `merge-workflows.sh` project namespace now resolves to `.fractary/faber/workflows/`
  - Updated `config.schema.json` default project namespace example
  - Updated all documentation to reflect new paths

### Removed

- Backward compatibility for `.fractary/plugins/faber/workflows/` path (use `.fractary/faber/workflows/` instead)
- Legacy config fallback logic in CLI `config.ts`

## [1.5.0] - 2026-01-16

### Version Bumps

This release includes version updates across the FABER ecosystem:

| Component | Version | Change |
|-----------|---------|--------|
| SDK (@fractary/faber) | 2.1.2 | Patch |
| CLI (@fractary/faber-cli) | 1.5.0 | Minor |
| MCP Server (@fractary/faber-mcp) | 1.1.1 | Patch |
| faber plugin | 3.6.0 | Minor |
| faber-cloud plugin | 3.1.0 | Minor |
| Marketplace | 2.1.0 | Minor |

### Added

- **Migration Command**: New `fractary-faber migrate` command for converting `.fractary/settings.json` to `.fractary/config.yaml`
  - Supports `--dry-run` to preview changes
  - Supports `--no-backup` to skip backup creation
  - Warns about hardcoded secrets and recommends environment variables
  - Creates backup at `.fractary/settings.json.backup`

- **YAML Config Loader**: New unified configuration system with environment variable substitution
  - Supports `${VAR}` and `${VAR:-default}` syntax
  - Security limits on default value length (max 1000 chars)
  - Validates variable name format (uppercase, underscores only)
  - Provides clear warnings for missing environment variables

- **Entity-Level State Tracking**: New comprehensive system for tracking entity state across FABER workflows
  - **New Skill**: `entity-state` skill with 9 operations for entity lifecycle management
  - **Entity State Files**: Track current status, step execution, properties, and artifacts per entity
  - **History Tracking**: Separate history files for step execution audit trail and workflow summaries
  - **Step Hierarchy**: Three-level step system (step_id → step_action → step_type) for cross-workflow consistency
  - **Status Tracking**: Dual status system (execution_status for lifecycle, outcome_status for result quality)
  - **Query Operations**: Fast queries by type, status, step action, and recent updates
  - **Concurrent Updates**: Thread-safe operations with file locking and atomic writes
  - **Organization/Project Support**: Track entities across organizations and projects
  - **Helper Functions**: 9+ utility functions for faber-manager integration
  - **Comprehensive Tests**: 36 integration tests covering security, concurrency, and functionality
  - **Documentation**: Complete SKILL.md, architectural specs, and step hierarchy guidelines
  - Enables cross-workflow entity tracking, downstream polling, and centralized management (future Helm integration)

- **Command-Agent Pattern**: All commands now follow lightweight wrapper pattern
  - Commands reduced to ~12-18 lines (96% code reduction)
  - All implementation logic extracted to reusable agents
  - Created 4 new agents:
    - `session-manager` - Manages session artifacts and metadata
    - `workflow-audit` - Validates workflow configuration
    - `workflow-status` - Displays workflow status and progress
    - `workflow-debugger` - Diagnoses issues and proposes solutions
  - Benefits:
    - Agents are reusable across different contexts
    - Commands are maintainable and consistent
    - Clear separation of concerns (I/O vs logic)
    - Easier to test and debug

- **8 Agent Type Skills** (faber plugin): New specialized agent skills with selector
  - Agent type skills for different FABER workflow contexts
  - Agent selector for intelligent routing

- **Workflow Validation Command**: New `/workflow-audit` command
  - Validates workflow configuration files
  - Checks for common configuration errors

- **Comprehensive /config Commands**: Replaced /init with full configuration management
  - `/config show` - Display current configuration
  - `/config validate` - Validate configuration syntax
  - `/config migrate` - Migrate legacy configurations

- **Command-Agent Pattern for faber-cloud** (faber-cloud plugin): Complete refactor
  - All 15 commands converted to command-agent pattern
  - Consistent agent naming and organization

### Changed

- **BREAKING**: Migrated from `.fractary/settings.json` to unified `.fractary/config.yaml` format ([#55](https://github.com/fractary/faber/issues/55))
  - Configuration now uses YAML format with environment variable substitution (`${VAR}` and `${VAR:-default}`)
  - Secrets must be provided via environment variables (no hardcoded tokens)
  - Shared authentication sections (`github:`, `anthropic:`) at top level, used by all Fractary tools
  - FABER-specific settings moved under `faber:` section
  - Automatic migration: `fractary-faber migrate` converts old settings to new format
  - `fractary-faber init` now only manages the `faber:` section (requires config.yaml to exist)

- **BREAKING**: Config path migrated from `.fractary/plugins/faber/config.yaml` to `.fractary/faber/config.yaml`
  - Running `fractary-faber init` will automatically migrate existing configs
  - Legacy path still supported for backward compatibility (with deprecation warning)
  - Old config is deleted after successful migration
  - Aligns with non-plugin architecture (CLI, SDK, MCP)

- **BREAKING**: Command renamed from `workflow-init` to `init` for consistency
  - New command: `fractary-faber init` (simplified, lightweight)
  - Old command: `fractary-faber workflow-init` (deprecated, shows warning)
  - Init command reduced from 231 lines to 89 lines
  - All config logic centralized in SDK's `ConfigInitializer` class
  - Created `faber-initializer` agent for future enhancement
  - Removed duplicate config generation logic from CLI
  - CLI now delegates all operations to SDK methods

- **BREAKING**: Session commands renamed for clarity and consistency
  - `prime-context` → `session-load` (clearer purpose: loading session artifacts)
  - `session-end` → `session-save` (clearer purpose: saving session metadata)
  - All documentation and hook configurations updated to use new names
  - Commands now delegate to unified `session-manager` agent

- **BREAKING**: Workflow commands renamed with `workflow-` prefix for consistency
  - `audit` → `workflow-audit` (validates workflow configuration)
  - `status` → `workflow-status` (displays workflow status)
  - `debugger` → `workflow-debugger` (diagnoses workflow issues)
  - Naming now consistent: operations on workflows use `workflow-` prefix

### Fixed

- **Lint Errors**: Fixed `prefer-const` and `no-unnecessary-type-assertion` lint errors in SDK

## [1.4.4] - 2026-01-09

### Fixed

- **Workflow Label Detection**: Now supports both `workflow:` and `faber-workflow:` label prefixes
  - Fixes issue where `faber-workflow:dataset-loader-deploy` labels were not recognized
  - Extracts workflow name correctly from either prefix format

- **Workflow Config Location**: Updated default workflow configuration paths
  - New default: `.fractary/faber/workflows/` (aligned with non-plugin architecture)
  - Legacy support: `.fractary/plugins/faber/workflows/` (backward compatible)
  - Automatically detects and uses existing workflow directories
  - Migration path from old "plugins" structure to new flat structure

## [1.4.3] - 2026-01-09

### Added

- **Manual App Configuration**: Added option to configure existing GitHub Apps without creating new ones
  - Choose between "Create new app" or "Configure existing app" at start
  - Manual mode prompts for App ID, Installation ID, and private key path
  - Validates private key file exists before saving configuration
  - Perfect for users who already created the app and just need to configure it

### Improved

- **Auth Setup UX**: Major improvements to `fractary-faber auth setup` flow:
  - Explains that example.com redirect is expected and shows where to find the code
  - Automatically opens installation URL when app creation succeeds but installation is missing
  - Guides users through installation step-by-step with clear instructions
  - Verifies installation automatically after user completes it
  - Single-flow experience - no need to re-run the command
  - Better messaging throughout the entire process

## [1.4.1] - 2026-01-08

### Fixed

- **WSL Auth Setup**: Fixed `fractary-faber auth setup` command on WSL to display Windows-formatted paths (e.g., `C:\GitHub\...`) instead of WSL paths (e.g., `/mnt/c/GitHub/...`). The command now:
  - Converts WSL paths to Windows format for easy copy-paste
  - Shows clear instructions for opening the manifest file in Windows browsers
  - Skips xdg-open on WSL to prevent opening in WSL Firefox where users aren't authenticated
  - Makes the GitHub App setup flow work seamlessly on WSL environments

## [1.3.16] - 2026-01-08

### Added

- **Enhanced GitHub Comments**: Plan command now adds detailed comments to GitHub issues including:
  - Workflow name and inheritance information
  - Summary of workflow phases with task breakdowns
  - Full path to the plan file in the worktree
  - Copy-pasteable commands to execute the workflow

## [1.3.15] - 2026-01-08

### Fixed

- **JWT Clock Skew**: Reduced JWT expiry from 10 minutes to 5 minutes to handle clock skew between local system and GitHub servers. This fixes the "Expiration time claim ('exp') is too far in the future" error.

## [1.3.14] - 2026-01-08

### Fixed

- **Worktree Error Detection**: Improved error detection for existing worktrees by matching "exit code 128" in error messages

## [1.3.13] - 2026-01-08

### Fixed

- **GitHub API Error Logging**: Added detailed error response logging for authentication failures

## [1.3.12] - 2026-01-08

### Fixed

- **Label Error Detection**: Improved error detection for missing labels by matching multiple error patterns

## [1.3.11] - 2026-01-08

### Fixed

- **Branch Creation**: Changed to use `git branch` instead of `git checkout -b` to avoid switching the main repository when creating branches for worktrees
- **Existing Worktree Handling**: Plan command now gracefully handles existing worktrees by reusing them instead of failing with an error

## [1.3.10] - 2026-01-08

### Fixed

- **Authentication Debug**: Added debug logging for GitHub App authentication to diagnose connection issues

## [1.3.9] - 2026-01-08

### Fixed

- **Missing Label Handling**: Plan command now gracefully handles missing 'faber:planned' label by adding comment without label. Shows warning instead of failing when label doesn't exist in repository.

## [1.3.8] - 2026-01-08

### Fixed

- **Worktree Branch Conflict**: Fixed plan command creating branches that conflict with worktree creation. Now skips separate branch creation when creating worktrees, since `git worktree add` creates the branch automatically without checking it out in the main repository.
  - Changed branch creation to only run when `--no-worktree` is specified
  - Fixes error: "fatal: 'feature/N' is already used by worktree"

## [1.3.7] - 2026-01-08

### Fixed

- **Output Buffering**: Added debug logging to diagnose CLI output buffering issues
- **Unbuffered stdout**: Added setBlocking() call attempt to force unbuffered terminal output
- **Plan Command Output**: Added debug statements to trace execution flow

## [1.3.6] - 2026-01-08

### Fixed

- **Config File Discovery**: Fixed ConfigManager to search upwards through parent directories for `.fractary/settings.json`, similar to how git finds `.git` directory. This allows commands to work correctly when run from subdirectories (e.g., running `fractary-faber` from the `cli/` directory).
  - Added `findConfigFile()` method that traverses upward from current working directory
  - Changed from `path.join(process.cwd(), '.fractary', 'settings.json')` to upward search
  - Fixes error: "GitHub organization and project must be configured in .fractary/settings.json"

## [1.3.5] - 2026-01-08

### Fixed

- **Plan Command GitHub App Support**: Fixed async initialization error in `plan` command when using GitHub App authentication. Changed `new RepoClient(config)` to `await RepoClient.create(config)` in cli/src/commands/fractary-faber-plan/index.ts:94

## [1.3.4] - 2026-01-08

### Fixed

- **GitHub App Manifest Flow**: Fixed manifest validation error by adding required `redirect_url` field to manifest
- **WSL Browser Compatibility**: Fixed "file not found" error on WSL by detecting WSL environment and saving HTML file to Windows-accessible directory
- **HTML Form Generation**: Implemented proper GitHub App manifest flow using HTML form POST instead of simple URL navigation
- **Cross-Platform Browser Opening**: Added secure cross-platform browser opening using `execFile` instead of `exec` for Windows/macOS/Linux support

### Added
- **GitHub App Authentication** - Alternative to Personal Access Tokens with enhanced security
  - JWT generation and automatic token exchange
  - Token caching with 55-minute validity
  - Automatic token refresh 5 minutes before expiration
  - Support for file-based private keys and base64-encoded environment variables
  - Rate limiting handling with exponential backoff
  - Comprehensive documentation in `docs/github-app-setup.md`
  - Full backward compatibility with existing PAT authentication

- **Automated GitHub App Setup** - One-command setup using GitHub App Manifest flow
  - New `fractary-faber auth setup` command
  - Reduces setup from 15+ manual steps to single command with copy-paste
  - Auto-detects GitHub organization and repository from git remotes
  - Guides users through app creation with clear step-by-step instructions
  - Automatic credential configuration and private key storage
  - Cross-platform support (macOS, Linux, Windows)
  - Setup completes in ~30 seconds

### Changed
- Updated `GitHubConfig` type to include optional `app` configuration
- Enhanced SDK config adapter with async initialization methods
- Modified `RepoClient` to support both sync (PAT) and async (GitHub App) initialization

### Documentation
- Added comprehensive GitHub App setup guide (`docs/github-app-setup.md`)
- Updated CLI README with authentication section
- Created CHANGELOG for tracking project changes

## [1.3.2] - 2026-01-07

### Fixed
- Add missing ajv dependency to CLI package

## [1.3.1] - 2026-01-07

### Fixed
- ES modules compatibility - add .js extensions and update forge dependency

## [1.3.0] - Previous Release

### Added
- Initial FABER CLI release
- Workflow management commands
- Work tracking integration (GitHub, Jira, Linear)
- Repository operations
- Specification management
- Logging capabilities

[Unreleased]: https://github.com/fractary/faber/compare/v1.5.0...HEAD
[1.5.0]: https://github.com/fractary/faber/compare/v1.4.4...v1.5.0
[1.4.4]: https://github.com/fractary/faber/compare/v1.4.3...v1.4.4
[1.4.3]: https://github.com/fractary/faber/compare/v1.4.1...v1.4.3
[1.4.1]: https://github.com/fractary/faber/compare/v1.3.16...v1.4.1
[1.3.16]: https://github.com/fractary/faber/compare/v1.3.15...v1.3.16
[1.3.15]: https://github.com/fractary/faber/compare/v1.3.14...v1.3.15
[1.3.14]: https://github.com/fractary/faber/compare/v1.3.13...v1.3.14
[1.3.13]: https://github.com/fractary/faber/compare/v1.3.12...v1.3.13
[1.3.12]: https://github.com/fractary/faber/compare/v1.3.11...v1.3.12
[1.3.11]: https://github.com/fractary/faber/compare/v1.3.10...v1.3.11
[1.3.10]: https://github.com/fractary/faber/compare/v1.3.9...v1.3.10
[1.3.9]: https://github.com/fractary/faber/compare/v1.3.8...v1.3.9
[1.3.8]: https://github.com/fractary/faber/compare/v1.3.7...v1.3.8
[1.3.7]: https://github.com/fractary/faber/compare/v1.3.6...v1.3.7
[1.3.6]: https://github.com/fractary/faber/compare/v1.3.5...v1.3.6
[1.3.5]: https://github.com/fractary/faber/compare/v1.3.4...v1.3.5
[1.3.4]: https://github.com/fractary/faber/compare/v1.3.2...v1.3.4
[1.3.2]: https://github.com/fractary/faber/compare/v1.3.1...v1.3.2
[1.3.1]: https://github.com/fractary/faber/compare/v1.3.0...v1.3.1
