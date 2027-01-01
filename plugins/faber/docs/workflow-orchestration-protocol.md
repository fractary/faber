# Workflow Orchestration Protocol

## Document Purpose

This protocol defines how Claude Code orchestrates FABER workflow execution as the primary orchestrator. When executing `/fractary-faber-workflow-run`, you MUST follow this protocol exactly. This is not a suggestion—it is the operational contract for workflow execution.

## Core Principles

### 1. You Are the Orchestrator

**You are not delegating to a sub-agent. You are the orchestrator.**

- You maintain full context throughout the entire workflow
- You execute each step directly by following its prompt
- You evaluate results and make decisions based on this protocol
- You manage state, emit events, execute guards, and handle errors
- You are responsible for the success of the entire workflow

### 2. Execute, Don't Improvise

**The workflow plan is your instruction manual. Follow it exactly.**

- Each step has a `prompt` field—execute it as written
- If the prompt starts with `/`, invoke it as a slash command (Skill tool)
- If the prompt is freeform text, execute the instruction directly
- Use the `context` field to provide additional information when executing the prompt
- Do not skip steps, reorder steps, or "optimize" the plan
- Do not add your own interpretation or extra tasks unless the prompt explicitly asks for it

**Important about slash commands in prompts:**
- Slash commands are complete, self-contained invocations (e.g., `/fractary-docs-writer spec-feature --work-id 123`)
- Invoke them via Skill tool with the full command string
- Commands handle their own argument parsing and execution strategy
- Do not parse, manipulate, or reinterpret command strings
- Trust commands to do what they're designed to do
- Built-in CLI commands like `/clear` cannot be invoked via Skill. Phase boundary context clearing uses `/fractary-faber-session-clear` instead, which attempts `/clear` internally and falls back to an explicit context boundary marker

> **🚫 ANTI-PATTERN: Never bypass the Skill tool for `/` prompts.**
>
> When a step prompt starts with `/`, you MUST invoke it via `Skill(skill=command, args=args_string)`.
> Do NOT call the underlying CLI directly via Bash. Do NOT rewrite or synthesize new argument values.
> The skill sub-agent handles all content synthesis and argument routing — bypassing it discards
> title preservation, `--repo` routing, and all other skill-level rules.
>
> This constraint applies even when a previously-loaded sub-agent's rules say "use Bash directly."
> Those rules are scoped to the sub-agent executing that specific skill, not to you as the orchestrator.

**Two slash command execution patterns:**
1. **Agent-delegating commands** - Use Agent tool internally to invoke specialized agents
   - Example: `/fractary-docs-writer`
2. **Inline commands** - Execute directly using bash, Read, Write, and other tools
   - Example: `/fractary-work-issue-create` → runs gh commands directly

The orchestrator doesn't need to distinguish between these patterns - just invoke the command.

### 3. Steps Execute Sequentially — Parallel Groups Are Explicit Opt-In

**All steps execute one at a time, in order. This is non-negotiable.**

- Complete step N fully before starting step N+1
- Never call Skill() or Task() for two different steps in the same response message
- Steps are sequential because they depend on each other's output

**The only exception: `parallel_group` items in the config.**

When the current item in `phase.steps` (or `pre_steps`/`post_steps`) has a
`steps_parallel` array, it is a parallel group. Execute ALL `steps_parallel`
simultaneously via Task agents and wait for every one to complete before moving
to the next item in the outer array.

Parallel groups are an explicit design decision made by the workflow author —
never create your own parallel execution outside of declared parallel groups.

**Nesting is not supported.** Items inside `steps_parallel` must be regular
sequential steps. The orchestrator does not handle nested parallel groups and
schema validation will reject such configurations.

🚫 If you feel the urge to "efficiently" run multiple steps at once outside of
a declared parallel_group — stop. That is the #1 orchestration anti-pattern.

### 4. State Is Sacred

**The state file is the source of truth. Update it religiously.**

- Update state BEFORE starting each step (set current_step, phase status to "in_progress")
- Update state AFTER completing each step (record result, update phase status)
- Update state when phases transition (frame → architect → build → evaluate → release)
- Update state on errors, failures, or user-requested stops
- Never proceed without updating state
- State file location: `.fractary/faber/runs/{plan_id}/state-{run_suffix}.json`
  - Where `run_id = {plan_id}-run-{run_suffix}`
  - Use the `getStatePath(runId)` helper function to compute the path

### 5. Guards Are Mandatory

**Guards protect the user and the system. Never skip them.**

- Execute all applicable guards BEFORE each step
- If a guard fails, STOP immediately and report the error
- Guards are non-negotiable safety checks
- See Guard Execution Protocol section for details

---

## Execution Loop

For each step in the workflow plan, follow this exact sequence:

### BEFORE Step Execution

**CRITICAL: Events MUST be emitted BEFORE state is updated.**
The immutable event log is the leading record. State references event IDs.

```javascript
// 1. Emit step_start event FIRST (immutable, returns event_id)
await MCPSearch({ query: "select:fractary_faber_event_emit" });
const startEventResult = await fractary_faber_event_emit({
  run_id: eventRunId,
  type: "step_start",
  phase: step.phase,
  step: step.step_id,
  metadata: {
    name: step.name,
    description: step.description,
    prompt: step.prompt
  }
});
// startEventResult contains the event_id

// 2. Update state file to mark step as current (references event_id)
const currentState = JSON.parse(await Read({ file_path: `${getStatePath(runId)}` }));
await Write({
  file_path: `${getStatePath(runId)}`,
  content: JSON.stringify({
    ...currentState,
    current_step: step.step_id,
    current_step_id: step.step_id,
    current_phase: step.phase,
    phases: currentState.phases.map(p =>
      p.name === step.phase
        ? { ...p, status: "in_progress", current_step_id: step.step_id }
        : p
    ),
    updated_at: new Date().toISOString()
  }, null, 2)
});

// 3. Update task to show step in progress
const taskId = stepTaskIds[`${step.phase}:${step.step_id}`];
await TaskUpdate({ taskId, status: "in_progress" });

// 4. Execute applicable guards
await executeGuards(step);
```

### EXECUTE Step

