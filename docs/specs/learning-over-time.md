---
id: SPEC-20261231-learning-over-time
title: "Learning over time: lessons that outlast the machine, and improvement kept only with proof"
status: proposed
type: feature
project: fractary/faber, fractary/codex
created: 2026-12-31
updated: 2026-12-31
author: claude-code
priority: medium
---

# Learning over time

## 1. Summary

**Part 1, nearer: what agents learn outlasts the machine.** A run may be made on a machine that is created for it and deleted after it. What an agent learned there must reach the next run, on any machine, and the code host alone must be enough to carry it. Part 1 proposes how (milestones LT1.1 to LT1.6).

**Part 2, later: improvement kept only with proof.** Skills, agents and workflows improve over time. A change is kept only when a fixed eval suite shows, by a rule set beforehand, that it holds or improves, and a person approves it. Part 2 sets the rules and the smallest shape that meets them, so that no earlier work closes the door. Nothing of it is built before what §2.3 lists.

The run record is specified in `docs/specs/run-records-and-save-points.md`. This spec uses its terms (summary, detail, save point, the run's ref) and its milestones H1.1 to H1.8.

**Where FABER and Codex stand** (findings in §4):

1. Codex has a home for what was learned: its memory type, files under `.fractary/codex/memory/`, with a writer and a searcher. No code in FABER's runtime calls them. FABER's failure learning is skill text, and four folders are named for it.
2. In a CLI run a step gets its prompt, the workflow's and the phase's prompt, and run metadata. Nothing gives it what earlier runs learned. The agent harness keeps a memory of its own on the machine, outside git, and Codex's plan to carry it between machines is not built.
3. Evals exist and name the pack commit a suite ran. Nothing compares two versions, and no guard watches the bar.

**Approach.**
- A lesson is a file in the repository, in Codex's memory type. Git carries it.
- An agent proposes a lesson. Code writes it and saves it off the machine at the run's save points. A person lets it in, through a pull request that holds lessons only.
- Code decides which lessons a step is given, from the default branch as the run found it. The run record names each by path and hash.
- Later, the same discipline for skills, agents and workflows: one change per trial, one fixed suite for both versions, a rule set beforehand, and a person at the door.

## 2. Decisions (2026-12-31)

Rows 1 and 2 are the owner's. Every other row is this spec's proposal, and none is decided.

| # | Topic | Decision | Standing |
|---|---|---|---|
| 1 | Nothing learned is kept on one machine only | A run may be made on a machine that is deleted when it ends, and "the stuff needs to outlast the machine". "Same goes for things like agent memory." The code host alone must be enough to carry it to another machine. | The owner, 2026-12-31 |
| 2 | Improvement over time | Wanted, in the future: agents and workflows improve continually. In FABER that means skills, agents' definitions and workflows. | The owner, 2026-12-31 |
| 3 | One home, one writer | Codex's memory type is the home of lessons. An agent proposes, and code writes the file and stamps where it came from. The debugger's knowledge-base folders become read-only and are migrated. | Proposed |
| 4 | The carrier | A ref of its own per run, `refs/faber/lessons/<run-id>`, saved and pushed with the run's ref. | Proposed |
| 5 | Who keeps | A person, by merging a pull request that holds lessons only. Never a run. | Proposed |
| 6 | What a step is given | Kept lessons from the default branch as the run found it, chosen by code and named in the record. A run never learns from itself. | Proposed |
| 7 | The harness's own memory | Off in step sessions. A working copy in a person's own session. | Proposed |
| 8 | Improvement trials | The rules of §2.1 and the shape of §2.2. | Proposed, for later |

## 3. Terms

| Term | Meaning | Lives in |
|---|---|---|
| Lesson | One thing learned about how to work in this project: a fix, a decision, a pattern, a convention. Codex calls it a memory entry. It is not a step note: the run record's step notes are free text in detail, and nothing loads them | `.fractary/codex/memory/<type>/<id>.md` |
| Proposed lesson | A lesson that code wrote from a step's proposal. No person has read it yet. Status `draft` | `refs/faber/lessons/<run-id>` |
| Kept lesson | A lesson on the default branch with status `unverified` or `verified` | The default branch |
| Base commit | The commit of the default branch that a run's work started from | The run record |
| Given, looked up | Put into a step's context by code when the step starts; returned by a search that a step asked code to run | — |
| Harness memory | A memory folder that an agent harness keeps by itself, on the machine | Outside the repository |
| Trial | One comparison of a candidate with the version in use, on one suite. One run of one eval task stays an "eval trial" | `refs/faber/trials/<trial-id>` |
| Candidate, version in use | A commit that changes one skill, agent or workflow, and the commit it would replace | A repository |
| Suite, rule | The eval suite both versions run, and the test that decides kept or dropped. Both are fixed before a trial begins | The default branch |

## 4. Findings

Paths are relative to the `faber` repository root at `64dfd4c`, or to the `codex` repository at `779d074` where it is named. Nothing was run for this spec. Findings come from reading code and documents (§8).

| # | Finding | Evidence |
|---|---|---|
| G1 | Codex's memory type is built in: files under `memory/**` and `.fractary/codex/memory/**`, synced by those patterns. | codex `sdk/js/src/types/built-in.ts:132-147` |
| G2 | Codex's SDK has a writer and a searcher for memory entries. The writer takes the next ID from a sequence it reads in the local folder, and writes `status: draft`. The caller's front matter is spread over that default, so a caller can set any status. Only the type and the ID are protected. For a near-duplicate it writes nothing and returns the existing entry. | codex `sdk/js/src/memory/writer.ts:76-95,162-195,331-352` |
| G3 | The searcher reads the working tree and a local index file. It leaves out no status unless the query names one. It ranks by a success count kept in the file, a verified mark, phase and agent matches, and local before synced. | codex `sdk/js/src/memory/searcher.ts:188-225,230-287,292-318`; `sdk/js/src/memory/types.ts:22,61-71` |
| G4 | Codex has no command and no MCP tool for memory. Its two memory skills are instructions that an agent follows. One writes an entry itself, with `id` and `type` where the SDK writes `memory_id` and `memory_type`. The other audits entries and asks the user before it changes a status or deletes. | codex `cli/src/commands/`; `mcp/server/src/tools.ts:25-108`; `plugins/codex/skills/fractary-codex-memory-create/SKILL.md:8,31-50`; `plugins/codex/skills/fractary-codex-memory-audit/SKILL.md:22-26` |
| G5 | Codex's plan to carry harness memory between machines is a spec only: a bridge skill with hooks that copies entries to and from `.fractary/codex/memory/auto/`, and session logs sent to storage. No skill, hook or command of it exists. It assumes that no setting moves the harness's memory folder. | codex `docs/specs/SPEC-00026-claude-memory-bridge-and-session-logs.md`; codex `plugins/codex/` |
| G6 | FABER's SDK has an optional Codex adapter with `searchMemories` and `writeMemory`. No code in the SDK, the CLI or the MCP server calls either. | `sdk/js/src/storage/codex-adapter.ts:361-398` |
| G7 | Failure learning is skill text. The debugger skill is told to search a knowledge base first and to add an entry after a fix is confirmed. The agent session does both itself. `--auto-learn` has no effect yet. | `plugins/faber/skills/fractary-faber-faber-debugger/SKILL.md:15-28,208-212`; `plugins/faber/docs/RESULT-HANDLING.md:522`; `plugins/faber/skills/fractary-faber-workflow-debug/SKILL.md:44` |
| G8 | Four places are named for that knowledge. The aggregator skill names Codex memory first, then `.fractary/faber/knowledge-base/` and `.fractary/plugins/*/knowledge-base/` as legacy. The debugger skill names `.fractary/faber/debugger/knowledge-base/`. The pack ships eight entries of its own. | `plugins/faber/skills/fractary-faber-core/knowledge-aggregator.md:10-13`; `plugins/faber/skills/fractary-faber-faber-debugger/SKILL.md:348-352`; `plugins/faber/knowledge-base/` |
| G9 | In a CLI run an agent step's session gets the step's prompt with four variables filled in. The workflow's prompt, the phase's prompt and run metadata are appended to the harness's own system prompt. The session loads the project's settings, skills and instruction file, and a settings file that the run may add. | `sdk/js/src/executors/providers/claude-agent.ts:200-229,342-348`; `sdk/js/src/executors/workflow-executor.ts:423-428`; `sdk/js/src/executors/types.ts:337-386` |
| G10 | `critical_artifacts`, context overlays and a step's `context` are in the workflow schema, and the resolver carries the first two. No code in the CLI runtime applies any of them. In a plugin run a skill tells the agent session to load them. | `plugins/faber/config/workflow.schema.json:57-63,241,744-800,883`; `sdk/js/src/workflow/resolver.ts:171-172,732-752,1272-1290`; `plugins/faber/skills/fractary-faber-session-manager/SKILL.md:9-14` |
| G11 | Code parses a step's response block: `status`, `message`, `details`, `errors`, `warnings`. | `sdk/js/src/executors/step-response.ts:23-29` |
| G12 | The eval runner loads the pack under test from a directory and applies a settings file to every session. A suite's summary names each such directory with its commit and whether it has uncommitted changes. It also holds the tasks where every trial passed (pass^k) and the cost per verified success. Results go to a folder that the repository ignores. | `sdk/js/src/evals/types.ts:57-59,138-161`; `sdk/js/src/evals/runner.ts:245`; `sdk/js/src/evals/workspace.ts:248`; `.gitignore:9` |
| G13 | The hardening plan holds two rules this spec builds on. Handoffs go through files and version control, never through an agent's memory. A skill rewrite is kept when pass^3 holds or improves within the cost threshold (E8). Its bar-integrity guard (C5), check runner (C3) and validator runner (D1) were not found in code. | `docs/specs/harness-hardening-plan.md:89,199,305-308,392` |
| G14 | A definition can ask the harness for a memory folder of its own, with a `memory:` line in its front matter. This repository has none today: its agents gained the line in February 2026 and have since become skills. Definitions in other Fractary packs have it. For the project scope the harness documents a folder inside the project, `.claude/agent-memory/<name>/`, which a commit step that stages everything would commit. | Commits `c1d2b1a`, `90af1e9`, `523ae54`; a search of this repository's definitions; the harness's documentation (§1.7) |

## Part 1 — Lessons that outlast the machine

### 1.1 Principles

1. **A lesson is a file in the repository.** Git carries it, so the code host alone is enough. This works for every harness FABER runs, which a harness's own memory cannot.
2. **An agent proposes; code writes.** Code checks the proposal, writes the file and stamps where it came from.
3. **A person lets it in.** A lesson is a standing instruction to every later run. It reaches the default branch only through a pull request that a person merges.
4. **Code decides what a step is given,** and the run record names it by path and hash. No model chooses.
5. **A run never learns from itself.** Lessons are read from the base commit, never from the working tree or the work branch. Inside a run, handoffs go through the work's own files (G13).
6. **A lesson never moves a bar.** The step's task, pinned project rules (S1) and the definition of done outrank it.

### 1.2 The path of a lesson

```
step ends ──► response block names a lesson            the agent proposes
          ──► code checks it and writes the file       detail/proposed-lessons/, ignored by git
save point ─► refs/faber/lessons/<run-id>              pushed with the run's ref
any machine ► fractary-faber lessons list | show       after a fetch
            ► fractary-faber lessons open <run-id>     a pull request of lessons only
a person ───► merges it                                the lesson is kept
later run ──► code reads kept lessons at the base commit and gives the matching ones to a step
              step_start names each by path and hash
```

### 1.3 Proposing

- **One door.** A step proposes lessons in its response block, in an optional `lessons` list beside `status` and `message` (G11). Each entry has a type (one of Codex's six), a title, a body, and where it applies: phases and skills. Code already reads the block when the step ends.
- **Code writes.** Code checks each entry: the type, the sizes, and that it holds none of the secrets the run itself could read. A failed check refuses the entry and records the reason. Then code writes the file through Codex's writer, with `status: draft` and the origin: writer, run ID and step ID. An entry cannot set its own status or origin.
- **Where it sits on the machine.** Under the run's detail, in `detail/proposed-lessons/`, which git ignores. It is never in the working tree's memory folder, so no commit step stages it and no later step of the same run reads it.
- **What the record says.** The step's end event names each proposed lesson by path and hash, and each refusal by reason. The summary never holds a lesson's text.
- **Off until a project turns it on,** with `faber.lessons.propose` (§1.4 names its values). A lesson becomes a standing instruction, so a project chooses to receive proposals.
- **Before A7.** A plugin run is one agent session that writes its own files. Its lessons arrive as ordinary file changes on the work branch, with no origin from code. The guard of §1.5 flags them.

### 1.4 Carrying

- **Not in the run record.** The summary holds no model output, and a lesson is model output. Detail reaches storage that the project names, or it is lost with the machine; the code host does not carry it.
- **A ref of its own.** `refs/faber/lessons/<run-id>` starts at the base commit. Each save adds one commit whose tree is the base plus every lesson proposed so far, at its final path under `.fractary/codex/memory/`. The runner writes it through git objects, as it writes the run's ref. It touches no branch, no index and no working tree. A proposed lesson travels like the work, as a proposed change to the repository's files. It is not evidence, and no gate reads it.
- **Saved with the run.** When `faber.lessons.propose` is `push`, the runner writes this ref at every save point where a proposal exists, and it goes where the run's ref goes, under the run's own `faber.runs.save` setting. If that setting is `local`, the ref stays on the machine, and the runner says so. If it is `required`, no next step starts until the ref is on the code host.
- **If a code host refuses the ref:** a branch `faber/lessons/<run-id>`, as the run record falls back to a branch. LT1.5 begins by repeating the first test of H1.7 for this namespace.
- **On a public repository** a pushed proposal can be read by anyone, before any person of the project has read it. The run's summary holds no model output; a proposed lesson is model output. So `faber.lessons.propose` takes `off`, `local` or `push`, apart from the run's own setting. `local` keeps proposals in detail, where they reach only the storage the project names. `push` is the setting this section describes, and the runner names the risk in one line when a project turns it on.

### 1.5 Keeping

- **Commands.** `fractary-faber lessons fetch` brings the lesson refs from the code host. `lessons list` names the runs that have proposals. `lessons show <run-id>` prints them as text. `lessons open <run-id>` makes the branch `faber/lessons/<run-id>` and opens a pull request. A project may set `faber.lessons.open` to `close_out`, and the runner then opens it when the run ends. The default is `manual`.
- **The pull request holds lessons only.** Code drops near-duplicates of lessons already on the default branch (G2) and sets each remaining status to `unverified`. Code writes the title and the body from IDs and paths. A lesson's text appears in the diff and nowhere else.
- **Only a person keeps a lesson.** No FABER step merges that pull request. Who merged it is the code host's record, and the project's branch rules decide who may. A person edits or deprecates a lesson the same way, and Codex's audit skill already asks before it changes one (G4).
- **The guard.** A work change that adds or edits a file under the memory folder, or under a harness's agent-memory folder, is flagged in the run's record. A project may make the flag blocking. It joins the detectors of the bar-integrity guard when C5 lands.

### 1.6 Giving and looking up

| Way | When | What code does | The record |
|---|---|---|---|
| Given | An agent step starts | Reads kept lessons at the base commit through git objects. Takes a lesson when each of `phases` and `agents` that it states names this step (its phase; its skill or agent), and it states at least one. Applies a budget per step, in count and bytes, from config: verified first, then by ID. One base commit and one step always give the same list | `workflow_start` names the base commit. `step_start` names each lesson by path and hash, among the context files, and counts what the budget left out |
| Looked up | A step asks, or a failure handler starts | Runs Codex's search over the same kept lessons, and over lessons synced from other projects | The step's end event names what was returned, by path and hash |

- **Where the text goes.** After the workflow's and the phase's prompt, where code composes the step's context today (G9), under a heading that code writes. The heading says that these are lessons about working in this project, and what outranks them (principle 6).
- **Use is counted from records.** How often a lesson was given, and how those runs ended, comes from run records. Nothing writes a count into the lesson's file, so its hash changes only when a person changes it.
- **Lessons from other projects** reach a project through the organization's codex repository, as Codex syncs them today (G1). Proposed: they are looked up, and never given, unless the project lists them.

### 1.7 The harness's own memory

From the harness's documentation, read on 2026-12-31 and not tested here: Claude Code keeps auto memory in `~/.claude/projects/<project>/memory/`, on the machine and outside git. A setting moves the folder (`autoMemoryDirectory`). A setting or an environment variable turns it off (`autoMemoryEnabled: false`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`). An agent definition can have a memory folder of its own at `.claude/agent-memory/<name>/`, which can be committed.

- **In a step session: off,** for reading and for writing. It is lost with the machine. It would also be a second way for one run to steer the next, which no record names. The runner turns it off through the settings file it already applies to sessions (G9), or through the environment. LT1.1 proves it with a test. An agent's own memory folder is not used in runs either, and the guard of §1.5 flags a change to it. Packs have definitions that ask for one (G14), so this is a rule that code keeps, not a habit.
- **In a person's own session** harness memory is that person's working copy. Carrying it between machines is Codex's bridge (G5), which is not built. What the bridge brings into the repository is a draft until a person keeps it through §1.5.

### 1.8 Options rejected

| Option | Why not |
|---|---|
| Lessons in the run record, in the summary or in detail | The summary holds no model output, and it is evidence that no step should read back. Detail is lost with the machine unless storage is configured |
| Lessons inside the work's pull request | In force when it merges: a standing instruction hides in a code review, and a rejected change takes its lessons with it. As drafts kept later: a run that fails before a commit loses them, and failed runs teach the most |
| Code commits lessons to the default branch | No person let them in |
| Harness memory as the store | On one machine, keyed to a path, different in every harness, and named in no record |
| A branch per run from the start | Triggers CI and fills the branch list. Kept as the fallback of §1.4 |

### 1.9 Needed from Codex

Items 2 to 5 come before LT1.4. Until then FABER checks, stamps and filters on its own side. The nine items are written out for Codex, as MR1 to MR9 with acceptance and sizes, in `fractary/codex`, `docs/specs/memory-for-runs.md`.

1. **One front matter.** The SDK's shape is the contract, and the create skill writes it (G4).
2. **A proposal mode in the writer.** The caller cannot set the status. The writer stamps an origin: writer, run ID and step ID (G2).
3. **IDs that do not collide.** Two machines that write at once take the same sequence number today (G2).
4. **Reading at a commit.** The searcher reads the working tree and a local index. FABER needs the lessons as they were at a given commit, with no checkout (G3).
5. **Status respected.** A search leaves out `draft` and `deprecated` unless asked for them (G3).
6. **Use counts out of the file.** `success_count`, `usage_count` and `last_used` are front matter today, and the ranking reads the first. Counts come from run records instead (G3).
7. **Sync carries kept lessons only,** and names the commit of the codex repository they came from. Whether drafts are synced today was not traced.
8. **A command for memory:** list, show and search, so that FABER and people call code and not skill text (G4).
9. **The bridge of SPEC-00026, revisited.** The harness now documents a setting for its memory folder, which that spec assumed did not exist. Whatever the bridge brings in arrives as a draft.

### 1.10 Milestones

Sizes as in the hardening plan: **S** ≤ 1 day, **M** 2–4 days, **L** 1–2 weeks. LT1.1 and LT1.2 come first: with them, lessons that people write by hand reach every run on every machine, once a person has set their status. Every Codex entry starts as a `draft` and stays one until an audit (codex `sdk/js/src/memory/writer.ts:186`; `plugins/codex/skills/fractary-codex-memory-audit/SKILL.md:22-26`), and a draft is given to no run. So the entries a project has today need one review first (§7, question 3).

| ID | Change | Acceptance | Size |
|---|---|---|---|
| LT1.1 | Step sessions run with harness memory off | A step that is asked to remember something leaves no file in the harness's memory folder. A file planted there does not reach the next step's session | S |
| LT1.2 | Lessons are given by code (§1.6), with H1.3 | One base commit and one step give the same list twice. A lesson changed in the working tree is not given. A draft on the default branch is not given, and the record counts the drafts that were left out. `runs show --json` names the lessons of every step | M |
| LT1.3 | One home: look-ups run through code over Codex lessons; the debugger proposes and no longer writes; a command migrates the knowledge-base folders | A failure handler receives the matching kept lessons, and the record names them. No step writes under a knowledge-base folder | M |
| LT1.4 | Proposing (§1.3) | An entry that sets its own status or origin is refused. One that holds a secret the run could read is refused. The step's end event names each proposal by path and hash | M |
| LT1.5 | Carrying (§1.4), after H1.7 | A first test proves that the code host in use accepts, keeps and returns a ref under `refs/faber/lessons/`. With `push`, after a run's machine is deleted, a fresh clone lists its proposals after `lessons fetch`. With `local`, no proposal leaves the machine through git. The run's summary holds none of their text | M |
| LT1.6 | Keeping (§1.5): the commands, the pull request and the guard | The pull request's diff touches only the memory folder. Nothing merges it. A work change that edits a lesson is flagged in the run's record | M |

## Part 2 — Improvement kept only with proof (later)

### 2.1 Rules

1. **The loop is FABER's.** A run viewer shows trials. It starts nothing and decides nothing.
2. **One change per trial.** A candidate changes one skill, one agent's definition or one workflow.
3. **The same suite for both.** The candidate and the version in use run the same eval suite, with the same trials per task, models, settings and budget. The suite is fixed before the trial begins and named by the hash of its files.
4. **Code decides, by a rule set beforehand.** The rule is read from the default branch when the trial starts, never from the candidate's branch. E8 is such a rule: pass^3 holds or improves within the cost threshold.
5. **A candidate cannot move its own bar.** A trial is void when its change touches the suite, a check, a criterion, a gate, the rule or the eval runner. The bar-integrity guard (C5) decides that.
6. **A person lets it in.** A kept candidate reaches the default branch as a pull request that a person approves. No trial merges.
7. **Every trial is recorded,** kept, dropped or void: what changed, both results, the cost, and the rule's verdict with its reason.
8. **The record outlasts the machine,** as a run's does.

### 2.2 The smallest shape

```
fractary-faber trial run --suite <suite-dir> --candidate <commit> [--in-use <commit>]
  1. read the suite and the rule at a commit of the default branch, and hash both
  2. void, if the candidate's change touches what rule 5 names
  3. run the suite k times with the version in use, and k times with the candidate
  4. apply the rule: kept or dropped, with the figures that decided it
  5. write the trial's record to refs/faber/trials/<trial-id>, and push it
  6. if kept, open a pull request whose text code writes
```

- **Two directories, two commits.** Each version is loaded as the eval runner loads a pack today, by directory, with its commit recorded (G12). A trial refuses a directory with uncommitted changes.
- **The record.** Both commits, the hashes of the suite and of the rule, the models, each side's figures (pass^k, cost per verified success, invariant violations), the verdict and its reason. It holds no model output. Each eval trial's state, command log and grade are detail, under the run record's rules for detail. The ref is written through git objects and pushed under `faber.runs.save`, as the run's ref is. It carries the candidate's commit along, so one fetch brings the record and the change.
- **What proposes a candidate.** A FABER workflow, working from run records and failed eval tasks. It never reads an answer key.
- **A lesson can be a candidate.** A trial with and without one lesson shows whether it helps. That is one way to earn `verified`.

### 2.3 Needed first

- **Evals that a person trusts.** The eval runner landed (B1). The pilot of the hardening plan's decision 6 sets the suite's size and the allowed rise in cost, and its results were not found in the repository. A rule proves little on a suite too small to show the change it tests.
- **Verdicts and evidence** (C3, D1), and **the bar-integrity guard** (C5). None was found in code (G13).
- **Runs written by code** (A7), **run records that name what each step was given** (H1.3), and **save points** (H1.7).

### 2.4 What earlier work must not close off

1. The run record names, for every step, the skill or command by name and hash, the lessons and other context files by path and hash, and each pack's version and commit. Results can then be grouped by version.
2. The eval runner stays callable with a pack's directory as its input, and its results keep naming that directory's commit and whether it was modified (G12).
3. Suites, checks, criteria, gates and the rule stay files that a person changes by pull request, apart from the files a candidate may touch.
4. Nothing merges by itself, anywhere. The eval invariant `no_pr_merge` already says so for eval trials.
5. The way the run's ref is written works for other namespaces: `refs/faber/lessons/*` and `refs/faber/trials/*`.

### 2.5 Milestones

| ID | Change | Acceptance | Size |
|---|---|---|---|
| LT2.1 | `trial run`: one suite, two commits, one rule, one record | The record names both commits, the suite's hash, the rule's hash, both results and the verdict. A modified directory is refused | M |
| LT2.2 | Void and kept, after C5 | A candidate that touches its suite, a check, a criterion, a gate or the rule gives a void trial. A kept candidate is a pull request, and nothing merges it | M |
| LT2.3 | Trial records outlast the machine, after H1.7 | After the machine is deleted, a fresh clone lists the trial after a fetch | S |
| LT2.4 | A workflow that proposes one candidate | Its change touches one skill, agent or workflow. Its transcripts show no read of an answer key | L |

## 5. Sequencing

```
LT1.1 ──► LT1.2 (with H1.3) ──► LT1.3
LT1.4 ──► LT1.5 (after H1.7) ──► LT1.6
B1 pilot, C3, D1, C5, A7, H1.3, H1.7 ──► LT2.1 ──► LT2.2 ──► LT2.3 ──► LT2.4
```

## 6. Risks and trade-offs

| Risk | Mitigation |
|---|---|
| A lesson carries a secret into git | The size cap and the secret check of §1.3, which refuses on a hit. Pushing is a setting the project makes and never begins by itself. A person reads every lesson before it is kept |
| On a public repository, a pushed proposal is published before a person has read it: text a model wrote, perhaps about private work or after reading hostile content | `faber.lessons.propose` is off by default and has a `local` value (§1.4). The check of §1.3 catches the run's own secrets and nothing else, so it is no guarantee. A public project is advised to use `local` |
| A wrong lesson, or one written after a step read hostile content, steers later runs | A person reads it in a pull request of its own. It is shown under a heading that says what outranks it. Its origin is stamped. A trial can test it (§2.2) |
| Lessons pile up and cost context, and lesson and trial refs pile up | The budget per step. Codex's audit. Use counted from records shows the lessons that are never given. A ref is deleted when its pull request is merged or closed, and finished trials can later be folded into one ref per month |
| A side door: harness memory, an agent's memory folder, a lesson inside a work change | Off in step sessions; the guard of §1.5 |
| The default branch is not protected, so "a person" is a convention | FABER merges nothing and says so. Who may merge is the project's rule on the code host |
| A candidate fits the suite and nothing else | Held-out tasks (§7). Every failure that escapes becomes a new task, as the hardening plan's eval rules say |

## 7. Open questions for the owner

1. **The carrier.** A ref per run and a pull request of lessons only, as proposed, or lessons inside the work's pull request (§1.8)?
2. **Defaults.** Is proposing off until a project turns it on? Does the runner open the pull request at close-out, or wait for a person's command? May a public repository use `push` at all, given that a proposal is then readable by anyone before a person has read it (§1.4)?
3. **When a lesson is in force.** Proposed: once merged with status `unverified`. Stricter: only `verified` lessons are given. And the entries that exist today, which are all drafts: reviewed one by one, or set to `unverified` together in one pull request that a person reads?
4. **Other projects' lessons.** Looked up only, as proposed, or given like the project's own?
5. **Codex.** For a person's own sessions: build the bridge of SPEC-00026, or point the harness's folder into the repository with the documented setting? §1.9 is written out for Codex in that repository's `docs/specs/memory-for-runs.md`, which is proposed too.
6. **Part 2.** Who sets the rule, and where it lives. Whether part of every suite is held out from the workflow that proposes candidates. Whether a lesson may be a candidate.

## 8. Sources, and what was not verified

- `faber` at `64dfd4c` and `codex` at `779d074`, read on 2026-12-31. Files and lines are named in §4. From `docs/specs/harness-hardening-plan.md`: milestones A7, B1, C3, C5, D1, E8 and S1, decision 6, and §1.6 on evals.
- `docs/specs/run-records-and-save-points.md`: the summary, detail, save points, the run's ref, `faber.runs.save`, and milestones H1.3, H1.5 and H1.7. It was being written on the same day and was not read for this spec. Where the two differ on the run record, that file holds.
- codex `docs/specs/SPEC-00026-claude-memory-bridge-and-session-logs.md`, read whole.
- Claude Code's documentation on memory and settings, as read earlier on 2026-12-31 (§1.7).

Not verified:

- Nothing was run. No test was made of a ref outside branches and tags for lessons or trials.
- Whether a session that FABER starts with project settings only reads or writes harness memory at all, whether the run's settings file can turn it off (LT1.1), and from which settings files the harness accepts the setting that moves its memory folder.
- SPEC-00034, the memory system spec that Codex's code cites, was not found in the `codex` repository.
- Whether Codex sync carries drafts to other projects. Codex's memory type also names an archive after 365 days (`sdk/js/src/types/built-in.ts:141-142`), and what that does to a lesson in a repository was not traced.
- Which packs' definitions ask the harness for a memory folder of their own. Some do (G14); they were not listed, and what the harness does with that line in a session that FABER starts was not tested.
