# FABER Workflow Runner — Phase 1 Initialization Details

This document contains the full initialization protocol. Read it at the start of Phase 1.
After reading, execute the steps below in order.

---

## Bootstrap Progress Tracking

Initialize progress tracking before any work begins so all steps are visible:

Create progress tracking entries for each initialization step:
1. Resolve plan ID
2. Validate plan
3. Load orchestration protocol
4. Load plan and initialize state
5. Track active workflow
6. Initialize workflow steps

Mark each entry as `in_progress` → `completed` as its step executes.

---

## Step 1.1: Parse Arguments and Resolve Plan ID

```javascript
const raw = "$ARGUMENTS";
const tokens = raw.trim().split(/\s+/).filter(Boolean);
const args = [];
const flags = {};
for (let i = 0; i < tokens.length; i++) {
  if (tokens[i].startsWith('--')) {
    const flag = tokens[i];
    if (['--force-new', '--worktree', '--resume-batch'].includes(flag)) {
      flags[flag] = true;
    } else if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) {
      flags[flag] = tokens[++i];
    } else {
      flags[flag] = true;
    }
  } else {
    args.push(tokens[i]);
  }
}

const arg = args[0] || null;
const resume_run_id = flags['--resume'] || null;
const force_new = !!flags['--force-new'];
const phase_filter = flags['--phase'] || null;
const step_filter = flags['--step'] || null;
const auto_worktree = !!flags['--worktree'];
const resume_batch = !!flags['--resume-batch'];
const workflow_override = flags['--workflow'] || null;
const autonomy_override = flags['--autonomy'] || null;
```

**Resolve plan_id from argument:**

```javascript
let plan_id;
if (!arg) {
  console.error("Error: Missing required argument: <work-id|plan-id>");
  return;
}

if (/^\d+$/.test(arg)) {
  const work_id = arg;
  // Invoke the fractary-repo-issue-fetch skill to get issue details
  const issueResult = invoke fractary-repo-issue-fetch with: --ids ${work_id} --format json
  const issueData = JSON.parse(issueResult);
  if (!issueData.success || !issueData.issues?.length) {
    console.error(`Error: Issue #${work_id} not found`);
    return;
  }
  const issue = issueData.issues[0];
  plan_id = extractPlanIdFromIssue(issue);

  if (!plan_id) {
    console.log(`→ No existing plan for #${work_id}. Auto-planning...`);
    // --json prints only the result JSON on stdout, and asks for no confirmation.
    // --force-new plans afresh: the issue names no plan.
    let planCmd = `fractary-faber workflow-plan ${work_id} --json --force-new`;
    if (workflow_override) planCmd += ` --workflow ${workflow_override}`;
    if (autonomy_override) planCmd += ` --autonomy ${autonomy_override}`;
    // The CLI writes warnings and errors to stderr. Keep them out of the JSON:
    // send stderr to a file (`${planCmd} 2>"$PLAN_ERR"`, with PLAN_ERR=$(mktemp)),
    // and parse stdout alone.
    const { exitCode, stdout, stderr } = run: planCmd
    if (exitCode !== 0) {
      // A command error: stderr holds {"status":"error","error":{"code","message"}}
      console.error(`Error: Auto-planning #${work_id} failed: ${stderr}`);
      return;
    }
    // A work item that fails to plan is reported in results[].error, with exit code 0
    const result = JSON.parse(stdout).results?.[0];
    if (!result || result.error || !result.planId) {
      console.error(`Error: Auto-planning #${work_id} failed: ${result?.error || 'the CLI returned no plan'}`);
      return;
    }
    plan_id = result.planId;
  }
} else {
  plan_id = arg;
}

