/**
 * @fractary/faber - Run State
 *
 * Persistent state for plan-scoped workflow runs. A plan can be run several
 * times; each run keeps its own state file next to the plan:
 *
 *   .fractary/faber/runs/{plan_id}/plan.json
 *   .fractary/faber/runs/{plan_id}/state-{run_suffix}.json
 *
 * The run ID is `{plan_id}-run-{run_suffix}`. The format matches the state the
 * workflow-run skill writes, so `fractary-faber runs verify-complete` works for
 * runs started by either the CLI executor or the skill.
 */

import * as fs from 'fs';
import * as path from 'path';
import { RUN_ID_MARKER, assertPlanId, parseRunId } from '../paths.js';
import { getSdkVersion } from '../version.js';

/** Version of the run record this SDK writes. A minor change adds fields; a new number means a changed meaning */
const RECORD_VERSION = 1;

/** `writer.name` of a record the runner writes */
const RUNNER_NAME = 'runner';

/**
 * A moment in UTC, as ISO 8601
 * @format date-time
 * @pattern ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$
 */
export type RunTimestamp = string;

/** Overall status of a run */
export type RunStatus = 'in_progress' | 'paused' | 'awaiting_approval' | 'completed' | 'failed';

/** Status of a phase within a run */
export type RunPhaseStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';

/** Status of a step within a run */
export type RunStepStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';

/** Persisted state of one step */
export interface RunStepState {
  status: RunStepStatus;
  started_at?: RunTimestamp;
  completed_at?: RunTimestamp;
  /** Number of times the step has been started in this run */
  attempts?: number;
  /** Result status reported by the step's executor */
  result?: 'success' | 'warning' | 'failure';
  /** Why the step failed, without its output: the state file is committed */
  error?: string;
  /** Why the result did not come from a valid response block, e.g. `no_response_block` */
  reason?: string;
  duration_ms?: number;
  /** Cost in USD of the step's sessions, across all its attempts, when the provider reports it */
  cost_usd?: number;
  /** Tokens used by the step's sessions, across all its attempts, when the provider reports them */
  tokens_used?: RunTokens;
  /** When a person approved running this step (approval gates) */
  approved_at?: RunTimestamp;
}

/** Token counts of one or more sessions */
export interface RunTokens {
  input: number;
  output: number;
}

/** Persisted state of one phase */
export interface RunPhaseState {
  status: RunPhaseStatus;
  /** Present and false when the phase is disabled in the plan's workflow */
  enabled?: boolean;
  steps: Record<string, RunStepState>;
  retry_count: number;
  started_at?: RunTimestamp;
  completed_at?: RunTimestamp;
  error?: string;
}

/** What wrote a run's record */
export interface RunWriter {
  /** `runner` when the runner's code wrote the record, `session` when an agent session of a plugin run wrote to it */
  name: string;
  /** Version of the writer. For the runner, the version of the SDK that created the record; for a session, the plugin's version */
  version: string;
}

/**
 * Persisted state of one run of a plan, as it is read from disk. It may come
 * from before records had a version, or from another writer.
 */
export interface RunState {
  /** Version of the record. A record without one is version 0: what FABER wrote before version 1 */
  record_version?: number;
  /** What wrote the record. A record that names no writer is read as self-reported */
  writer?: RunWriter;
  /**
   * The run, as `{plan_id}-run-{run_suffix}`. The suffix is the time the run was created, in UTC
   * @pattern ^[a-z0-9]+(-[a-z0-9]+)*-run-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}Z(-[0-9]+)?$
   */
  run_id: string;
  /**
   * The plan the run executes
   * @pattern ^[a-z0-9]+(-[a-z0-9]+)*$
   */
  plan_id: string;
  work_id: string | null;
  workflow_id: string | null;
  status: RunStatus;
  current_phase: string | null;
  /** Step being executed, as `{phase}:{step_id}` */
  current_step_id: string | null;
  phases: Record<string, RunPhaseState>;
  /** Completed steps, as `{phase}:{step_id}` */
  steps_completed: string[];
  artifacts: Record<string, unknown>;
  started_at: RunTimestamp;
  updated_at: RunTimestamp;
  completed_at?: RunTimestamp;
  error?: string;
  pause_reason?: string;
  /** The step the run is waiting for a person to approve */
  awaiting_approval?: RunApprovalWait;
  /** How step failures were handled by `on_failure: retry` or a handler */
  failure_recoveries?: RunFailureRecovery[];
  /**
   * Cost in USD of every session in the run that reported one: each attempt of
   * each step and each on_failure handler, across resumes
   */
  cost_usd?: number;
  /** Tokens used by every session in the run that reported them */
  tokens_used?: RunTokens;
}