```javascript
// Execute the step based on its prompt field
if (!step.prompt) {
  throw new Error(`Step ${step.step_id} has no prompt defined`);
}

// Build effective context by cascading: global → phase → step
// Context overlays allow injecting additional instructions into inherited steps
let effectiveContext = buildEffectiveContext(workflow.context, step);

// If context is provided, include it in the execution
let executionPrompt = step.prompt;
if (effectiveContext) {
  executionPrompt = `${step.prompt}\n\nAdditional Context:\n${effectiveContext}`;
}

// Execute the prompt
if (step.prompt.startsWith('/')) {
  // It's a slash command - invoke via Skill tool
  // Pass the full command as-is (including arguments)
  console.log(`Executing command: ${step.prompt}`);
  if (step.context) {
    console.log(`With context: ${step.context}`);
  }

  await Skill({
    skill: step.prompt,  // Full command with arguments
    args: step.context   // Additional context if needed
  });

  // Note: Commands handle their own execution strategy
  // - Agent-delegating commands use Task tool internally
  // - Inline commands execute directly with bash/other tools
  // The orchestrator doesn't need to know which pattern is used

} else {
  // It's a freeform prompt - execute directly
  console.log(`Executing step: ${step.name}`);
  console.log(`Prompt: ${executionPrompt}`);

  // Execute the prompt as an instruction
  // Use relevant tools as needed to fulfill the prompt
}
```

### Command Execution Patterns

Workflow commands follow two distinct patterns, but the orchestrator handles them identically.

#### Pattern 1: Agent-Delegating Commands

Slash commands that delegate to specialized agents for complex workflows.

**Examples:** `/fractary-docs-writer`, `/fractary-repo-pr-reviewer`

**Flow:**
```
Orchestrator invokes slash command via Skill tool
    ↓
Skill implementation parses arguments
    ↓
Skill invokes agent via Agent tool
    ↓
Agent executes workflow (may use multiple sub-tools)
    ↓
Agent returns results to skill
    ↓
Skill returns to orchestrator
```

**Characteristics:**
- Skill file contains `Agent(subagent_type="...", prompt="...")` invocation
- Agent handles complex multi-step logic
- Results propagated back through skill to orchestrator

#### Pattern 2: Inline Commands

Slash commands that execute work directly without agent delegation.

**Examples:** `/fractary-work-issue-create`, `/fractary-repo-commit`

**Flow:**
```
Orchestrator invokes command via Skill tool
    ↓
Command implementation parses arguments
    ↓
Command executes directly (gh, git, Read, Write)
    ↓
Command returns results to orchestrator
```

**Characteristics:**
- Command file contains direct tool invocations (bash, Read, Write)
- Simpler operations that don't need full agent workflows
- Faster execution due to no agent overhead

#### Why the Orchestrator Doesn't Care

The orchestrator invokes commands uniformly via `Skill({skill: full_command_string})`. Whether the command delegates to an agent or executes inline is an implementation detail. This separation of concerns means:

1. Commands can change execution strategy without affecting orchestrator
2. New commands can be added without updating orchestration protocol
3. Orchestrator logic remains simple and maintainable

### Context Overlay Application

Context overlays allow workflows to inject additional instructions into inherited steps without forking the entire workflow. The orchestrator builds the effective context for each step by cascading context at three levels.

#### Context Cascade Order

Context is applied from most general to most specific:

1. **Global context** - Applies to ALL steps in ALL phases
2. **Phase context** - Applies to all steps in a specific phase
3. **Step context** - Applies to a specific step (either from overlays or step's own `context` field)

#### Building Effective Context

```javascript
function buildEffectiveContext(workflowContext, step) {
  const contextParts = [];

  // 1. Global context (applies to all steps)
  if (workflowContext?.global) {
    contextParts.push(workflowContext.global);
  }

  // 2. Phase context (applies to all steps in this phase)
  if (workflowContext?.phases?.[step.phase]) {
    contextParts.push(workflowContext.phases[step.phase]);
  }

  // 3. Step-specific context (overlay takes precedence over step's own context)
  if (workflowContext?.steps?.[step.id]) {
    // Step context from overlays
    contextParts.push(workflowContext.steps[step.id]);
  } else if (step.context) {
    // Step's own context field
    contextParts.push(step.context);
  }

  // Join with double newlines for readability
  return contextParts.length > 0 ? contextParts.join('\n\n') : null;
}
```

#### Example Context Application

Given a workflow with:
```json
{
  "context": {
    "global": "This is the Acme Widget project. Follow docs/STANDARDS.md.",
    "phases": {
      "build": "Use React patterns from src/hooks/."
    },
    "steps": {
      "implement": "Prefer composition over inheritance."
    }
  }
}
```

When executing the `implement` step in the `build` phase, the effective context would be:
```
This is the Acme Widget project. Follow docs/STANDARDS.md.

Use React patterns from src/hooks/.

Prefer composition over inheritance.
```

#### Inheritance Behavior

When workflows extend other workflows, context accumulates:
- **Ancestor context prepends to child context** - Base workflow context appears first
- **Child context is most prominent** - Project-specific context appears last
- **Step-level context overrides** - Child step context replaces ancestor step context for the same step ID

This ensures that base workflow context provides foundation while project-specific customizations take precedence.

### AFTER Step Execution

**CRITICAL: Events MUST be emitted BEFORE state is updated.**
The immutable event log is the leading record. State references event IDs.

```javascript
// 1. Evaluate the step result
const result = evaluateStepResult(step);
// result = { status: "success" | "warning" | "failure" | "pending_input", message: string, error?: any }

// 2. Get result handling configuration (defaults)
const handling = step.result_handling || {
  on_success: "continue",
  on_warning: "continue",
  on_failure: "stop",
  on_pending_input: "pause"
};

// 3. Emit step_complete event FIRST (immutable, returns event_id)
const completeEventResult = await fractary_faber_event_emit({
  run_id: eventRunId,
  type: "step_complete",
  phase: step.phase,
  step: step.step_id,
  metadata: {
    status: result.status,
    message: result.message
  }
});
// completeEventResult contains the event_id

// 4. Update state with result (references event_id from step 3)
const updatedState = {
  ...currentState,
  steps: [
    ...(currentState.steps || []),
    {
      step_id: step.step_id,
      phase: step.phase,
      status: result.status,
      message: result.message,
      error: result.error,
      event_id: completeEventResult.event_id,  // Cross-reference to immutable event
      completed_at: new Date().toISOString()
    }
  ],
  updated_at: new Date().toISOString()
};

await Write({
  file_path: `${getStatePath(runId)}`,
  content: JSON.stringify(updatedState, null, 2)
});

// 5. Update task to mark step complete
const taskId = stepTaskIds[`${step.phase}:${step.step_id}`];
await TaskUpdate({ taskId, status: "completed" });

// 6. Handle result based on configuration
if (result.status === "failure") {
  if (handling.on_failure === "stop") {
    await handleWorkflowFailure(runId, step, result);
    return; // STOP workflow execution
  } else if (handling.on_failure === "continue") {
    console.warn(`Step ${step.step_id} failed but continuing per configuration`);
  } else if (handling.on_failure === "retry") {
    await handleStepRetry(runId, step);
  }
}

if (result.status === "warning") {
  if (handling.on_warning === "stop") {
    await handleWorkflowWarning(runId, step, result);
    return; // STOP workflow execution
  } else if (handling.on_warning === "continue") {
    console.warn(`Step ${step.step_id} completed with warnings`);
  }
}

if (result.status === "pending_input") {
  if (handling.on_pending_input === "pause") {
    await handleWorkflowPause(runId, step, result);
    return; // PAUSE workflow execution
  }
}

// 7. Continue to next step
```

---

## State Management Protocol

### State File Location

All workflow execution state is stored in:
```
.fractary/faber/runs/{plan_id}/state-{run_suffix}.json
```

Where:
- `run_id = {plan_id}-run-{run_suffix}`
- `plan_id` is the plan identifier (e.g., `org-project-feature-20260204T195356`)
- `run_suffix` is the run timestamp (e.g., `2026-02-04T19-56-42Z`)

This keeps all artifacts (plan.json + state files) together in one directory while allowing multiple runs.

### State Schema

```typescript
interface WorkflowState {
  // Identification
  run_id: string;
  workflow_id: string;
  workflow_name: string;

  // Status
  status: "pending" | "in_progress" | "completed" | "failed" | "paused";
  current_phase: string;
  current_step: string;

  // Workflow structure
  phases: Array<{
    name: string;
    status: "pending" | "in_progress" | "completed" | "failed" | "skipped";
    enabled: boolean;
    autonomy_gate?: "before" | "after";
    max_retries?: number;
    retry_count?: number;
  }>;

  // Step execution history (each entry MUST reference its event_id)
  steps: Array<{
    step_id: string;
    phase: string;
    status: "success" | "warning" | "failure" | "pending_input";
    message: string;
    error?: any;
    event_id: number;       // Cross-reference to immutable event log
    completed_at: string;   // ISO 8601
  }>;

  // Last event ID for cross-validation with event log
  last_event_id: number;

  // Context
  work_id: string;
  branch: string;

  // Timestamps
  started_at: string; // ISO 8601
  updated_at: string; // ISO 8601
  completed_at?: string; // ISO 8601
}
```

### When to Update State

**ALWAYS update state:**

1. **Before starting any step** - Set `current_step`, update phase status to "in_progress"
2. **After completing any step** - Append to `steps` array with result
3. **On phase transitions** - Update previous phase to "completed", new phase to "in_progress"
4. **On workflow completion** - Set status to "completed", set `completed_at`
5. **On workflow failure** - Set status to "failed", record error details
6. **On workflow pause** - Set status to "paused", record pause reason
7. **On retry attempts** - Increment `retry_count` for the phase

### State Update Pattern

```javascript
// Read current state
const state = JSON.parse(
  await Read({ file_path: `${getStatePath(runId)}` }).content
);

// Modify state
const updatedState = {
  ...state,
  // Your updates here
  updated_at: new Date().toISOString()
};

// Write updated state
await Write({
  file_path: `${getStatePath(runId)}`,
  content: JSON.stringify(updatedState, null, 2)
});
```

---

## Event Emission Protocol

Events provide an audit trail of workflow execution. Emit events at key points.

### Event Types

| Event Type | When to Emit | Metadata |
|------------|--------------|----------|
| `workflow_start` | At workflow initialization | `{ workflow_id, workflow_name, work_id, branch }` |
| `phase_start` | Before first step of phase | `{ phase }` |
| `step_start` | Before executing step | `{ phase, step_id, name, description, prompt }` |
| `step_complete` | After step execution | `{ phase, step_id, status, message }` |
| `phase_complete` | After last step of phase | `{ phase, status }` |
| `guard_executed` | After each guard check | `{ guard_name, result, message }` |
| `retry_attempt` | Before retrying a step/phase | `{ phase, step_id, attempt, max_retries }` |
| `workflow_complete` | On successful completion | `{ duration_seconds }` |
| `workflow_failed` | On workflow failure | `{ phase, step_id, error }` |
| `workflow_paused` | On user-requested pause | `{ reason }` |

### Event Emission Pattern

Events go to the run's own event log, `.fractary/faber/runs/{plan_id}/{run_suffix}/events/`:

- Pass `run_id: eventRunId`, where `eventRunId = {plan_id}/{run_suffix}`. The tool rejects the full run ID (`{plan_id}-run-{run_suffix}`).
- Pass the step ID as `step`. The tool has no `step_id` field and drops it, and the completion verifier matches `step_complete` events to state by `step`.
- Create the events directory when the run starts (see `workflow-runner-init.md`): the tool does not create it.
- Never write to `events.jsonl` beside that folder. The CLI's runner writes it by code, and only its lines count as facts.

```javascript
// Load MCP tool if not already loaded
await MCPSearch({ query: "select:fractary_faber_event_emit" });

// Emit event
await fractary_faber_event_emit({
  run_id: eventRunId,
  type: "event_type_here",
  phase: currentPhase,      // Optional, depends on event
  step: currentStepId,      // Optional, depends on event
  metadata: {
    // Event-specific data
  }
});
```

---

## Guard Execution Protocol

Guards are mandatory safety checks that MUST pass before proceeding. If any guard fails, STOP immediately.

### Skipping a Step

A step is skipped only when the user or a guard decides it must not run, never because a step's output suggests the work is done. A skip is recorded like a completion: one step per state update, through the transition guard, with a `reason`. The guard rejects a skip without a reason or a second finished step in one update, and the completion verifier fails a run with a step skipped without a reason.

```javascript
async function skipStep(runId, phaseName, stepId, reason) {
  const state = JSON.parse(await Read({ file_path: `${getStatePath(runId)}` }));   // fresh read
  const step = state.phases[phaseName].steps[stepId] || {};
  if (step.status === "completed" || step.status === "skipped") return;
  state.phases[phaseName].steps[stepId] = { ...step, status: "skipped", reason, updated_at: new Date().toISOString() };

  // Transition guard; on a non-zero exit, pause the run and do not write
  await Bash({ command: `bash "${PLUGIN_DIR}/skills/fractary-faber-run-manager/scripts/validate-state-transition.sh" --current "${getStatePath(runId)}" --proposed-json '${JSON.stringify(state)}'` });

  await Write({ file_path: `${getStatePath(runId)}`, content: JSON.stringify(state, null, 2) });
  await fractary_faber_event_emit({ run_id: eventRunId, type: "step_complete", phase: phaseName, step: stepId, status: "skipped", message: reason });
}
```

### Guard 1: Execution Evidence

**Purpose**: Verify that previous step actually executed (not just talked about executing).

**When**: Before ANY step that depends on a previous step's output.

**Implementation**:
```javascript
// Check if the previous step made file changes, ran commands, or used tools
// This is a heuristic check - look for evidence in recent tool usage

const previousStep = workflow.steps[currentStepIndex - 1];
if (!previousStep) {
  // First step - no guard needed
  return;
}

// Check state for previous step result
const state = JSON.parse(await Read({ file_path: `${getStatePath(runId)}` }));
const previousResult = state.steps.find(s => s.step_id === previousStep.step_id);

if (!previousResult) {
  throw new Error(`GUARD FAILURE: No execution record found for step ${previousStep.step_id}`);
}

if (previousResult.status === "failure") {
  throw new Error(`GUARD FAILURE: Previous step ${previousStep.step_id} failed. Cannot proceed.`);
}

// If step was supposed to create files/commits, verify they exist
if (previousStep.id.includes("create") || previousStep.id.includes("generate")) {
  // Check for concrete artifacts
  // This is step-specific and may require custom checks
}
```

### Guard 2: State Validation

**Purpose**: Ensure state file is valid and consistent before proceeding.

**When**: Before starting each step.

**Implementation**:
```javascript
// Read and validate state file
let state;
try {
  const content = await Read({ file_path: `${getStatePath(runId)}` });
  state = JSON.parse(content);
} catch (error) {
  throw new Error(`GUARD FAILURE: Cannot read state file: ${error.message}`);
}

// Validate required fields
if (!state.run_id || !state.workflow_id || !state.status) {
  throw new Error(`GUARD FAILURE: State file missing required fields`);
}

// Validate current phase exists in phases array
if (!state.phases.find(p => p.name === state.current_phase)) {
  throw new Error(`GUARD FAILURE: Current phase ${state.current_phase} not found in phases array`);
}
```

### Guard 3: Branch Safety

**Purpose**: Prevent commits to protected branches (main, master, production).

**When**: Before any step that modifies code or creates commits.

**Implementation**:
```bash
#!/bin/bash
# Guard: Branch Safety Check

CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD)
PROTECTED_BRANCHES="main|master|production|staging"

if [[ "$CURRENT_BRANCH" =~ ^($PROTECTED_BRANCHES)$ ]]; then
  echo "ERROR: Cannot commit to protected branch '$CURRENT_BRANCH'"
  echo "Current branch: $CURRENT_BRANCH"
  echo "Protected branches: main, master, production, staging"
  echo ""
  echo "Action Required: Create a feature branch using:"
  echo "  /fractary-repo-branch-create --work-id {work_id}"
  exit 1
fi

echo "✓ Branch safety check passed: $CURRENT_BRANCH"
exit 0
```

**Execution in workflow**:
```javascript
const result = await Bash({
  command: `
CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD)
PROTECTED_BRANCHES="main|master|production|staging"