// Helper: extract plan_id from issue comments or body
function extractPlanIdFromIssue(issue) {
  const patterns = [
    /\*\*Plan ID[:\*]*\*?\s*`([^`]+)`/,
    /🤖\s*(?:\*\*)?Workflow [Pp]lan [Cc]reated(?:\*\*)?\s*:\s*(\S+)/,
    /🤖 Workflow plan created: (\S+)/
  ];
  function findPlanId(text) {
    if (!text) return null;
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) return match[1];
    }
    return null;
  }
  if (issue.comments) {
    for (let i = issue.comments.length - 1; i >= 0; i--) {
      const planId = findPlanId(issue.comments[i].body);
      if (planId) return planId;
    }
  }
  return findPlanId(issue.body || issue.description);
}
```

**Validation:**
- Plan file must exist at `.fractary/faber/runs/{plan_id}/plan.json`
- Cannot specify both `--phase` and `--step` simultaneously

**Filter processing:**
```javascript
const phaseFilter = phase_filter ? phase_filter.split(',').map(p => p.trim()) : null;
const stepFilter = step_filter ? step_filter.split(',').map(s => s.trim()) : null;
if (phaseFilter && stepFilter) { console.error("Error: Cannot specify both --phase and --step"); return; }
```

---

## Step 1.2: Load Orchestration Protocol

YOU MUST READ THE ORCHESTRATION PROTOCOL INTO YOUR CONTEXT. It is your operating manual.

```bash
PROTOCOL_FILE=$(bash -c '
  for candidate in \
    "$HOME/.pi/agent/git/github.com/fractary/faber/plugins/faber/scripts/find-plugin-root.sh" \
    "$(find "$PWD" -maxdepth 5 -path "*/.pi/git/github.com/fractary/faber/plugins/faber/scripts/find-plugin-root.sh" 2>/dev/null | head -1)" \
    "${CLAUDE_MARKETPLACE_ROOT:+${CLAUDE_MARKETPLACE_ROOT}/fractary-faber/plugins/faber/scripts/find-plugin-root.sh}" \
    "$HOME/.claude/plugins/marketplaces/fractary-faber/plugins/faber/scripts/find-plugin-root.sh"; do
    if [[ -f "$candidate" ]]; then source "$candidate"
      echo "${FRACTARY_PACKAGE_ROOT}/plugins/faber/docs/workflow-orchestration-protocol.md"
      exit 0
    fi
  done
  echo "ERROR: Cannot locate fractary/faber package" >&2; exit 1
')
Read the protocol file at ${PROTOCOL_FILE}
PLUGIN_DIR="${PROTOCOL_FILE%/docs/workflow-orchestration-protocol.md}"
PLUGIN_VERSION=$(jq -r '.version' "$PLUGIN_DIR/.claude-plugin/plugin.json")
```

Keep `PLUGIN_DIR` (the installed `plugins/faber` folder): later steps run the plugin's scripts from it, since paths such as `plugins/faber/...` only exist inside the faber repository.

The protocol contains: core principles, execution loop, state management, event emission, all 4 guards, result handling, retry logic, autonomy gates.

---

## Step 1.3: Load Plan and Initialize State