/**
 * State of a run the runner created: a `RunState` that names its version and
 * writer. `records/schemas/state.schema.json` is generated from this type: after
 * a change here, run `npm run generate:schema`.
 */
export interface RunRecord extends RunState {
  record_version: 1;
  writer: RunWriter;
}

/** How a step failure was handled: the step ran again, or the run stopped */
export interface RunFailureRecovery {
  /** The failed step, as `{phase}:{step_id}` */
  step: string;
  /** The attempt that failed */
  attempt: number;
  /** The on_failure handler (slash command) that ran, if any */
  handler?: string;
  /** The status the handler reported */
  handler_status?: 'success' | 'warning' | 'failure';
  /** Cost in USD of the handler's session, when the provider reports it */
  handler_cost_usd?: number;
  /** Tokens used by the handler's session, when the provider reports them */
  handler_tokens_used?: RunTokens;
  /** retry: the step ran again; stop: the run stopped */
  action: 'retry' | 'stop';
  reason: string;
  timestamp: RunTimestamp;
}

/** A step a run stopped before, until a person approves it */
export interface RunApprovalWait {
  phase: string;
  step_id: string;
  /** Why the step needs approval */
  reason: string;
  since: RunTimestamp;
}

/** Plan information needed to start a run */
export interface RunPlanInfo {
  planId: string;
  /** A tracker's numeric ID is recorded as a string */
  workId?: string | number | null;
  workflowId?: string | null;
  /**
   * The plan's resolved workflow phases. A phase whose `enabled` is not true
   * is recorded as skipped, matching how the workflow executor treats it.
   */
  phases: Record<string, { enabled?: boolean; steps?: ReadonlyArray<{ id: string }> }>;
}

/** Outcome of an executed step */
export interface RunStepOutcome {
  result: 'success' | 'warning' | 'failure';
  error?: string;
  reason?: string;
  duration_ms?: number;
  /** Cost in USD of this attempt's session */
  cost_usd?: number;
  /** Tokens used by this attempt's session */
  tokens_used?: RunTokens;
}

export interface RunStateStoreOptions {
  /** Clock override, for tests */
  now?: () => Date;
}

const STATE_FILE_PREFIX = 'state-';
const STATE_FILE_EXTENSION = '.json';

/** Format a run suffix: UTC timestamp `YYYY-MM-DDTHH-MM-SSZ` */
function formatRunSuffix(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-').slice(0, -5) + 'Z';
}

function isDone(step: RunStepState): boolean {
  return step.status === 'completed' || step.status === 'skipped';
}

function byStartedAtDesc(a: RunState, b: RunState): number {
  return (b.started_at ?? '').localeCompare(a.started_at ?? '');
}

/** Add a session's cost and tokens to a step's or a run's totals */
function addUsage(
  totals: { cost_usd?: number; tokens_used?: RunTokens },
  costUsd: number | undefined,
  tokens: RunTokens | undefined
): void {
  if (costUsd !== undefined) {
    // Rounded to a millionth of a dollar, so sums of floats stay readable
    totals.cost_usd = Math.round(((totals.cost_usd ?? 0) + costUsd) * 1e6) / 1e6;
  }
  if (tokens) {
    totals.tokens_used = {
      input: (totals.tokens_used?.input ?? 0) + tokens.input,
      output: (totals.tokens_used?.output ?? 0) + tokens.output,
    };
  }
}

/**
 * Reads and writes the state of one plan-scoped run.
 *
 * Every mutation is saved immediately with an atomic write, so the file on
 * disk always reflects the last completed transition, even after a crash.
 */
export class RunStateStore {
  private constructor(
    private readonly filePath: string,
    private data: RunState,
    private readonly now: () => Date
  ) {}