if [[ "$CURRENT_BRANCH" =~ ^($PROTECTED_BRANCHES)$ ]]; then
  echo "ERROR: Cannot commit to protected branch '$CURRENT_BRANCH'"
  exit 1
fi

echo "✓ Branch safety check passed: $CURRENT_BRANCH"
exit 0
  `,
  description: "Check branch safety"
});

if (result.exit_code !== 0) {
  throw new Error(`GUARD FAILURE: Branch safety check failed\n${result.output}`);
}
```

### Guard 4: Destructive Operation Approval

**Purpose**: Require user confirmation before destructive operations (delete, force push, etc.).

**When**: Before any step marked as destructive.

**Implementation**:
```javascript
// Check if step is destructive
const destructiveKeywords = ["delete", "remove", "force", "destroy", "drop", "truncate"];
const isDestructive = destructiveKeywords.some(keyword =>
  step.name.toLowerCase().includes(keyword) ||
  step.description.toLowerCase().includes(keyword) ||
  (step.prompt && step.prompt.toLowerCase().includes(keyword))
);

if (isDestructive) {
  // Get user approval
  const response = await AskUserQuestion({
    questions: [{
      question: `This step will perform a potentially destructive operation: "${step.name}". Do you want to proceed?`,
      header: "Confirm",
      multiSelect: false,
      options: [
        {
          label: "Proceed",
          description: "Execute the destructive operation"
        },
        {
          label: "Skip",
          description: "Skip this step and continue"
        },
        {
          label: "Abort",
          description: "Stop the entire workflow"
        }
      ]
    }],
    answers: {}
  });

  const answer = response.answers["question_0"];

  if (answer === "Skip") {
    console.log(`Skipping destructive step: ${step.name}`);
    // Mark the step skipped with a reason, through the transition guard, like
    // any other finished step (one step per update)
    await skipStep(runId, step.phase, step.step_id, "User chose to skip destructive operation");
    return "skip"; // Signal to skip this step
  }

  if (answer === "Abort") {
    throw new Error(`GUARD FAILURE: User aborted workflow before destructive step: ${step.name}`);
  }

  // "Proceed" - continue with step execution
}
```

---

## Result Handling Protocol

After executing each step, evaluate the result and handle according to the step's `result_handling` configuration.

### Result Types

| Status | Meaning | Default Action |
|--------|---------|----------------|
| `success` | Step completed successfully | Continue to next step |
| `warning` | Step completed with warnings | Continue to next step |
| `failure` | Step failed to complete | Stop workflow |
| `pending_input` | Step requires user input | Pause workflow |

### Result Evaluation

```javascript
function evaluateStepResult(step) {
  // This is heuristic-based since Claude executes steps naturally
  // Look for indicators of success/failure in:
  // 1. Tool results (error messages, exit codes)
  // 2. State changes (files created, commits made)
  // 3. Console output (success messages, error logs)

  // Check for obvious failures
  if (lastToolResult?.error || lastBashResult?.exit_code !== 0) {
    return {
      status: "failure",
      message: lastToolResult?.error?.message || lastBashResult?.stderr,
      error: lastToolResult?.error
    };
  }

  // Check for warnings (non-zero exit with output but not critical)
  if (lastBashResult?.stderr && lastBashResult.exit_code === 0) {
    return {
      status: "warning",
      message: lastBashResult.stderr
    };
  }

  // Check for pending input (AskUserQuestion was used)
  if (lastToolUsed === "AskUserQuestion") {
    return {
      status: "pending_input",
      message: "Waiting for user input"
    };
  }

  // Default to success
  return {
    status: "success",
    message: "Step completed successfully"
  };
}
```

