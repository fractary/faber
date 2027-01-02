/**
 * @fractary/faber - Run State
 *
 * Persistent state for plan-scoped workflow runs. A plan can be run several
 * times; each run keeps its own state file next to the plan:
 *
 *   .fractary/faber/runs/{plan_id}/plan.json
 *   .fractary/faber/runs/{plan_id}/state-{run_suffix}.json
 *   .fractary/faber/runs/{plan_id}/{run_suffix}/events.jsonl
 *
 * The store also writes the run's event log (see run-events.ts): one line for
 * every transition, after the transition is saved.
 *
 * The run ID is `{plan_id}-run-{run_suffix}`. The format matches the state the
 * workflow-run skill writes, so `fractary-faber runs verify-complete` works for
 * runs started by either the CLI executor or the skill.
 */

import * as fs from 'fs';
import * as path from 'path';
import { RUN_ID_MARKER, STEP_ID_FORM, assertPlanId, findInvalidStepIds, parseRunId } from '../paths.js';
import { getSdkVersion } from '../version.js';
import { readPlainFile } from './run-detail.js';
import { RunEventLog, WORKFLOW_ID_FORM, handlerId, isEventPhase, runEventError, workflowIdForEvent } from './run-events.js';
import { RUN_FACT_FIELDS, writableArchiveStop, writableLoaded, writableRunFacts, writableStepFacts, writableUser } from './run-facts.js';
import type { RunFactField, RunFacts, RunStepFacts, RunStepLoaded } from './run-facts.js';
import type {
  RunApprovalReason,
  RunArchiveReason,
  RunErrorCode,
  RunEventInput,
  RunEventMetadata,
  RunPushReason,
  RunSaveReason,
  RunStepDecidedBy,
  RunWarningCode,
} from './run-events.js';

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

/** What a step does: a maker produces work, a validator judges it */
export type RunStepRole = 'maker' | 'validator';

/** How a step runs: in an agent's session, or as a shell command */
export type RunStepKind = 'agent' | 'shell';

/** What an agent step runs in */
export type RunHarness = 'claude-code' | 'opencode' | 'codex' | 'api';

/**
 * The SHA-256 of a file or a value
 * @pattern ^sha256:[0-9a-f]{64}$
 */
export type RunHash = string;

/** The slash command or skill a step's prompt starts with */
export interface RunGivenCommand {
  /**
   * Its name without the slash, alone or as `{plugin}:{name}`
   * @pattern ^([a-z][a-z0-9-]{0,99}:)?[a-z][a-z0-9-]{0,99}$
   */
  name: string;
  /** Hash of its file. Null when the runner did not find the file */
  hash: RunHash | null;
}

/** A file the runner names for a step's session */
export interface RunContextFile {
  /**
   * Its path, relative to the root the run executes in. Null when it is outside the root, or its path is not in the form
   * @pattern ^\.?[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}(/\.?[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}){0,19}$
   */
  path: string | null;
  /** What the file is, when it has no path here: the settings file of the whole run */
  name?: 'run_settings';
  /** Hash of its content when the attempt started. Null when it could not be read */
  hash: RunHash | null;
}

/** What an agent step was given, as far as the runner can name it. A harness loads more by itself */
export interface RunStepGiven {
  /** Null when the prompt starts with no slash command, or with one whose name is not in the form */
  command: RunGivenCommand | null;
  /** Null when the runner can name none: the session may still have loaded files */
  context_files: RunContextFile[] | null;
}

/** Whether the local detail of a step's attempt is in storage, as the run's last stop left it */
export interface RunStepDetail {
  /** True when the attempt has detail and all of it is in storage */
  archived: boolean;
  /**
   * The storage's name in the project's config, never its address. Null when the config names none, or not in this form
   * @pattern ^[a-z0-9][a-z0-9_-]{0,63}$
   */
  storage: string | null;
}