  /**
   * Start a new run of the plan whose plan.json is in `planDir`.
   * @throws Error if the plan's ID is not in FABER's form: readers of the record rely on it
   */
  static create(planDir: string, plan: RunPlanInfo, options: RunStateStoreOptions = {}): RunStateStore {
    assertPlanId(plan.planId);
    const now = options.now ?? ((): Date => new Date());
    const startedAt = now();
    const baseId = `${plan.planId}${RUN_ID_MARKER}${formatRunSuffix(startedAt)}`;

    // Two runs of one plan started in the same second get a numeric suffix
    let runId = baseId;
    for (let n = 2; fs.existsSync(RunStateStore.statePathFor(planDir, runId)); n++) {
      runId = `${baseId}-${n}`;
    }

    const phases: Record<string, RunPhaseState> = {};
    for (const [name, phase] of Object.entries(plan.phases)) {
      const enabled = phase.enabled === true;
      const steps: Record<string, RunStepState> = {};
      for (const step of phase.steps ?? []) {
        steps[step.id] = { status: enabled ? 'pending' : 'skipped' };
      }
      phases[name] = enabled
        ? { status: 'pending', steps, retry_count: 0 }
        : { status: 'skipped', enabled: false, steps, retry_count: 0 };
    }

    const timestamp = startedAt.toISOString();
    const state: RunRecord = {
      record_version: RECORD_VERSION,
      writer: { name: RUNNER_NAME, version: getSdkVersion() },
      run_id: runId,
      plan_id: plan.planId,
      work_id: plan.workId == null ? null : String(plan.workId),
      workflow_id: plan.workflowId ?? null,
      status: 'in_progress',
      current_phase: null,
      current_step_id: null,
      phases,
      steps_completed: [],
      artifacts: {},
      started_at: timestamp,
      updated_at: timestamp,
    };

    const store = new RunStateStore(RunStateStore.statePathFor(planDir, runId), state, now);
    store.save();
    return store;
  }