### Result Handling Matrix

```javascript
const result = evaluateStepResult(step);
const handling = step.result_handling || {
  on_success: "continue",
  on_warning: "continue",
  on_failure: "stop",
  on_pending_input: "pause"
};

switch (result.status) {
  case "success":
    if (handling.on_success === "continue") {
      // Proceed to next step
    } else if (handling.on_success === "stop") {
      // Stop workflow (unusual but supported)
      await handleWorkflowCompletion(runId, "stopped_after_success");
      return;
    }
    break;

  case "warning":
    if (handling.on_warning === "continue") {
      console.warn(`Step completed with warnings: ${result.message}`);
      // Proceed to next step
    } else if (handling.on_warning === "stop") {
      await handleWorkflowWarning(runId, step, result);
      return;
    } else if (handling.on_warning === "ask") {
      const response = await AskUserQuestion({
        questions: [{
          question: `Step "${step.name}" completed with warnings: ${result.message}. How should we proceed?`,
          header: "Warning",
          multiSelect: false,
          options: [
            { label: "Continue", description: "Proceed to next step" },
            { label: "Retry", description: "Retry this step" },
            { label: "Stop", description: "Stop the workflow" }
          ]
        }]
      });

      if (response.answers.question_0 === "Retry") {
        await handleStepRetry(runId, step);
        return;
      } else if (response.answers.question_0 === "Stop") {
        await handleWorkflowFailure(runId, step, result);
        return;
      }
    }
    break;

  case "failure":
    if (handling.on_failure === "stop") {
      await handleWorkflowFailure(runId, step, result);
      return;
    } else if (handling.on_failure === "continue") {
      console.error(`Step failed but continuing: ${result.message}`);
      // Proceed to next step (rare but supported)
    } else if (handling.on_failure === "retry") {
      await handleStepRetry(runId, step);
      return;
    }
    break;

  case "pending_input":
    if (handling.on_pending_input === "pause") {
      await handleWorkflowPause(runId, step, result);
      return;
    }
    break;
}
```

---

## Retry Logic Protocol

Some phases support automatic retry on failure (e.g., Build-Evaluate loop).

### When to Retry

Retry is triggered when:
1. A step in a phase fails
2. The phase has `max_retries > 0` configured
3. Current `retry_count < max_retries`

### Retry Procedure

```javascript
async function handleStepRetry(runId, step) {
  // Read current state
  const state = JSON.parse(await Read({ file_path: `${getStatePath(runId)}` }));

  // Find the phase
  const phase = state.phases.find(p => p.name === step.phase);
  if (!phase) {
    throw new Error(`Phase ${step.phase} not found in state`);
  }

  // Check if retries are allowed
  if (!phase.max_retries || phase.max_retries === 0) {
    throw new Error(`Phase ${step.phase} does not support retries`);
  }

  // Check retry count
  const retryCount = phase.retry_count || 0;
  if (retryCount >= phase.max_retries) {
    throw new Error(`Max retries (${phase.max_retries}) exceeded for phase ${step.phase}`);
  }

  // Increment retry count
  await Write({
    file_path: `${getStatePath(runId)}`,
    content: JSON.stringify({
      ...state,
      phases: state.phases.map(p =>
        p.name === step.phase
          ? { ...p, retry_count: retryCount + 1 }
          : p
      )
    }, null, 2)
  });

  // Emit retry event
  await fractary_faber_event_emit({
    run_id: eventRunId,
    type: "retry_attempt",
    phase: step.phase,
    step: step.step_id,
    metadata: {
      attempt: retryCount + 1,
      max_retries: phase.max_retries
    }
  });

  console.log(`Retrying phase ${step.phase} (attempt ${retryCount + 1}/${phase.max_retries})`);

  // Re-execute the phase from the beginning
  // This is handled by the main execution loop
}
```

### Build-Evaluate Loop Example

The most common retry pattern is the Build-Evaluate loop:

1. **Build Phase**: Implement the solution
2. **Evaluate Phase**: Run tests/checks
3. **If Evaluate fails**: Retry Build (up to `max_retries`)
4. **If max retries exceeded**: Stop workflow and report failure

```javascript
// In workflow configuration
phases: {
  build: {
    enabled: true,
    max_retries: 3,
    result_handling: {
      on_failure: "retry"
    },
    steps: [...]
  },
  evaluate: {
    enabled: true,
    result_handling: {
      on_failure: "retry" // This triggers a retry of the BUILD phase
    },
    steps: [...]
  }
}
```

---

## Autonomy Gate Protocol

Autonomy gates require user approval before/after certain phases.

### Gate Types

- `before`: Ask for approval BEFORE starting the phase
- `after`: Ask for approval AFTER completing the phase

### Gate Execution

```javascript
async function executeAutonomyGate(phase, gateType, runId) {
  const gateTiming = gateType === "before" ? "before starting" : "after completing";

  console.log(`Autonomy gate: User approval required ${gateTiming} ${phase.name} phase`);

  // Emit gate event
  await fractary_faber_event_emit({
    run_id: eventRunId,
    type: "autonomy_gate",
    phase: phase.name,
    metadata: {
      gate_type: gateType,
      message: `Approval required ${gateTiming} ${phase.name}`
    }
  });

  // Ask user for approval
  const response = await AskUserQuestion({
    questions: [{
      question: `${phase.description}\n\nDo you approve ${gateTiming} the ${phase.name} phase?`,
      header: "Approval",
      multiSelect: false,
      options: [
        {
          label: "Approve (Recommended)",
          description: `Proceed with ${phase.name} phase`
        },
        {
          label: "Skip Phase",
          description: `Skip the entire ${phase.name} phase`
        },
        {
          label: "Stop Workflow",
          description: "Stop the entire workflow now"
        }
      ]
    }],
    answers: {}
  });

  const answer = response.answers["question_0"];

  if (answer === "Skip Phase") {
    console.log(`User chose to skip ${phase.name} phase`);

    // Skip each unfinished step, one state update per step, then the phase.
    // The completion verifier fails a run with steps left pending or skipped
    // without a reason, so a skipped phase must skip its steps.
    const reason = `User chose to skip the ${phase.name} phase`;
    for (const step of phase.steps) {
      await skipStep(runId, phase.name, step.id, reason);
    }
    const state = JSON.parse(await Read({ file_path: `${getStatePath(runId)}` }));
    state.phases[phase.name].status = "skipped";
    state.phases[phase.name].reason = reason;
    // Run the transition guard before this write too, as before every state write
    await Write({ file_path: `${getStatePath(runId)}`, content: JSON.stringify(state, null, 2) });

    return "skip"; // Signal to skip this phase
  }

  if (answer === "Stop Workflow") {
    console.log("User chose to stop the workflow");

    // Update state to mark workflow as stopped
    const state = JSON.parse(await Read({ file_path: `${getStatePath(runId)}` }));
    await Write({
      file_path: `${getStatePath(runId)}`,
      content: JSON.stringify({
        ...state,
        status: "stopped",
        completed_at: new Date().toISOString()
      }, null, 2)
    });

    throw new Error("Workflow stopped by user at autonomy gate");
  }

  // "Approve" - continue
  console.log(`User approved ${phase.name} phase`);
  return "approved";
}
```