```javascript
const planPath = `.fractary/faber/runs/${plan_id}/plan.json`;
const planContent = read the file at planPath;
const fullPlan = JSON.parse(planContent);
const workflow = fullPlan.workflow;
const workItems = fullPlan.items;
const autonomy = fullPlan.autonomy || "guarded";
const work_id = workItems.length === 1 ? workItems[0].work_id : null;
const source_id = work_id;

// Names this session as the writer of the state file: what it records is self-reported
const sessionWriter = { name: "session", version: PLUGIN_VERSION };

// Compute state path
function getStatePath(runId) {
  const runMarker = '-run-';
  const idx = runId.lastIndexOf(runMarker);
  if (idx === -1) throw new Error(`Invalid run_id: ${runId}`);
  const planId = runId.substring(0, idx);
  const suffix = runId.substring(idx + runMarker.length);
  return `.fractary/faber/runs/${planId}/state-${suffix}.json`;
}

// Auto-resume detection (if --resume not explicit and --force-new not set)
if (!resume_run_id && !force_new) {
  const planDir = `.fractary/faber/runs/${plan_id}`;
  // Search for existing state files in the plan directory
  const stateFiles = find files matching `${planDir}/state-*.json`
  const incompleteRuns = [];
  for (const statePath of stateFiles) {
    try {
      const state = JSON.parse(read the file at statePath);
      if (state.status === "in_progress" || state.status === "failed") incompleteRuns.push(state);
    } catch { continue; }
  }
  if (incompleteRuns.length > 0) {
    incompleteRuns.sort((a, b) => new Date(b.started_at) - new Date(a.started_at));
    resume_run_id = incompleteRuns[0].run_id;
    console.log(`✓ Auto-resuming run: ${resume_run_id}`);
  }
}

// If resuming:
let runId, statePath, state;
if (resume_run_id) {
  runId = resume_run_id;
  statePath = getStatePath(runId);
  state = JSON.parse(read the file at statePath);
  // The run may be one that workflow-execute started. Take it over before any step runs,
  // and leave every other field as it is, record_version too
  if (state.writer?.name !== sessionWriter.name || state.writer?.version !== sessionWriter.version) {
    state.writer = sessionWriter;
    Write the state JSON to {statePath}
  }
  // Restore workflow from state if saved
  // Set eventRunId for event routing (split on the last "-run-": plan IDs may contain it)
  const runSuffix = runId.substring(runId.lastIndexOf('-run-') + '-run-'.length);
  const eventRunId = `${plan_id}/${runSuffix}`;
  // Runs started by older versions may lack the event log directory
  Run: mkdir -p ".fractary/faber/runs/${plan_id}/${runSuffix}/events"
  console.log(`✓ Resuming run: ${runId}`);
} else {
  // New run
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5) + 'Z';
  runId = `${plan_id}-run-${timestamp}`;
  statePath = getStatePath(runId);
  const eventRunId = `${plan_id}/${timestamp}`;

  // No record_version: only the CLI's runner writes version 1
  const initialState = {
    writer: sessionWriter,
    run_id: runId,
    plan_id: plan_id,
    work_id: work_id,
    workflow_id: workflow.id,
    status: "in_progress",
    current_phase: null,
    current_step_id: null,
    phases: {},
    steps_completed: [],
    artifacts: {},
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  // Initialize phases in state. A phase the plan disables is recorded as
  // skipped with enabled: false and no steps, so the completion checks
  // (`fractary-faber runs verify-complete` and the verifier) do not wait on it.
  for (const phaseName of Object.keys(workflow.phases)) {
    if (workflow.phases[phaseName].enabled === false) {
      initialState.phases[phaseName] = { status: "skipped", enabled: false, steps: {}, retry_count: 0 };
      continue;
    }
    initialState.phases[phaseName] = { status: "pending", steps: {}, retry_count: 0 };
    const phaseSteps = workflow.phases[phaseName].steps || [];
    for (const step of phaseSteps) {
      initialState.phases[phaseName].steps[step.id] = { status: "pending" };
    }
  }

  // Create the run's event log directory. The event tool writes to
  // runs/{plan_id}/{run_suffix}/events and does not create it.
  Run: mkdir -p ".fractary/faber/runs/${plan_id}/${timestamp}/events"
  Write the initial state JSON to {statePath}
  state = initialState;
  console.log(`✓ State initialized: ${statePath}`);
}
```

---

## Step 1.4: Track Active Workflow