/** Persisted state of one step */
export interface RunStepState {
  status: RunStepStatus;
  /** What the step does. This and the facts up to `given` are those of the latest attempt */
  role?: RunStepRole;
  kind?: RunStepKind;
  /** What the step ran in, which is not always the harness that is configured. Absent for a shell step. Null when it is not known */
  harness?: RunHarness | null;
  /**
   * The executor that ran the step, or `command` for a shell step
   * @pattern ^[a-z][a-z0-9-]{0,63}$
   */
  provider?: string | null;
  /**
   * The model the session was asked to use. Absent for a shell step. Null when it is not known
   * @pattern ^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}(@([0-9]{8}|default|latest))?(\[[a-z0-9]{1,8}\])?$
   */
  model?: string | null;
  /**
   * The session's ID, when the runner gave it one
   * @pattern ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$
   */
  session_id?: string;
  /** Absent for a shell step */
  given?: RunStepGiven;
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
  /**
   * The operating-system user who gave that approval. A label, not proof. Absent when the project leaves it out
   * @pattern ^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$
   */
  approved_by?: string;
  /** Where the detail of the latest attempt is. Absent from the attempt's start until the run stops */
  detail?: RunStepDetail;
}

/** Token counts of one or more sessions */
export interface RunTokens {
  input: number;
  output: number;
}

/** What a save says of the work in the run's repository, as it was just before the save */
export interface RunWork {
  /**
   * The head commit, which the save carries along. Null when there is none
   * @pattern ^([0-9a-f]{40}|[0-9a-f]{64})$
   */
  commit: string | null;
  /** Number of paths with changes that no commit holds, without the run's own files. Null when git did not say */
  unsaved: number | null;
}

/** Why the runner stopped a run over its saves: another runner saved it, or its last save is not on the code host */
export type RunSaveErrorCode = 'other_runner' | 'save_required';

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
  /** Present when the run failed for its saves, and not for a step */
  error_code?: RunSaveErrorCode;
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
  /** The work that the run's last save stands on, written before the save was made. Absent in a run that the runner never saved */
  work?: RunWork;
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

/** A step attempt that a stop handled, and whether all of its detail is in storage */
export interface RunArchivedAttempt {
  phase: string;
  step: string;
  attempt: number;
  archived: boolean;
}

/** What one stop of a run sent to storage */
export interface RunDetailArchiveStop {
  /** The storage's name in the project's config. Null when it names none, or not in the form */
  storage: string | null;
  /** Whether the run has detail and all of it is in storage now */
  archived: boolean;
  /** Number of files sent at this stop */
  files: number;
  /** The attempts that ran since the last stop, and earlier ones with files to send. Absent when no storage is configured */
  attempts?: RunArchivedAttempt[];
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
  /** How the result was decided. It is in the attempt's event only */
  decided_by?: RunStepDecidedBy;
  /** Exit code of a shell command step. It is in the attempt's event only */
  exit_code?: number;
  /** What the step's harness reported that it loaded. It is in the attempt's event only */
  loaded?: RunStepLoaded;
  /** Fields of `loaded` that had a value which was left out */
  facts_not_written?: RunFactField[];
}

export interface RunStateStoreOptions {
  /** Clock override, for tests */
  now?: () => Date;
}

const STATE_FILE_PREFIX = 'state-';
const STATE_FILE_EXTENSION = '.json';
const EVENTS_FILE = 'events.jsonl';

/** The fields of a step that say what ran its latest attempt */
const STEP_FACTS = ['role', 'kind', 'harness', 'provider', 'model', 'session_id', 'given'] as const satisfies ReadonlyArray<keyof RunStepFacts>;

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

// Providers copy numbers from the responses they get, unchecked, and the record is
// committed. So each number is checked here, where it is written: one that is not
// real was not reported. Then it is absent, and never zero, null or text.

/** A duration, or a cost before it is rounded */
function amount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** A whole number. An exit code can be negative */
function wholeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

/**
 * A token count. Its two sides are one fact: with only one of them, the count was
 * not reported, because the other would have to be made up, here or in a total.
 */