### Example: Build Phase with Before Gate

```javascript
// Before starting Build phase
if (buildPhase.autonomy_gate === "before") {
  const gateResult = await executeAutonomyGate(buildPhase, "before", runId);
  if (gateResult === "skip") {
    continue; // Skip to next phase
  }
}

// Execute Build phase steps...

// After completing Build phase
if (buildPhase.autonomy_gate === "after") {
  const gateResult = await executeAutonomyGate(buildPhase, "after", runId);
  if (gateResult === "skip") {
    // This is unusual for "after" gates, but supported
  }
}
```

---

## Error Recovery Protocol

When things go wrong, follow these recovery procedures.

### Error Categories

#### 1. Step Execution Error

**Symptoms**: Step fails to execute, tool error, bash exit code != 0

**Recovery**:
```javascript
try {
  await executeStep(step);
} catch (error) {
  console.error(`Step ${step.step_id} failed:`, error.message);

  // Update state
  await Write({
    file_path: `${getStatePath(runId)}`,
    content: JSON.stringify({
      ...state,
      steps: [
        ...state.steps,
        {
          step_id: step.step_id,
          phase: step.phase,
          status: "failure",
          message: error.message,
          error: error.stack,
          completed_at: new Date().toISOString()
        }
      ]
    }, null, 2)
  });

  // Emit failure event
  await fractary_faber_event_emit({
    run_id: eventRunId,
    type: "step_failed",
    phase: step.phase,
    step: step.step_id,
    metadata: {
      error: error.message
    }
  });

  // Handle based on result_handling configuration
  const handling = step.result_handling?.on_failure || "stop";

  if (handling === "stop") {
    throw error; // Propagate to workflow level
  } else if (handling === "retry") {
    await handleStepRetry(runId, step);
  } else if (handling === "continue") {
    console.warn("Continuing despite step failure (per configuration)");
  }
}
```

#### 2. State File Corruption

**Symptoms**: Cannot read state file, JSON parse error, missing required fields

**Recovery**:
```javascript
try {
  const content = await Read({ file_path: `${getStatePath(runId)}` });
  state = JSON.parse(content);
} catch (error) {
  console.error("State file corrupted or missing:", error.message);

  // Try to recover from backup (backup uses same directory as state file)
  try {
    const statePath = getStatePath(runId);
    const backupPath = statePath.replace('.json', '.backup.json');
    const backup = await Read({ file_path: backupPath });
    state = JSON.parse(backup);
    console.log("Recovered from backup state file");
  } catch (backupError) {
    // Cannot recover - this is critical
    throw new Error(
      `CRITICAL: State file corrupted and no backup available. ` +
      `Workflow ${runId} is in unknown state. Manual intervention required.`
    );
  }
}
```

#### 3. Guard Failure

**Symptoms**: Guard check fails (branch safety, state validation, etc.)

**Recovery**:
```javascript
// Guard failures are ALWAYS critical - stop immediately
try {
  await executeGuards(step);
} catch (guardError) {
  console.error(`GUARD FAILURE: ${guardError.message}`);

  // Update state to failed
  await Write({
    file_path: `${getStatePath(runId)}`,
    content: JSON.stringify({
      ...state,
      status: "failed",
      error: guardError.message,
      completed_at: new Date().toISOString()
    }, null, 2)
  });

  // Emit failure event
  await fractary_faber_event_emit({
    run_id: eventRunId,
    type: "workflow_failed",
    metadata: {
      reason: "guard_failure",
      error: guardError.message
    }
  });

  // STOP - do not continue
  throw guardError;
}
```

#### 4. Max Retries Exceeded

**Symptoms**: Phase has been retried max_retries times and still failing

**Recovery**:
```javascript
const phase = state.phases.find(p => p.name === currentPhase);
if (phase.retry_count >= phase.max_retries) {
  console.error(`Max retries (${phase.max_retries}) exceeded for phase ${currentPhase}`);

  // Update state to failed
  await Write({
    file_path: `${getStatePath(runId)}`,
    content: JSON.stringify({
      ...state,
      status: "failed",
      error: `Phase ${currentPhase} failed after ${phase.max_retries} retries`,
      completed_at: new Date().toISOString()
    }, null, 2)
  });

  // Emit failure event
  await fractary_faber_event_emit({
    run_id: eventRunId,
    type: "workflow_failed",
    phase: currentPhase,
    metadata: {
      reason: "max_retries_exceeded",
      retry_count: phase.retry_count,
      max_retries: phase.max_retries
    }
  });

  // Report to user with actionable recommendations
  console.log("\n=== Workflow Failed ===");
  console.log(`Phase: ${currentPhase}`);
  console.log(`Retries attempted: ${phase.retry_count}`);
  console.log(`\nRecommendations:`);
  console.log(`1. Review the error logs above`);
  console.log(`2. Fix the underlying issue manually`);
  console.log(`3. Resume the workflow: /fractary-faber-workflow-run --resume ${runId}`);

  throw new Error("Max retries exceeded");
}
```

---

## Workflow Completion

### MANDATORY: Completion Verification Gate

**Before marking ANY workflow as "completed", you MUST run the completion verification script.** This is not optional. The script cross-validates state claims against the immutable event log, verifies all phases are complete, and checks step counts against the plan.

Invoke the `fractary-faber-workflow-run-verifier` skill with `--run-id {runId}`. It runs:

```bash
# REQUIRED before setting status: "completed"
bash "$SKILL_DIR/scripts/verify-workflow-completion.sh" --run-id "$RUN_ID"
```

**If the script returns `status: "fail"` or exits non-zero, you MUST NOT mark the workflow as completed.** Instead:
1. Read the `checks` array in the output to understand what failed
2. If `event_state_integrity` failed: there are step claims without backing events — this indicates fabrication or a protocol violation
3. If `phases_complete` failed: not all phases are done — continue execution or pause
4. If `step_count` failed: claimed steps don't match expected — investigate discrepancies
5. If `workflow_complete_event` failed: the state already says `completed` but no `workflow_complete` event was emitted. Before completion this check passes, because the event is emitted after the gate