  /**
   * Load an existing run of the plan in `planDir`. A record without a version or
   * a writer stays without them: the runner did not write all of it.
   * @throws Error if the run's state file does not exist
   */
  static load(planDir: string, runId: string, options: RunStateStoreOptions = {}): RunStateStore {
    const filePath = RunStateStore.statePathFor(planDir, runId);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Run state not found: ${filePath}`);
    }
    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as RunState;
    if (data.run_id !== runId) {
      throw new Error(`State file ${filePath} belongs to run ${data.run_id}, not ${runId}`);
    }
    return new RunStateStore(filePath, data, options.now ?? ((): Date => new Date()));
  }

  /**
   * Path of the state file for `runId` in `planDir`.
   * @throws Error if `runId` is not a plan-scoped run ID
   */
  static statePathFor(planDir: string, runId: string): string {
    const parsed = parseRunId(runId);
    if (!parsed) {
      throw new Error(`Invalid run ID: ${runId} (expected {plan_id}${RUN_ID_MARKER}{timestamp})`);
    }
    return path.join(planDir, `${STATE_FILE_PREFIX}${parsed.suffix}${STATE_FILE_EXTENSION}`);
  }

  /**
   * Runs stored in `planDir`, newest first. Unreadable state files are skipped.
   */
  static listForPlan(planDir: string): RunState[] {
    if (!fs.existsSync(planDir)) return [];
    const states: RunState[] = [];
    for (const file of fs.readdirSync(planDir)) {
      if (!file.startsWith(STATE_FILE_PREFIX) || !file.endsWith(STATE_FILE_EXTENSION)) continue;
      try {
        const state = JSON.parse(fs.readFileSync(path.join(planDir, file), 'utf-8')) as RunState;
        if (state && typeof state.run_id === 'string') states.push(state);
      } catch {
        // Skip partial or corrupt state files
      }
    }
    return states.sort(byStartedAtDesc);
  }

  /**
   * Runs stored under `runsDir` (one directory per plan), newest first.
   */
  static listAll(runsDir: string, filter: { workId?: string } = {}): RunState[] {
    if (!fs.existsSync(runsDir)) return [];
    const states: RunState[] = [];
    for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        states.push(...RunStateStore.listForPlan(path.join(runsDir, entry.name)));
      }
    }
    return states
      .filter((s) => filter.workId === undefined || String(s.work_id) === String(filter.workId))
      .sort(byStartedAtDesc);
  }

  /** The run ID */
  get runId(): string {
    return this.data.run_id;
  }

  /** Absolute path of the run's state file */
  get statePath(): string {
    return this.filePath;
  }

  /** A copy of the current state */
  get state(): RunState {
    return JSON.parse(JSON.stringify(this.data)) as RunState;
  }

  /**
   * True when the step completed, or was skipped, earlier in this run.
   */
  isStepDone(phase: string, stepId: string): boolean {
    const step = this.data.phases[phase]?.steps[stepId];
    return step !== undefined && isDone(step);
  }

  /**
   * Mark the run as executing, when it starts and when it resumes.
   */
  begin(): void {
    this.data.status = 'in_progress';
    delete this.data.completed_at;
    delete this.data.error;
    delete this.data.pause_reason;
    delete this.data.awaiting_approval;
    this.save();
  }

  /**
   * True when a step of the phase has started in this run, so the phase was
   * entered (and any approval to enter it was given) earlier.
   */
  hasPhaseStarted(phase: string): boolean {
    const steps = Object.values(this.data.phases[phase]?.steps ?? {});
    return steps.some(
      (s) => s.status === 'in_progress' || s.status === 'completed' || s.status === 'failed' || s.approved_at !== undefined
    );
  }

  /**
   * Stop before a step until a person approves it. The run is saved as
   * `awaiting_approval`; resuming with an approval of the step continues it.
   */
  awaitApproval(phase: string, stepId: string, reason: string): void {
    this.step(phase, stepId);
    this.data.status = 'awaiting_approval';
    this.data.current_phase = phase;
    this.data.current_step_id = `${phase}:${stepId}`;
    this.data.awaiting_approval = { phase, step_id: stepId, reason, since: this.timestamp() };
    this.save();
  }

  /**
   * Record that a person approved running a step.
   */
  approveStep(phase: string, stepId: string): void {
    this.step(phase, stepId).approved_at = this.timestamp();
    this.save();
  }

  /**
   * Retries used in the phase in this run. They count against the phase's
   * `max_retries`, also when the run is resumed.
   */
  retryCount(phase: string): number {
    return this.data.phases[phase]?.retry_count ?? 0;
  }

  /**
   * Record how a step failure was handled. A retry counts against the phase's
   * `max_retries`.
   */
  recordFailureRecovery(
    phase: string,
    stepId: string,
    recovery: Omit<RunFailureRecovery, 'step' | 'timestamp'>
  ): void {
    if (recovery.action === 'retry') {
      const phaseState = this.phase(phase);
      phaseState.retry_count = (phaseState.retry_count ?? 0) + 1;
    }
    const recoveries = this.data.failure_recoveries ?? [];
    recoveries.push({ step: `${phase}:${stepId}`, ...recovery, timestamp: this.timestamp() });
    this.data.failure_recoveries = recoveries;
    addUsage(this.data, recovery.handler_cost_usd, recovery.handler_tokens_used);
    this.save();
  }

  /**
   * Record a phase that is disabled in the workflow: it and its unfinished steps
   * are skipped. Runs started by the workflow-run skill record such phases as pending.
   */
  skipPhase(phase: string): void {
    const phaseState = this.phase(phase);
    if (phaseState.enabled === false && phaseState.status === 'skipped') return;
    phaseState.status = 'skipped';
    phaseState.enabled = false;
    for (const step of Object.values(phaseState.steps)) {
      if (!isDone(step)) step.status = 'skipped';
    }
    this.save();
  }

  startPhase(phase: string): void {
    const phaseState = this.phase(phase);
    // A phase disabled earlier in this run, and enabled now, runs its skipped steps
    if (phaseState.enabled === false) {
      delete phaseState.enabled;
      for (const step of Object.values(phaseState.steps)) {
        if (step.status === 'skipped') step.status = 'pending';
      }
    }
    // A completed phase stays completed when a resumed run passes through it
    if (phaseState.status !== 'in_progress' && phaseState.status !== 'completed') {
      phaseState.status = 'in_progress';
      phaseState.started_at = phaseState.started_at ?? this.timestamp();
      delete phaseState.completed_at;
      delete phaseState.error;
    }
    this.data.current_phase = phase;
    this.save();
  }

  /** Times the step has started in this run, across resumes */
  stepAttempts(phase: string, stepId: string): number {
    return this.data.phases[phase]?.steps[stepId]?.attempts ?? 0;
  }

  startStep(phase: string, stepId: string): void {
    const step = this.step(phase, stepId);
    step.status = 'in_progress';
    step.started_at = this.timestamp();
    step.attempts = (step.attempts ?? 0) + 1;
    delete step.completed_at;
    delete step.result;
    delete step.error;
    delete step.reason;
    delete step.duration_ms;
    this.data.current_phase = phase;
    this.data.current_step_id = `${phase}:${stepId}`;
    this.save();
  }

  /**
   * Record a step's outcome: success and warning complete the step; failure fails it.
   */
  finishStep(phase: string, stepId: string, outcome: RunStepOutcome): void {
    const step = this.step(phase, stepId);
    step.result = outcome.result;
    step.completed_at = this.timestamp();
    if (outcome.reason) step.reason = outcome.reason;
    if (outcome.duration_ms !== undefined) step.duration_ms = outcome.duration_ms;
    // Cost and tokens add up across attempts, and into the run's totals
    addUsage(step, outcome.cost_usd, outcome.tokens_used);
    addUsage(this.data, outcome.cost_usd, outcome.tokens_used);

    if (outcome.result === 'failure') {
      step.status = 'failed';
      if (outcome.error) step.error = outcome.error;
    } else {
      step.status = 'completed';
      const id = `${phase}:${stepId}`;
      if (!this.data.steps_completed.includes(id)) this.data.steps_completed.push(id);
    }
    this.save();
  }

  /**
   * Close a phase after its steps ran. It fails if any step failed and completes
   * when every step is done; otherwise (some steps were not run) it stays in progress.
   */
  finishPhase(phase: string): void {
    const phaseState = this.phase(phase);
    const steps = Object.values(phaseState.steps);
    const failed = steps.find((s) => s.status === 'failed');
    if (failed) {
      phaseState.status = 'failed';
      if (failed.error) phaseState.error = failed.error;
    } else if (steps.every(isDone) && phaseState.status !== 'completed') {
      phaseState.status = 'completed';
      phaseState.completed_at = this.timestamp();
    }
    this.save();
  }

  /**
   * Close the run. With `failureMessage` the run fails. Otherwise it completes when
   * every step of every enabled phase is done, fails when any step failed, and is
   * paused when some steps were not run (for example a phase or step filter).
   * @returns The run's final status
   */
  finish(failureMessage?: string): RunStatus {
    const steps = Object.values(this.data.phases)
      .filter((p) => p.enabled !== false)
      .flatMap((p) => Object.values(p.steps));
    const failedCount = steps.filter((s) => s.status === 'failed').length;

    if (failureMessage !== undefined) {
      this.data.status = 'failed';
      this.data.error = failureMessage;
    } else if (failedCount > 0) {
      this.data.status = 'failed';
      this.data.error = `${failedCount} step(s) failed`;
    } else if (steps.every(isDone)) {
      this.data.status = 'completed';
      this.data.completed_at = this.timestamp();
    } else {
      this.data.status = 'paused';
      this.data.pause_reason = 'Not every step has run yet (phase or step filter)';
    }
    this.save();
    return this.data.status;
  }

  private phase(name: string): RunPhaseState {
    let phaseState = this.data.phases[name];
    if (!phaseState) {
      phaseState = { status: 'pending', steps: {}, retry_count: 0 };
      this.data.phases[name] = phaseState;
    }
    return phaseState;
  }

  private step(phase: string, stepId: string): RunStepState {
    const phaseState = this.phase(phase);
    let step = phaseState.steps[stepId];
    if (!step) {
      step = { status: 'pending' };
      phaseState.steps[stepId] = step;
    }
    return step;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  /** Write the state atomically: write a temporary file, then rename it into place */
  private save(): void {
    this.data.updated_at = this.timestamp();
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(this.data, null, 2) + '\n', 'utf-8');
    fs.renameSync(tempPath, this.filePath);
  }
}