function tokenCount(value: unknown): RunTokens | undefined {
  const { input, output } = (value ?? {}) as { input?: unknown; output?: unknown };
  const counts = { input: wholeNumber(input), output: wholeNumber(output) };
  if (counts.input === undefined || counts.output === undefined || counts.input < 0 || counts.output < 0) return undefined;
  return { input: counts.input, output: counts.output };
}

/**
 * A cost in USD, rounded to a millionth of a dollar. Every cost in the state file and in
 * the event log comes from here, so the log's lines add up to the totals. One that is too
 * large to round was not reported: JSON has no infinite number.
 */
function cost(value: unknown): number | undefined {
  const usd = amount(value);
  return usd === undefined ? undefined : amount(Math.round(usd * 1e6) / 1e6);
}

/** Cost and tokens of a session, or their totals: only what was reported */
function usage(costUsd: unknown, tokens: unknown): { cost_usd?: number; tokens_used?: RunTokens } {
  const usd = cost(costUsd);
  const count = tokenCount(tokens);
  return { ...(usd !== undefined && { cost_usd: usd }), ...(count && { tokens_used: count }) };
}

/** Add a session's cost and tokens to a step's or a run's totals */
function addUsage(
  totals: { cost_usd?: number; tokens_used?: RunTokens },
  { cost_usd: usd, tokens_used: tokens }: ReturnType<typeof usage>
): void {
  // Totals in a state file from before the numbers were checked can be bad too
  const before = usage(totals.cost_usd, totals.tokens_used);
  if (before.cost_usd === undefined) delete totals.cost_usd;
  if (before.tokens_used === undefined) delete totals.tokens_used;
  if (usd !== undefined) {
    // A sum of two rounded floats can have noise again
    const sum = cost((before.cost_usd ?? 0) + usd);
    if (sum !== undefined) totals.cost_usd = sum;
  }
  if (tokens) {
    totals.tokens_used = {
      input: (before.tokens_used?.input ?? 0) + tokens.input,
      output: (before.tokens_used?.output ?? 0) + tokens.output,
    };
  }
}

/** Collects the fields whose value is left out of one line. What an executor lists counts only when it is a field */
function leftOutFields(before?: unknown): { fields: Set<RunFactField>; add: (field: RunFactField) => void } {
  const fields = new Set(Array.isArray(before) ? RUN_FACT_FIELDS.filter((field) => before.includes(field)) : []);
  return { fields, add: (field) => void fields.add(field) };
}

/** The code for why a step attempt failed. Its `error` can quote the step, so it is not used */
function stepErrorCode(outcome: RunStepOutcome): RunErrorCode {
  switch (outcome.decided_by) {
    case 'response_block': return outcome.reason === 'pending_input' ? 'pending_input' : 'reported_failure';
    case 'no_block': return 'no_response_block';
    case 'invalid_block': return 'invalid_response_block';
    case 'exit_code':
    case 'executor_error': return outcome.decided_by;
    default: return 'step_failed';
  }
}

/**
 * Reads and writes the state of one plan-scoped run.
 *
 * Every mutation is saved immediately with an atomic write, so the file on
 * disk always reflects the last completed transition, even after a crash.
 * Then the transition gets its line in the run's event log. A call that changes
 * no status gets none.
 */
export class RunStateStore {
  private readonly events: RunEventLog;
  /** Fields that a warning has named since this store was made */
  private readonly fieldsNotWritten = new Set<RunFactField>();
  private onFactLeftOut?: (field: RunFactField) => void;

  private constructor(
    private readonly filePath: string,
    private data: RunState,
    private readonly now: () => Date,
    /** Whether the run began before, so that beginning again resumes it */
    private begun: boolean
  ) {
    this.events = new RunEventLog(this.eventsPath, data.run_id);
  }