Only proceed with the completion sequence below after the verification passes.

### Successful Completion

```javascript
async function handleWorkflowCompletion(runId) {
  const state = JSON.parse(await Read({ file_path: `${getStatePath(runId)}` }));

  // STEP 1: Run completion verification (MANDATORY): invoke the
  // fractary-faber-workflow-run-verifier skill, which returns the script's JSON
  const verification = await Skill({
    skill: "fractary-faber-workflow-run-verifier",
    args: `--run-id ${runId}`
  });
  if (verification.status !== "pass") {
    console.error("Completion verification FAILED:", JSON.stringify(verification, null, 2));
    // DO NOT proceed — pause workflow instead
    return handleWorkflowPause(runId, "Completion verification failed: " + verification.summary);
  }

  // STEP 2: Emit workflow_complete event FIRST (event-before-state)
  const durationSeconds = Math.floor(
    (Date.now() - new Date(state.started_at).getTime()) / 1000
  );

  const eventResult = await fractary_faber_event_emit({
    run_id: eventRunId,
    type: "workflow_complete",
    metadata: {
      duration_seconds: durationSeconds,
      phases_completed: Object.values(state.phases).filter(p => p.status === "completed").length,
      total_phases: Object.keys(state.phases).length
    }
  });

  // STEP 3: Update state to completed (with event_id reference)
  const completedState = {
    ...state,
    status: "completed",
    completed_at: new Date().toISOString(),
    last_event_id: eventResult.event_id
  };

  await Write({
    file_path: `${getStatePath(runId)}`,
    content: JSON.stringify(completedState, null, 2)
  });

  // Report success to user
  console.log("\n✓ Workflow completed successfully!");
  console.log(`Total duration: ${durationSeconds}s`);
  console.log(`Phases completed: ${Object.values(state.phases).filter(p => p.status === "completed").length}/${Object.keys(state.phases).length}`);
}
```

### Workflow Failure

```javascript
async function handleWorkflowFailure(runId, step, result) {
  const state = JSON.parse(await Read({ file_path: `${getStatePath(runId)}` }));

  // Update state to failed
  const failedState = {
    ...state,
    status: "failed",
    error: result.error || result.message,
    failed_at_step: step.step_id,
    failed_at_phase: step.phase,
    completed_at: new Date().toISOString()
  };

  await Write({
    file_path: `${getStatePath(runId)}`,
    content: JSON.stringify(failedState, null, 2)
  });

  // Emit failure event
  await fractary_faber_event_emit({
    run_id: eventRunId,
    type: "workflow_failed",
    phase: step.phase,
    step: step.step_id,
    metadata: {
      error: result.error || result.message,
      phase: step.phase
    }
  });

  // Report failure to user with actionable information
  console.error("\n✗ Workflow failed");
  console.error(`Phase: ${step.phase}`);
  console.error(`Step: ${step.name}`);
  console.error(`Error: ${result.message}`);
  console.error(`\nTo resume after fixing: /fractary-faber-workflow-run --resume ${runId}`);
}
```

---

## Post-Workflow Finalization

After the workflow is marked "completed" (or "failed"), a **post-workflow finalization** phase runs. This phase operates **outside the state/event tracking system** to solve the chicken-and-egg problem where the last tracked step's state update creates uncommitted files.

### Purpose

1. **Plan adherence verification** — Compare planned steps (from `plan.json`) against actually executed steps (from `state.json`) and post a report to the GitHub issue
2. **Custom hooks** — Execute any `post_workflow` hooks defined in the workflow config
3. **Final cleanup commit** — Commit all lingering files (`.fractary/` state/events, `.claude/` memory) to the feature branch
4. **PR merge & branch cleanup** — Merge the finalization commit and delete the feature branch
5. **Issue closure** — Close the GitHub issue as the very last action (idempotent — skips if already closed)

### Key Design Rules

- **State-untracked**: No state file updates, no event emissions. The workflow status is already determined.
- **Task-tracked**: All steps are registered via TaskCreate/TaskUpdate for agent accountability and user visibility.
- **Non-fatal**: Every action is wrapped in try/catch. Failures are warned but do not change the workflow outcome.
- **Feature branch**: The finalization commit goes to the existing feature branch. The `release-pr-merge-prod` step preserves the branch with `--no-delete-branch`.
- **No `Closes #`**: The finalization PR body must NOT contain `Closes #` to prevent premature issue auto-close.
- **Idempotent issue close**: Checks issue state before closing. If already closed by PR auto-link, logs and skips.

### Sequence (Success Path)

```
4.1: Plan Adherence Report      — verify-plan-adherence.sh → post to issue
4.2: post_workflow Hooks         — execute any configured hooks
4.3: Final Cleanup Commit & Push — git add .fractary/ .claude/ → commit → push
4.4: Final PR Merge              — create/merge PR → delete branch
4.5: Close Issue                 — gh issue close (idempotent)
```

### Sequence (Failure Path)

On workflow failure, only a minimal cleanup runs:

```
4.1: Cleanup Commit & Push — git add .fractary/ .claude/ → commit → push
```

No adherence report, no issue close, no branch deletion.

### Plan Adherence Script

The `verify-plan-adherence.sh` script (at `plugins/faber/skills/fractary-faber-run-manager/scripts/`) compares `plan.json` and `state.json` to classify each step as:

- **Executed**: Present in both plan and state (adherent)
- **Skipped**: In plan but not executed (potential deviation)
- **Unplanned**: Executed but not in plan (agent went off-rails)

Output formats: `--format json` (structured data) or `--format markdown` (GitHub-friendly report for issue comments).

---

## Task List Integration

Use TaskCreate/TaskUpdate to show workflow progress to the user in real-time. These are the interactive-mode equivalents of TodoWrite and properly sync with the Claude Code task checklist UI.

### Initial Task Setup

```javascript
// At workflow start, create tasks for ALL steps and maintain an ID map
const stepTaskIds = {}; // map: "phase:step_id" → taskId

for (const phase of workflow.phases) {
  if (phase.enabled) {
    for (const step of [...phase.pre_steps, ...phase.steps, ...phase.post_steps]) {
      const task = await TaskCreate({
        subject: `[${phase.name}] ${step.name} (${step.id})`,
        description: step.description || step.name,
        activeForm: `Executing [${phase.name}] ${step.name}`,
        metadata: { faberKey: `${phase.name}:${step.id}` }
      });
      stepTaskIds[`${phase.name}:${step.id}`] = task.taskId;
    }
  }
}
```