```javascript
const activeRunIdPath = `.fractary/faber/runs/.active-run-id`;
let existingRunId = null;
try { existingRunId = (read the file at activeRunIdPath).trim(); } catch {}

if (existingRunId && existingRunId !== runId) {
  if (batch_mode) {
    console.log(`→ Batch mode: switching active workflow from ${existingRunId} to ${runId}`);
  } else {
    // Show conflict warning and ask user (or auto-create worktree if --worktree flag set)
    // See SKILL.md CRITICAL_RULES for worktree conflict handling details
    console.warn(`⚠️  Active workflow conflict: ${existingRunId}`);
    if (auto_worktree) {
      console.log("→ --worktree: Use CLI to create worktree: faber plan --work-id <id>");
      throw new Error("Use CLI for worktree creation");
    }
    // Ask the user: "Active workflow conflict. Take over this worktree?" with options: Take over / Cancel
    if (user chose "Cancel") throw new Error("User cancelled due to active workflow conflict");
  }
}

Write the runId to {activeRunIdPath}
console.log(`✓ Active workflow tracked: ${runId}`);
```

---

## Step 1.4b: Post Workflow Start Comment

```
if (work_id) {
  try {
    const enabledPhases = Object.keys(workflow.phases).filter(p => workflow.phases[p].enabled !== false).join(" → ");
    // Invoke the fractary-work-issue-comment skill to post a start comment
    Post comment to issue #{work_id}:
      "🚀 **FABER Workflow Started**\n\n**Run ID:** `{runId}`\n**Workflow:** `{workflow.id}`\n**Autonomy:** {autonomy}\n**Phases:** {enabledPhases}"
  } catch (error) { console.warn(`⚠️  Could not post start comment: ${error.message}`); }
}
```

---

## Step 1.5: Connect Event System

```
Locate the FABER event emission tool (fractary_faber_event_emit).
Emit a workflow_start event with:
  run_id: {eventRunId}
  type: "workflow_start"
  metadata: { plan_id, run_id: runId, workflow_id: workflow.id, work_id }
LOG "✓ Event system ready"
```

---

## Step 1.6: Apply Phase/Step Filters

```javascript
if (phaseFilter) {
  for (const phaseName of Object.keys(workflow.phases)) {
    if (!phaseFilter.includes(phaseName)) workflow.phases[phaseName].enabled = false;
  }
}
if (stepFilter) {
  // Validate step IDs exist, then filter steps array
  for (const phaseName of Object.keys(workflow.phases)) {
    const phase = workflow.phases[phaseName];
    if (!phase.enabled) continue;
    phase.steps = (phase.steps || []).filter(s => stepFilter.includes(s.id));
    if (phase.steps.length === 0) phase.enabled = false;
  }
}
```

---

## Step 1.7: Initialize Workflow Step Progress Tracking

```
Create progress tracking entries for each workflow step:

stepTaskIds = {} // map: "phase:step_id" → tracking entry ID
stepCount = 0
FOR EACH phase IN workflow.phases (where enabled):
  FOR EACH step IN phase.steps:
    Create a progress entry: "[{phaseName}] {step.name} ({step.id})"
    Store the entry ID in stepTaskIds["{phaseName}:{step.id}"]
    stepCount++

Mark the "Initialize workflow steps" bootstrap entry as completed
LOG "✓ Progress tracking initialized. Total steps: {stepCount}"
```

Tag each progress entry with a key like `{phaseName}:{step.id}` to enable reliable reconstruction after context compaction.

---

## Step 1.7b: Validate Step ID Prefix Convention

```
try {
  Run: bash "{PLUGIN_DIR}/skills/fractary-faber-run-manager/scripts/validate-plan-step-ids.sh" --plan-file "{planPath}"
  IF exit code != 0:
    WARN "⚠️  STEP ID PREFIX VIOLATIONS: {output}"
    WARN "Steps with wrong prefix will be silently skipped by prefix-based orchestrators. Iterate plan.json directly."
  ELSE:
    LOG "✓ Step ID prefix convention validated"
} catch { WARN "⚠️  Step ID validation skipped" }
```

> **GIT-REVERSION WARNING:** Active state files live in the git-tracked tree. A `git pull` during an active workflow can silently revert state. If you run `git pull` mid-workflow: run `bash "{PLUGIN_DIR}/skills/fractary-faber-workflow-run-verifier/scripts/validate-state-integrity.sh" --run-id <run-id>` to verify state vs event log before continuing.