  /**
   * Start a new run of the plan whose plan.json is in `planDir`.
   * @throws Error if the plan's ID is not in FABER's form: readers of the record rely on it.
   *   Also if a step's or the workflow's ID is not: the record is committed, and must hold
   *   no free text. A run that exists is loaded under the IDs it has
   */
  static create(planDir: string, plan: RunPlanInfo, options: RunStateStoreOptions = {}): RunStateStore {
    assertPlanId(plan.planId);
    const invalidSteps = findInvalidStepIds(plan.phases);
    if (invalidSteps.length > 0) {
      throw new Error(`Invalid step ID format: ${invalidSteps.join(', ')}. ${STEP_ID_FORM}`);
    }
    if (plan.workflowId != null && workflowIdForEvent(plan.workflowId) === null) {
      throw new Error(`Invalid workflow ID format. ${WORKFLOW_ID_FORM}`);
    }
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

    const store = new RunStateStore(RunStateStore.statePathFor(planDir, runId), state, now, false);
    store.save();
    return store;
  }

  /**
   * Load an existing run of the plan in `planDir`. A record without a version or
   * a writer stays without them: the runner did not write all of it.
   * @throws Error if the run's state file does not exist, or is not a plain file or a link to one
   */
  static load(planDir: string, runId: string, options: RunStateStoreOptions = {}): RunStateStore {
    const filePath = RunStateStore.statePathFor(planDir, runId);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Run state not found: ${filePath}`);
    }
    const data = JSON.parse(readPlainFile(filePath).toString('utf-8')) as RunState;
    if (data.run_id !== runId) {
      throw new Error(`State file ${filePath} belongs to run ${data.run_id}, not ${runId}`);
    }
    return new RunStateStore(filePath, data, options.now ?? ((): Date => new Date()), true);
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
        const state = JSON.parse(readPlainFile(path.join(planDir, file)).toString('utf-8')) as RunState;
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

  /** Absolute path of the run's event log, which exists once the run began */
  get eventsPath(): string {
    const suffix = path.basename(this.filePath).slice(STATE_FILE_PREFIX.length, -STATE_FILE_EXTENSION.length);
    return path.join(path.dirname(this.filePath), suffix, EVENTS_FILE);
  }

  /** Whether the state file says what this store holds: nobody wrote it since. One that cannot be read counts as the same */
  isOnDisk(): boolean {
    try {
      return JSON.stringify(JSON.parse(readPlainFile(this.filePath).toString('utf-8'))) === JSON.stringify(this.data);
    } catch {
      return true;
    }
  }

  /** Set what is called once when the event log cannot be written. The run goes on without it */
  onEventWriteFailure(callback: (error: unknown) => void): void {
    this.events.onWriteFailure = callback;
  }

  /**
   * Set what is called once for each field whose value is left out of the record.
   * What it throws is ignored. The log has a warning for it too
   */
  onFactNotWritten(callback: (field: RunFactField) => void): void {
    this.onFactLeftOut = callback;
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
   * The event log gets `facts`. What they do not say is null there: not known.
   */
  begin(facts: RunFacts = {}): void {
    this.data.status = 'in_progress';
    delete this.data.completed_at;
    delete this.data.error;
    delete this.data.error_code;
    delete this.data.pause_reason;
    delete this.data.awaiting_approval;
    this.save();

    const resumed = this.begun;
    this.begun = true;
    const leftOut = leftOutFields();
    this.emit({
      type: resumed ? 'workflow_resumed' : 'workflow_start',
      status: 'started',
      metadata: {
        record_version: this.data.record_version ?? 0,
        writer: { name: RUNNER_NAME, version: getSdkVersion() },
        workflow_id: workflowIdForEvent(this.data.workflow_id),
        ...writableRunFacts({ ...facts, sdk_version: getSdkVersion() }, leftOut.add),
      },
    });
    this.warnLeftOut(leftOut.fields);
    if (resumed) return;
    // The phases that are disabled were recorded as skipped when the run was created
    for (const [name, phase] of Object.entries(this.data.phases)) {
      if (phase.status === 'skipped') this.emitSkippedPhase(name, Object.keys(phase.steps));
    }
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
   * The event log gets `reasonCodes`, and not the text in `reason`.
   */
  awaitApproval(phase: string, stepId: string, reason: string, reasonCodes: RunApprovalReason[] = []): void {
    this.step(phase, stepId);
    const since = this.timestamp();
    this.data.status = 'awaiting_approval';
    this.data.current_phase = phase;
    this.data.current_step_id = `${phase}:${stepId}`;
    this.data.awaiting_approval = { phase, step_id: stepId, reason, since };
    this.save();
    this.emit({ type: 'approval_request', phase, step: stepId, status: 'pending', metadata: { reasons: reasonCodes } }, since);
  }

  /**
   * Record that a person approved running a step, and who, when `approvedBy` names them.
   * The name is a label, not proof.
   */
  approveStep(phase: string, stepId: string, approvedBy?: string): void {
    const approvedAt = this.timestamp();
    const leftOut = leftOutFields();
    const user = writableUser(approvedBy, leftOut.add) ?? undefined;
    const step = this.step(phase, stepId);
    step.approved_at = approvedAt;
    // An earlier approval of the step can have named someone else
    delete step.approved_by;
    if (user !== undefined) step.approved_by = user;
    this.save();
    this.emit({ type: 'approval_granted', phase, step: stepId, status: 'completed', user }, approvedAt);
    this.warnLeftOut(leftOut.fields, phase, stepId);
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
   * `max_retries`, and has an event. A stop has none of its own: what its handler
   * cost is in the run's totals.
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
    const timestamp = this.timestamp();
    const { handler_cost_usd: reportedCost, handler_tokens_used: reportedTokens, ...handled } = recovery;
    const spent = usage(reportedCost, reportedTokens);
    const handlerUsage = {
      ...(spent.cost_usd !== undefined && { handler_cost_usd: spent.cost_usd }),
      ...(spent.tokens_used && { handler_tokens_used: spent.tokens_used }),
    };
    const recoveries = this.data.failure_recoveries ?? [];
    recoveries.push({ step: `${phase}:${stepId}`, ...handled, ...handlerUsage, timestamp });
    this.data.failure_recoveries = recoveries;
    addUsage(this.data, spent);
    this.save();
    if (recovery.action !== 'retry') return;

    this.emit({
      type: 'step_retry',
      phase,
      step: stepId,
      metadata: {
        attempt: this.stepAttempts(phase, stepId) + 1,
        reason: recovery.handler ? 'handler_asked_retry' : 'on_failure_retry',
        ...(recovery.handler && { handler: handlerId(recovery.handler) }),
        ...handlerUsage,
      },
    }, timestamp);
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
    const unfinished = Object.keys(phaseState.steps).filter((id) => !isDone(phaseState.steps[id]));
    for (const id of unfinished) phaseState.steps[id].status = 'skipped';
    this.save();
    this.emitSkippedPhase(phase, unfinished);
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
    const starts = phaseState.status !== 'in_progress' && phaseState.status !== 'completed';
    const startedAt = this.timestamp();
    if (starts) {
      phaseState.status = 'in_progress';
      phaseState.started_at = phaseState.started_at ?? startedAt;
      delete phaseState.completed_at;
      delete phaseState.error;
    }
    this.data.current_phase = phase;
    this.save();
    if (starts) this.emit({ type: 'phase_start', phase, status: 'started' }, startedAt);
  }

  /** Times the step has started in this run, across resumes */
  stepAttempts(phase: string, stepId: string): number {
    return this.data.phases[phase]?.steps[stepId]?.attempts ?? 0;
  }

  /** Record that an attempt of a step starts, with what is known of it */
  startStep(phase: string, stepId: string, facts?: RunStepFacts): void {
    const step = this.step(phase, stepId);
    const leftOut = leftOutFields();
    const written = facts && writableStepFacts(facts, leftOut.add);
    step.status = 'in_progress';
    step.started_at = this.timestamp();
    step.attempts = (step.attempts ?? 0) + 1;
    delete step.completed_at;
    delete step.result;
    delete step.error;
    delete step.reason;
    delete step.duration_ms;
    // The facts are those of this attempt
    for (const fact of STEP_FACTS) delete step[fact];
    delete step.detail;
    Object.assign(step, written);
    this.data.current_phase = phase;
    this.data.current_step_id = `${phase}:${stepId}`;
    this.save();
    this.emit({ type: 'step_start', phase, step: stepId, status: 'started', metadata: { attempt: step.attempts, ...written } }, step.started_at);
    this.warnLeftOut(leftOut.fields, phase, stepId);
  }

  /**
   * Record a step's outcome: success and warning complete the step; failure fails it.
   * A cost, a token count, a duration or an exit code that is no real number is left out.
   */
  finishStep(phase: string, stepId: string, outcome: RunStepOutcome): void {
    const step = this.step(phase, stepId);
    const duration = amount(outcome.duration_ms);
    const exitCode = wholeNumber(outcome.exit_code);
    const spent = usage(outcome.cost_usd, outcome.tokens_used);
    const leftOut = leftOutFields(outcome.facts_not_written);
    const loaded = outcome.loaded && writableLoaded(outcome.loaded, leftOut.add);
    step.result = outcome.result;
    step.completed_at = this.timestamp();
    if (outcome.reason) step.reason = outcome.reason;
    if (duration !== undefined) step.duration_ms = duration;
    // Cost and tokens add up across attempts, and into the run's totals
    addUsage(step, spent);
    addUsage(this.data, spent);

    if (outcome.result === 'failure') {
      step.status = 'failed';
      if (outcome.error) step.error = outcome.error;
    } else {
      step.status = 'completed';
      const id = `${phase}:${stepId}`;
      if (!this.data.steps_completed.includes(id)) this.data.steps_completed.push(id);
    }
    this.save();

    const failed = outcome.result === 'failure';
    this.emit({
      type: failed ? 'step_error' : 'step_complete',
      phase,
      step: stepId,
      status: failed ? 'failed' : 'completed',
      duration_ms: duration,
      metadata: {
        attempt: step.attempts,
        result: outcome.result,
        decided_by: outcome.decided_by,
        exit_code: exitCode,
        ...spent,
        loaded,
      },
      ...(failed && { error: runEventError(stepErrorCode(outcome), exitCode) }),
    }, step.completed_at);
    this.warnLeftOut(leftOut.fields, phase, stepId);
  }

  /**
   * Close a phase after its steps ran. It fails if any step failed and completes
   * when every step is done; otherwise (some steps were not run) it stays in progress.
   */
  finishPhase(phase: string): void {
    const phaseState = this.phase(phase);
    const before = phaseState.status;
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

    if (phaseState.status === before) return;
    if (failed) {
      this.emit({ type: 'phase_error', phase, status: 'failed', error: runEventError('step_failed') });
    } else {
      this.emit({ type: 'phase_complete', phase, status: 'completed' }, phaseState.completed_at);
    }
  }

  /**
   * Close the run. With `failureMessage` the run fails. Otherwise it completes when
   * every step of every enabled phase is done, fails when any step failed, and is
   * paused when some steps were not run (for example a phase or step filter).
   * A run that stopped can fail afterwards, when its last save shows another runner.
   * The event log gets `failureCode`, and not the text in `failureMessage`.
   * @returns The run's final status
   */
  finish(failureMessage?: string, failureCode: RunErrorCode = 'run_failed'): RunStatus {
    const steps = Object.values(this.data.phases)
      .filter((p) => p.enabled !== false)
      .flatMap((p) => Object.values(p.steps));
    const failedCount = steps.filter((s) => s.status === 'failed').length;

    if (failureMessage !== undefined) {
      this.data.status = 'failed';
      this.data.error = failureMessage;
      if (failureCode === 'other_runner' || failureCode === 'save_required') this.data.error_code = failureCode;
      // It can have completed, or stopped for an approval, a moment ago
      delete this.data.completed_at;
      delete this.data.awaiting_approval;
      delete this.data.pause_reason;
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

    const metadata: RunEventMetadata = {
      run_status: this.data.status,
      // A state file that a session wrote may lack the list
      steps_completed: this.data.steps_completed?.length ?? 0,
      ...usage(this.data.cost_usd, this.data.tokens_used),
      failure_recoveries: this.data.failure_recoveries?.length ?? 0,
    };
    if (this.data.status === 'failed') {
      const error = failureMessage !== undefined ? runEventError(failureCode) : runEventError('steps_failed', failedCount);
      this.emit({ type: 'workflow_error', status: 'failed', metadata, error });
    } else if (this.data.status === 'completed') {
      this.emit({ type: 'workflow_complete', status: 'completed', metadata }, this.data.completed_at);
    } else {
      this.emit({ type: 'checkpoint', status: 'pending', metadata });
    }
    return this.data.status;
  }

  /** Record a warning in the event log: what it is about, and the number of steps it is about or its reason, if it has one */
  recordWarning(code: RunWarningCode, steps?: number, reason?: RunSaveReason | RunPushReason): void {
    this.emit({ type: 'warning', metadata: { code, steps, reason } }, this.timestamp());
  }

  /** Record what the next save says of the work. It is no transition, so it has no event */
  recordWork({ commit, unsaved }: RunWork): void {
    this.data.work = { commit, unsaved };
    this.save();
  }

  /**
   * Record what a stop of the run archived: in the state, for the latest attempt of every
   * step, and in the log, on the last line of the stop. A warning with `reason` comes before it.
   * @param isArchived - Whether all detail of an attempt is in storage. Undefined when it has
   *   none on this machine, or nobody looked: what an earlier stop archived then stays so
   * @param unnamed - Whether detail was sent that belongs to no attempt of the run
   * @returns What the log's line says. The run is not archived while a step is not
   */
  recordDetailArchive(
    stop: RunDetailArchiveStop,
    isArchived: (phase: string, stepId: string, attempt: number) => boolean | undefined,
    reason?: RunArchiveReason,
    unnamed = false
  ): RunDetailArchiveStop {
    let archived = stop.archived;
    for (const [phase, { steps }] of Object.entries(this.data.phases)) {
      for (const [id, step] of Object.entries(steps ?? {})) {
        if (!step.attempts) continue;
        const now = isArchived(phase, id, step.attempts);
        const before = step.detail;
        const stays = before?.archived === true && !now && (now === undefined || before.storage !== stop.storage);
        if (!stays) step.detail = { archived: now === true, storage: stop.storage };
        if (!step.detail?.archived) archived = false;
      }
    }
    const leftOut = leftOutFields();
    const written = writableArchiveStop({ ...stop, archived }, leftOut.add);
    if (unnamed) leftOut.add('detail_archive.attempts');
    try {
      this.save();
    } finally {
      if (reason) this.emit({ type: 'warning', metadata: { code: 'detail_not_archived', reason } });
      this.warnLeftOut(leftOut.fields);
      this.emit({ type: 'checkpoint', metadata: { detail_archive: written } });
    }
    return written;
  }

  /** Warn about the fields whose value was left out, each once. The warning names the first step it happened on */
  private warnLeftOut(fields: Iterable<RunFactField>, phase?: string, step?: string): void {
    for (const field of fields) {
      if (this.fieldsNotWritten.has(field)) continue;
      this.fieldsNotWritten.add(field);
      this.emit({ type: 'warning', phase, step, metadata: { code: 'fact_not_written', field } });
      try {
        this.onFactLeftOut?.(field);
      } catch {
        // The run does not stop for a fact, nor for what its caller does about it
      }
    }
  }

  /** Steps first, as a plugin run records a phase it skips */
  private emitSkippedPhase(phase: string, stepIds: string[]): void {
    for (const step of stepIds) this.emit({ type: 'step_complete', phase, step, status: 'skipped' });
    this.emit({ type: 'phase_skip', phase, status: 'skipped' });
  }

  /**
   * Write an event for a transition that was just saved, at the time the state gives it.
   * A phase that is not one of FABER's is in the state file only: no event can name it.
   */
  private emit(event: RunEventInput, timestamp = this.data.updated_at): void {
    if (event.phase !== undefined && !isEventPhase(event.phase)) return;
    this.events.append(event, timestamp);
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