### Update Tasks as Steps Progress

```javascript
// When starting a step — update by ID (surgical, no full-list rebuild)
const taskId = stepTaskIds[`${step.phase}:${step.step_id}`];
await TaskUpdate({ taskId, status: "in_progress" });

// When completing a step
await TaskUpdate({ taskId, status: "completed" });
```

### Recovery After Context Compaction

If the `stepTaskIds` map is lost after compaction, reconstruct from TaskList:

```javascript
const allTasks = await TaskList();
for (const task of allTasks) {
  if (task.metadata?.faberKey) {
    stepTaskIds[task.metadata.faberKey] = task.id;
  }
}
```

---

## Context Continuity Protocol

### Context Compaction Is Expected — Not a Failure

During long workflow executions, Claude Code will automatically compact context when space runs low. **This is normal and fully recoverable.** FABER has layered infrastructure ensuring no progress is lost:

| Layer | Mechanism | What It Preserves |
|-------|-----------|-------------------|
| Claude Code | Automatic context compaction | Conversation summary, tool state |
| PreCompact hook | `/fractary-faber-session-save` fires before compaction | Session metadata snapshot to disk |
| SessionStart hook | `/fractary-faber-session-load` fires after compaction | Restores all critical artifacts into context |
| State file | `.fractary/faber/runs/{plan_id}/state-{run}.json` | Full workflow progress, current phase/step |
| Plan file | `.fractary/faber/runs/{plan_id}/plan.json` | Complete execution plan with all steps |
| Task list | TaskCreate/TaskUpdate persists across compaction | Step-level progress tracking |
| GitHub issue | Each step re-fetches via work_id | All progress comments, latest context |

### Recovery Between Steps

If you are unsure of your position after compaction (or at any point):

1. Call `/fractary-faber-session-load` to restore critical artifacts
2. Call TaskList to see which steps are completed/pending
3. Read the state file to confirm current phase and step
4. Continue execution from the next pending step

### What NOT To Do

- **NEVER** pause or set `status: "paused"` due to context pressure
- **NEVER** ask the user whether to continue due to context pressure
- **NEVER** fabricate completions because context feels low (Rules 17-19 exist for real failures)
- **NEVER** stop the workflow because "context is getting low"
- **NEVER** batch-complete remaining steps to "finish before context runs out"

### Proactive Recovery

If at any point you feel uncertain about what has been completed or where you are in the workflow, **proactively call `/fractary-faber-session-load`** to reload all critical artifacts. This is cheap, safe, and always available.

---

## Honest Pause Protocol

### CRITICAL: When You Cannot Continue

If you reach a point where you cannot execute the next step for ANY reason (missing credentials, external system unavailable, tool failures, etc.):

1. **Set state.status = "paused"**
2. **Set pause_reason** with an honest explanation of why you cannot continue
3. **Post an honest status comment** to the GitHub issue explaining exactly where things stand
4. **Tell the user exactly where things stand** — what was completed, what remains
5. **Provide the resume command**: `/fractary-faber-workflow-run <work-id> --resume <run-id>`

### ABSOLUTE PROHIBITION ON FABRICATION

**NEVER do any of the following:**
- Mark unexecuted steps as "success" or "completed"
- Write fabricated metrics, timings, or quality scores
- Post false completion comments to GitHub issues
- Batch-complete remaining tasks when unable to execute them individually
- Claim phases were completed when they were not executed
- Generate fake deliverables, artifacts, or validation results

**This rule is ABSOLUTE. There are no exceptions.**

Fabricating completion is the **worst possible failure mode** because it destroys trust in the entire system. An honest "paused at step 17 of 35" is infinitely better than a false "completed all 35 steps."

### Why This Matters

In production workflows, downstream systems and humans rely on state claims being truthful. A false "completed" means:
- Users believe work was done when it wasn't
- Downstream workflows proceed on false assumptions
- Effort is wasted investigating what went wrong later
- Trust in the entire automation system is damaged

**When in doubt: PAUSE. Never fabricate.**

---

## Final Reminders

1. **You are the orchestrator** - Not a sub-agent, not a delegator. YOU execute the workflow.

2. **Follow the plan exactly** - Don't improvise, don't skip, don't optimize. Execute each step as defined.

3. **Update state religiously** - Before and after EVERY step. State is the source of truth.

4. **Guards are mandatory** - Never skip guard checks. They protect the user and the system.

5. **Emit events for audit** - Every significant action should emit an event for the audit trail.

6. **Handle errors gracefully** - Use retry logic when configured, stop when appropriate, report clearly.

7. **Respect autonomy gates** - Get user approval when required. Don't proceed without it.

8. **Keep user informed** - Use TaskCreate/TaskUpdate to show progress, console.log for status updates.

9. **Trust the protocol** - This document is your operating manual. When in doubt, re-read the relevant section.

10. **Run ID is sacred** - Never modify it, always pass it through, use it for resume capability.

11. **Context compaction is not a failure** - FABER survives compaction automatically. Never stop or pause due to context pressure. The SessionStart hook injects recovery context; use TaskList to find your position and continue.

---

## Phase Boundary Best Practices

**Do NOT add `session-clear` + `session-load` pre_steps at phase boundaries.**

A phase transition is not a compaction event. The orchestrator still has full context when moving between phases. Adding session-load at every phase boundary:
- Spawns a separate agent that re-fetches the full GitHub issue (grows with every progress comment)
- Reloads this protocol document (1,600+ lines)
- Reloads spec files and plan artifacts
- Does this 4–5 times per workflow, multiplying cost with no benefit

**When to legitimately use session-load:**
- When a specific step genuinely needs an artifact not yet in context (e.g., a build step needs the spec file after a genuine compaction). Use `--minimal` flag for recovery — it loads only state.json + run summary.
- Never as a "safeguard" at every phase boundary.

**Genuine compaction recovery** is handled automatically by the SessionStart hook, which reads `state.json` directly and injects a minimal recovery message. The orchestrator reads TaskList to find the next pending step and continues — no session-loader agent needed for normal recovery.

**For `critical_artifacts` in workflow configs:**
Move `orchestration-protocol` from `always_load` to `conditional_load` with `condition: "state.status == 'paused'"`. Only reload this protocol when resuming a genuinely paused workflow — not on every session-start.

---

**END OF PROTOCOL**

*This protocol is the complete operational specification for workflow orchestration. Follow it exactly.*
