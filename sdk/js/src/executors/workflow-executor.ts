/**
 * @fractary/faber - Workflow Executor
 *
 * Deterministic workflow executor for CLI-native mode.
 * Code controls the step iteration loop — no LLM needed for orchestration.
 * Each step is dispatched to its configured executor (Claude API, OpenAI, HTTP, etc.).
 *
 * This is the multi-model successor to the legacy FaberWorkflow.run() and the
 * deterministic executor bash prototype (execute-workflow.sh).
 *
 * @example
 * ```typescript
 * const registry = ExecutorRegistry.createDefault();
 * const executor = new WorkflowExecutor(registry);
 * const result = await executor.execute(plan, { workId: '123' });
 * ```
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type {
  ExecutionContext,
  ExecutorResult,
  StepExecutorConfig,
  StepRuntimeConfig,
  StepPromptContext,
  StepWorkflowMetadata,
  HarnessType,
  RuntimeDefaults,
} from './types.js';
import { resolveRuntimeConfig, PERMISSION_MODES } from './types.js';
import { ExecutorRegistry } from './registry.js';
import { found, givenFacts, pluginFacts, workflowHash } from './facts.js';
import type { ExecutorWorkflow } from './plan-workflow.js';
import { applyStepResponse, COMMAND_PROVIDER, findResponseBlock, listedErrors } from './step-response.js';
import { isShellPrompt } from './providers/claude-agent.js';
import type { ClaudeAgentExecuteOptions } from './providers/claude-agent.js';
import type {
  ResolvedPhase,
  ResolvedWorkflow,
  WorkflowStep,
  WorkflowFileConfig,
  StepResultHandling,
  WorkflowAutonomyConfig,
} from '../workflow/resolver.js';
import type { RunHarness, RunSaveErrorCode, RunStateStore, RunStatus } from '../state/run-state.js';
import type { RunStepFacts } from '../state/run-facts.js';
import { runEventError } from '../state/run-events.js';
import type { RunApprovalReason, RunErrorCode, RunWarningCode } from '../state/run-events.js';
import { RunDetail } from '../state/run-detail.js';
import type { RunDetailLog } from '../state/run-detail.js';
import { ARCHIVE_TIMEOUT_MS, archiveRunDetail } from '../state/run-detail-archive.js';
import type { RunDetailArchive, RunDetailArchiveOutcome, RunStepAttempt } from '../state/run-detail-archive.js';
import { stepsOnlyInLog } from '../state/run-progress.js';
import { readEventLog } from '../state/run-ref.js';
import { RunSaver, copyRefused } from '../state/run-save.js';
import type { RunSaveMode } from '../defaults.js';

// ============================================================================
// Types
// ============================================================================

/** Phase names in execution order */
const PHASE_ORDER = ['frame', 'architect', 'build', 'evaluate', 'release'] as const;
/** Characters of a failed step's output passed to its on_failure handler */
const HANDLER_OUTPUT_TAIL = 4000;
/** The error of a step whose executor threw. The exception's message can hold output, so it goes to local detail. */
const EXECUTOR_THREW = 'Step executor threw an error';
/** The error of a run that something else ended. What was thrown is text from outside the runner, so it is not in the record */
const RUN_FAILED = runEventError('run_failed').message;
/** The error of a run that stopped over its saves */
const SAVE_ERRORS: Record<RunSaveErrorCode, string> = {
  other_runner: 'Another runner continued this run',
  save_required: 'Run stopped: its last save is not on the code host, which faber.runs.save requires before a step starts',
};
/** Recovery plan actions, as RESULT-HANDLING.md documents them. Only these are named in the state file. */
const RECOVERY_ACTIONS = ['goto_step', 'retry', 'stop'];
/** Options for workflow execution */
export interface WorkflowExecuteOptions {
  /** Work item ID */
  workId: string;
  /** Issue context if available */
  issue?: { number: number; title: string; body: string };
  /** Working directory */
  workingDirectory?: string;
  /** Only run these phases (others are skipped) */
  phasesToRun?: string[];
  /** Only run this specific step */
  stepToRun?: string | null;
  /** Callback for step progress. What it throws is a warning, and the run goes on */
  onStepStart?: (phase: string, step: WorkflowStep, index: number, total: number) => void;
  /** Callback for step completion. What it throws is a warning, and the run goes on */
  onStepComplete?: (phase: string, step: WorkflowStep, result: ExecutorResult) => void;
  /** Callback for phase start. What it throws is a warning, and the run goes on */
  onPhaseStart?: (phase: string) => void;
  /** Callback for phase complete. What it throws is a warning, and the run goes on */
  onPhaseComplete?: (phase: string, status: 'completed' | 'failed' | 'skipped') => void;

  // ── CLI-native execution options ───────────────────────────────────

  /** Run ID for state tracking (defaults to the run ID of `runState`) */
  runId?: string;
  /** Plan ID for metadata */
  planId?: string;
  /** Plan file path for metadata */
  planPath?: string;
  /** State file path for metadata (defaults to the state file of `runState`) */
  statePath?: string;
  /** Git branch name */
  branch?: string;
  /** Version of the CLI for the run's record, when it is the caller */
  cliVersion?: string;
  /**
   * The workflow as planned, before this invocation's options changed it. The run's
   * record has its hash, and nothing else reads it (default: the workflow that runs)
   */
  plannedWorkflow?: ExecutorWorkflow;

  /** CLI-level harness override (applies to all steps) */
  cliHarness?: HarnessType;
  /** CLI-level model override (applies to all steps) */
  cliModel?: string;
  /**
   * Claude Code plugin directories to load into every agent session, on top
   * of the plugins the project's settings enable, such as the pack an eval runs
   */
  plugins?: string[];
  /**
   * A Claude settings file applied to every agent session on top of the
   * project's settings, such as the permissions an eval's trials get
   */
  settings?: string;
  /**
   * Spending cap for the run in USD, such as an eval trial's budget, counting
   * the cost already recorded in `runState`. Each agent session gets what is
   * left as its `maxBudgetUsd`, and no step, retry or on_failure handler
   * starts once it is spent: the run stops failed, and a step that could not
   * start stays pending, so the run can resume with a larger cap.
   */
  maxCostUsd?: number;

  /**
   * Persistent run state. When set, progress is saved and written to the run's
   * event log after every step transition, and steps already completed in this run are skipped, so an
   * interrupted or failed run can be resumed.
   */
  runState?: RunStateStore;
  /** Callback for a step skipped because it already completed in this run. What it throws is a warning, and the run goes on */
  onStepSkipped?: (phase: string, step: WorkflowStep, reason: string) => void;

  /**
   * Steps a person approved for this invocation. A step behind an approval
   * gate runs only when listed here; otherwise the run stops before it with
   * status `awaiting_approval`.
   */
  approvedSteps?: string[];
  /**
   * Who gave that approval, for the run's committed record: the operating-system
   * user of this invocation. Leave it out to record no name. It is a label, not proof
   */
  approvedBy?: string;
  /** Callback when the run stops before a step that needs approval. What it throws is a warning, and the run goes on */
  onApprovalRequired?: (phase: string, step: WorkflowStep, reason: string) => void;

  /** Callback before a failed step runs again; `attempt` is the attempt about to start. What it throws is a warning, and the run goes on */
  onStepRetry?: (phase: string, step: WorkflowStep, attempt: number, reason: string) => void;
  /** Callback after a failed step's on_failure handler (a slash command) ran. What it throws is a warning, and the run goes on */
  onFailureHandler?: (phase: string, step: WorkflowStep, handler: string, result: ExecutorResult) => void;
  /**
   * Callback for a warning: about how the run is configured, given before any
   * step runs, or that the run's local detail or event log is not saved, or its
   * detail not archived, or that a callback failed. What it throws is a warning in the
   * result, and the run goes on
   */
  onWarning?: (message: string) => void;

  /**
   * Where the run's local detail is sent at each stop, when the project names a
   * storage for it: `readDetailArchive` finds it. Without it, or without
   * `runState`, no detail leaves the machine. Nothing about it fails the run
   */
  detailArchive?: RunDetailArchive;
  /** Longest that the archive of one stop may take, in milliseconds (default 120000). A file that is being read is read to its end */
  detailArchiveTimeoutMs?: number;
  /** Callback at each stop of a run with run state, with what was archived. What it throws is ignored */
  onDetailArchive?: (outcome: RunDetailArchiveOutcome) => void;

  /**
   * Save the run's summary to its git ref, `refs/faber/runs/{run_id}`, at the end of every
   * step attempt and at every stop, and push it unless this is `local`: `readRunSave` reads
   * the setting. Without it, or without `runState`, no ref is written. A save that fails is a
   * warning, and with `required` the run stops before its next step. In each mode the run
   * stops, failed, when another runner saved it meanwhile, and is not started at all when
   * another runner has it: `execute` then throws a RunNotStartedError, and the record is
   * as it was
   */
  save?: RunSaveMode;
  /** The setting for `save` could not be read: the run's log and its warnings say so */
  saveSettingNotRead?: boolean;
  /** Longest that one push of a save may take, in milliseconds (default 120000) */
  savePushTimeoutMs?: number;
}

/** The callbacks that tell the caller how a run goes. `onDetailArchive` is called apart from them */
type CallbackName = 'onPhaseStart' | 'onPhaseComplete' | 'onStepStart' | 'onStepComplete' | 'onStepSkipped' | 'onStepRetry'
  | 'onApprovalRequired' | 'onFailureHandler' | 'onWarning';

/** Calls a callback of the caller, if it is given. Nothing that it throws or rejects with comes out */
type Tell = <K extends CallbackName>(name: K, ...args: Parameters<NonNullable<WorkflowExecuteOptions[K]>>) => void;

/** What `execute` needs to know of a run that throws */
interface RunEnd {
  /** Ends the run in its record, unless it has ended. Set once the run began. It never throws */
  afterThrow?: () => Promise<void>;
  /** The run is over: what a callback rejects with from now on is for nobody */
  isOver: boolean;
}

/** A reason a step needs a person's approval */
interface ApprovalGate {
  /** For the event log */
  code: RunApprovalReason;
  /** For a person, and for the state file */
  text: string;
}

/** What happens after a step fails */
interface FailureDecision {
  /** retry: run the step again; stop: stop the run; continue: go on to the next step */
  action: 'retry' | 'stop' | 'continue';
  /** Why, when on_failure is not a plain `stop` */
  reason?: string;
  /** What the on_failure handler's session cost, when one ran */
  handlerCostUsd?: number;
  /** Why neither a retry nor the handler could start, if it was for the run's saves */
  saveError?: RunSaveErrorCode;
}

/** A failed step attempt, with what handling its on_failure needs */
interface FailedAttempt {
  step: WorkflowStep;
  phaseName: string;
  phase: ResolvedPhase;
  workflow: {
    executor?: StepExecutorConfig;
    phase_executors?: Partial<Record<string, StepExecutorConfig>>;
    result_handling?: StepResultHandling;
    defaults?: Partial<RuntimeDefaults>;
  };
  result: ExecutorResult;
  attempt: number;
  /** Retries already used in the phase */
  retriesUsed: number;
  context: ExecutionContext & ClaudeAgentExecuteOptions;
  phaseDefaults?: Partial<RuntimeDefaults>;
  cliOverrides?: Partial<StepRuntimeConfig>;
  options: WorkflowExecuteOptions;
  tell: Tell;
  runId?: string;
  /** The run's local detail, when it has run state */
  detail?: RunDetail;
  /** What is left of the run's spending cap, when it has one */
  budgetLeftUsd?: number;
  /** The run's saves, which can keep a handler from starting */
  saver?: RunSaver;
}

/** A step's runtime config, with its sessions limited to what is left of the run's spending cap */
function withinBudget(config: StepRuntimeConfig, budgetLeftUsd: number | undefined): StepRuntimeConfig {
  if (budgetLeftUsd === undefined) return config;
  // Never 0, which a session might read as no limit
  const left = Math.max(0.000001, Math.round(budgetLeftUsd * 1e6) / 1e6);
  return { ...config, maxBudgetUsd: config.maxBudgetUsd === undefined ? left : Math.min(config.maxBudgetUsd, left) };
}

/** The step a run stopped before, until a person approves it */
export interface ApprovalRequired {
  phase: string;
  step_id: string;
  /** Why the step needs approval */
  reason: string;
}

/** Result from a complete workflow execution */
export interface WorkflowExecuteResult {
  status: 'completed' | 'failed' | 'paused' | 'awaiting_approval';
  phases: PhaseExecuteResult[];
  duration_ms: number;
  steps_completed: number;
  steps_total: number;
  /** Steps skipped because they completed earlier in this run (resume) */
  steps_already_completed?: number;
  /** Run ID, when executed with run state */
  run_id?: string;
  /** Path of the run's state file, when executed with run state */
  state_path?: string;
  /** Final status recorded in the run state, when executed with run state */
  run_status?: RunStatus;
  /** Why the run stopped over its saves, if it did */
  error_code?: RunSaveErrorCode;
  /** Cost in USD of the run so far, across resumes, when executed with run state and the provider reports cost */
  cost_usd?: number;
  /** The step the run stopped before, when its status is `awaiting_approval` */
  awaiting_approval?: ApprovalRequired;
  /** Warnings, such as about steps that bypass permission checks, local detail or an event log that is not saved, or a callback that failed */
  warnings?: string[];
}

/** Result from a single phase */
export interface PhaseExecuteResult {
  phase: string;
  status: 'completed' | 'failed' | 'skipped' | 'awaiting_approval';
  steps: StepExecuteResult[];
  duration_ms: number;
}

/** Result from a single step */
export interface StepExecuteResult {
  stepId: string;
  stepName: string;
  /** Result of the step's last attempt */
  result: ExecutorResult;
  /** Times the step ran in this execution (more than 1 when it was retried) */
  attempts?: number;
}

// ============================================================================
// Workflow Executor
// ============================================================================

/**
 * What a step runs in, by the executor that runs it, for the run's record. A
 * configured harness that has no executor yet runs in another one (`harnessToExecutor`)
 */
const EXECUTOR_HARNESSES: ReadonlyMap<string, RunHarness> = new Map([
  ['claude-agent', 'claude-code'],
  ['claude', 'api'],
  ['openai', 'api'],
  ['openai-compatible', 'api'],
]);

export class WorkflowExecutor {
  constructor(private registry: ExecutorRegistry) {}

  /**
   * Execute a resolved workflow.
   *
   * Iterates through phases and steps deterministically.
   * For each step, resolves the executor from the config cascade
   * and dispatches execution.
   *
   * Routing priority:
   * 1. If step prompt starts with `!` → direct shell command (via claude-agent executor)
   * 2. If step has `harness` (directly or via cascade) → use harness-mapped executor
   * 3. If step has legacy `executor` config → use ExecutorRegistry
   * 4. Default → 'claude-agent' executor (Agent SDK)
   *
   * @param workflow - The workflow's fields that the executor reads. A resolved
   *   workflow's `inheritance_chain` is for the run's record only
   */
  async execute(
    workflow: ExecutorWorkflow & { inheritance_chain?: string[] },
    options: WorkflowExecuteOptions,
  ): Promise<WorkflowExecuteResult> {
    const { runState, save: mode } = options;
    // With a saver, its claim refuses such a copy, and names what the last save lacks
    if (!mode && runState?.state.error_code === 'other_runner') {
      throw copyRefused(runState.runId, options.planPath ?? path.join(path.dirname(runState.statePath), 'plan.json'), []);
    }
    const saver = runState && mode && new RunSaver(runState, {
      mode,
      workingDirectory: options.workingDirectory || process.cwd(),
      planPath: options.planPath,
      pushTimeoutMs: options.savePushTimeoutMs,
    });
    const end: RunEnd = { isOver: false };
    try {
      // Before anything happens, and before the record is changed
      const notStarted = await saver?.claim();
      if (notStarted) throw notStarted;
      return await this.run(workflow, options, saver, end);
    } catch (error) {
      await end.afterThrow?.();
      throw error;
    } finally {
      end.isOver = true;
      saver?.end();
    }
  }

  /** The steps of the workflow that only the run's log here has as completed */
  private stepsInLogOnly({ eventsPath, state }: RunStateStore, workflow: ExecutorWorkflow): string[] {
    try {
      const inPlan = new Set(PHASE_ORDER.filter((name) => workflow.phases[name].enabled).flatMap((name) => workflow.phases[name].steps.map(({ id }) => `${name}:${id}`)));
      return stepsOnlyInLog(readEventLog(eventsPath), state).filter((step) => inPlan.has(step));
    } catch {
      // A log that cannot be read has a warning of its own
      return [];
    }
  }

  private async run(
    workflow: ExecutorWorkflow & { inheritance_chain?: string[] },
    options: WorkflowExecuteOptions,
    saver: RunSaver | undefined,
    end: RunEnd,
  ): Promise<WorkflowExecuteResult> {
    const startTime = Date.now();
    const phaseResults: PhaseExecuteResult[] = [];
    let totalStepsCompleted = 0;
    let totalSteps = 0;
    let workflowFailed = false;
    let workflowError: string | undefined;
    let workflowErrorCode: RunErrorCode | undefined;
    let saveError: RunSaveErrorCode | undefined;
    let globalStepIndex = 0;
    let stepsAlreadyCompleted = 0;
    let awaitingApproval: ApprovalRequired | undefined;
    const approvedSteps = new Set(options.approvedSteps ?? []);
    // Retries used per phase, when there is no run state to record them
    const retriesUsed = new Map<string, number>();
    const runState = options.runState;
    const runId = options.runId ?? runState?.runId;
    const workingDirectory = options.workingDirectory || process.cwd();
    const statePath = options.statePath ?? runState?.statePath;

    // Build CLI overrides for runtime config resolution
    const plugins = options.plugins && options.plugins.length > 0 ? options.plugins : undefined;
    const cliOverrides: Partial<StepRuntimeConfig> | undefined =
      (options.cliHarness || options.cliModel || plugins || options.settings)
        ? { harness: options.cliHarness, model: options.cliModel, plugins, settings: options.settings }
        : undefined;

    // Spending cap: what the run's sessions have cost, across resumes
    const maxCost = options.maxCostUsd;
    let spentUsd = runState?.state.cost_usd ?? 0;
    const budgetLeft = (): number | undefined => (maxCost === undefined ? undefined : maxCost - spentUsd);

    // Permission modes: an unknown mode stops the run before any step runs,
    // and steps that bypass permission checks are reported once
    const warnings: string[] = [];
    const report = (message: string): void => {
      warnings.push(message);
      tell('onWarning', message);
    };
    // A callback reports and decides nothing. What it throws is text from outside the
    // runner, so the caller hears of it, once for each callback, and the record does not
    const failedCallbacks = new Set<CallbackName>();
    const callbackFailed = (name: CallbackName, error: unknown): void => {
      if (end.isOver || failedCallbacks.has(name)) return;
      failedCallbacks.add(name);
      const text = found(() => String(error instanceof Error ? error.message : error));
      report(`The callback ${name} failed, which changes nothing about the run${text ? `: ${text}` : ''}`);
    };
    const tell: Tell = (name, ...args) => {
      try {
        const callback = options[name] as ((...given: unknown[]) => unknown) | undefined;
        // It can be an async function too. The run does not wait for it
        void Promise.resolve(callback?.apply(options, args)).catch((error: unknown) => callbackFailed(name, error));
      } catch (error) {
        callbackFailed(name, error);
      }
    };
    const warn = (message: string, code: RunWarningCode, steps?: number): void => {
      try {
        report(message);
      } finally {
        runState?.recordWarning(code, steps);
      }
    };
    saver?.onWarning((message, code, reason) => {
      try {
        report(message);
      } finally {
        if (code) runState?.recordWarning(code, undefined, reason);
      }
    });
    // The log writes its own warning about this, once it can be written again
    runState?.onEventWriteFailure(() =>
      report("The run's event log (events.jsonl) could not be written, so events are missing from it"));
    runState?.onFactNotWritten((field) =>
      report(`The run's record lacks a value of ${field}: it is not in the form that the record allows`));
    // Output and error text go to the run's local detail, never to its committed state file
    const detail = runState && new RunDetail(runState, {
      workingDirectory: options.workingDirectory || process.cwd(),
      onWarning: warn,
    });
    // At every stop, once its state is saved, the run's detail goes to the storage the caller names
    const ran: RunStepAttempt[] = [];
    const archiveDetail = async (): Promise<void> => {
      if (!runState || !detail) return;
      const timeoutMs = options.detailArchiveTimeoutMs ?? ARCHIVE_TIMEOUT_MS;
      const outcome = await archiveRunDetail(runState, detail, options.detailArchive, { ran, timeoutMs, onWarning: report });
      // It can be an async function too
      void Promise.resolve(found(() => options.onDetailArchive?.(outcome))).catch(() => undefined);
    };
    let hasEnded = false;
    /** End a stop whose state is saved. The run fails after all when its last save shows another runner */
    const closeOut = async (): Promise<RunSaveErrorCode | undefined> => {
      hasEnded = true;
      await archiveDetail();
      if (!saver || saver.refused) return undefined;
      await saver.save();
      if (!saver.refused) return undefined;
      runState?.finish(SAVE_ERRORS.other_runner, 'other_runner');
      await archiveDetail();
      return 'other_runner';
    };
    // The phase and the step attempt that the record has no end of yet
    let openPhase: string | undefined;
    let openStep: { phase: string; id: string } | undefined;
    /** End the run, unless it has ended, when something threw that the run has no end of its own for */
    const afterThrow = async (): Promise<void> => {
      if (!runState || hasEnded) return;
      const parts: Array<() => unknown> = [
        (): void => {
          const isCutOff = openStep && runState.state.phases[openStep.phase]?.steps[openStep.id]?.status === 'in_progress';
          if (openStep && isCutOff) runState.finishStep(openStep.phase, openStep.id, { result: 'failure' });
        },
        (): unknown => openPhase && runState.finishPhase(openPhase),
        (): unknown => (saver?.refused ? runState.finish(SAVE_ERRORS.other_runner, 'other_runner') : runState.finish(RUN_FAILED, 'run_failed')),
        closeOut,
      ];
      for (const part of parts) {
        try {
          await part();
        } catch {
          // What was thrown first is what the caller gets
        }
      }
    };
    /** End the run in the way that `write` does. When that throws, `afterThrow` ends it */
    const endWith = async (write: () => unknown): Promise<void> => {
      try {
        await write();
        await closeOut();
      } catch {
        // What was thrown first is what the caller gets
      }
    };
    runState?.begin({
      cli_version: options.cliVersion,
      // A harness can load others, from the project's settings: with none to name here, they are not known
      plugins: pluginFacts(plugins, workingDirectory),
      inheritance_chain: workflow.inheritance_chain,
      workflow_hash: workflowHash(options.plannedWorkflow ?? workflow),
    });
    end.afterThrow = afterThrow;
    const failedResult = (code: RunSaveErrorCode): WorkflowExecuteResult => ({
      status: 'failed',
      phases: phaseResults,
      duration_ms: Date.now() - startTime,
      steps_completed: totalStepsCompleted,
      steps_total: totalSteps,
      error_code: code,
      ...(warnings.length > 0 && { warnings }),
      ...(runState && {
        steps_already_completed: stepsAlreadyCompleted,
        run_id: runState.runId,
        state_path: runState.statePath,
        run_status: runState.state.status,
        cost_usd: runState.state.cost_usd,
      }),
    });
    let bypass: string[];
    try {
      bypass = this.checkPermissionModes(workflow, options, cliOverrides);
    } catch (error) {
      await endWith(() => runState?.finish(error instanceof Error ? error.message : String(error), 'unknown_permission_mode'));
      throw error;
    }
    if (bypass.length > 0) warn(bypassWarning(bypass), 'permissions_bypassed', bypass.length);
    if (options.saveSettingNotRead) {
      warn('The setting faber.runs.save could not be read from .fractary/config.yaml, so the record of this run stays on this machine', 'save_setting_not_read');
    }
    saver?.reportClaim();
    const again = runState ? this.stepsInLogOnly(runState, workflow) : [];
    if (again.length > 0) {
      // For a person, and not for the record: a session can have started a finished step again on purpose
      const [runs, them] = again.length === 1 ? ['this step runs', 'it'] : ['these steps run', 'them'];
      report(`The event log of this run has ${again.join(', ')} as completed and its state file does not. The state decides, so ${runs} again when the run gets to ${them}`);
    }

    // Count total steps
    for (const phaseName of PHASE_ORDER) {
      const phase = workflow.phases[phaseName];
      if (phase.enabled) {
        totalSteps += phase.steps.length;
      }
    }

    // With `required`, nothing starts before the code host has a first save of this run
    const notStarted = options.save === 'required' ? await saver?.whyNotStart() : undefined;
    if (notStarted) {
      runState?.finish(SAVE_ERRORS[notStarted], notStarted);
      return failedResult(await closeOut() ?? notStarted);
    }

    // Track outputs from previous steps for context
    const previousOutputs: Record<string, Record<string, unknown>> = {};

    for (const phaseName of PHASE_ORDER) {
      const phase = workflow.phases[phaseName];

      // Skip disabled phases
      if (!phase.enabled) {
        runState?.skipPhase(phaseName);
        phaseResults.push({
          phase: phaseName,
          status: 'skipped',
          steps: [],
          duration_ms: 0,
        });
        continue;
      }

      // Skip if not in phasesToRun filter
      if (options.phasesToRun && !options.phasesToRun.includes(phaseName)) {
        phaseResults.push({
          phase: phaseName,
          status: 'skipped',
          steps: [],
          duration_ms: 0,
        });
        continue;
      }

      // Execute phase
      tell('onPhaseStart', phaseName);
      runState?.startPhase(phaseName);
      openPhase = phaseName;
      const phaseStartTime = Date.now();
      const stepResults: StepExecuteResult[] = [];
      let phaseFailed = false;

      // Get phase-level defaults
      const phaseDefaults = workflow.phase_defaults?.[phaseName];

      // A phase gate applies once, before the first step of the phase runs
      let phaseEntered = runState?.hasPhaseStarted(phaseName) ?? false;

      for (let i = 0; i < phase.steps.length; i++) {
        const step = phase.steps[i];

        // If stepToRun is specified, skip all other steps
        if (options.stepToRun && step.id !== options.stepToRun) {
          globalStepIndex++;
          continue;
        }

        // Resume: a step already completed in this run is not executed again
        if (runState?.isStepDone(phaseName, step.id)) {
          stepsAlreadyCompleted++;
          totalStepsCompleted++;
          globalStepIndex++;
          tell('onStepSkipped', phaseName, step, 'already completed in this run');
          continue;
        }

        // Approval gate: a gated step runs only when a person approved it for
        // this invocation. Nothing else (autonomy level, unattended runs)
        // counts as approval.
        const gates = this.approvalGates(step, phaseName, phase, workflow.autonomy, phaseEntered);
        if (gates.length > 0) {
          if (!approvedSteps.has(step.id)) {
            const reason = gates.map((gate) => gate.text).join('; ');
            awaitingApproval = { phase: phaseName, step_id: step.id, reason };
            runState?.awaitApproval(phaseName, step.id, reason, gates.map((gate) => gate.code));
            tell('onApprovalRequired', phaseName, step, reason);
            break;
          }
        }
        // Before an approval is used: the step stays pending, and the run can resume
        saveError = await saver?.whyNotStart();
        if (saveError) {
          phaseFailed = true;
          break;
        }
        if (gates.length > 0) runState?.approveStep(phaseName, step.id, options.approvedBy);
        phaseEntered = true;

        // No step starts once the run's budget is spent: it stays pending
        const budgetBeforeStep = budgetLeft();
        if (budgetBeforeStep !== undefined && budgetBeforeStep <= 0) {
          phaseFailed = true;
          workflowErrorCode = 'budget_spent';
          workflowError =
            `Run stopped before ${phaseName}:${step.id}: its sessions have cost ` +
            `$${spentUsd.toFixed(2)} of its $${(maxCost ?? 0).toFixed(2)} budget`;
          break;
        }

        tell('onStepStart', phaseName, step, i, phase.steps.length);

        const runtimeConfig = this.stepRuntimeConfig(step, phaseDefaults, workflow.defaults, cliOverrides);

        // Build workflow metadata for system prompt
        const metadata: StepWorkflowMetadata = {
          work_id: options.workId,
          plan_id: options.planId,
          run_id: runId,
          state_path: statePath,
          plan_path: options.planPath,
          branch: options.branch,
          phase: phaseName,
          step_id: step.id,
          step_index: globalStepIndex,
          steps_total: totalSteps,
          project_root: options.workingDirectory || process.cwd(),
        };

        // Build prompt context (workflow prompt + phase prompt + metadata)
        const promptContext: StepPromptContext = {
          workflowPrompt: workflow.prompt || workflow.defaults?.prompt,
          phasePrompt: phaseDefaults?.prompt,
          metadata,
        };

        // Build execution context (extended with runtime config and prompt context)
        const context: ExecutionContext & ClaudeAgentExecuteOptions = {
          workId: options.workId,
          phase: phaseName,
          stepId: step.id,
          stepName: step.name,
          previousOutputs,
          issue: options.issue,
          workingDirectory: options.workingDirectory || process.cwd(),
          runId,
          runtimeConfig,
          promptContext,
        };

        // Run the step. When it fails, on_failure decides whether it runs
        // again (capped by the phase's max_retries), the run stops, or the
        // run goes on to the next step.
        let result: ExecutorResult | undefined;
        let attempt = 0;
        let failure: FailureDecision | undefined;
        for (;;) {
          // No retry starts once the run's budget is spent
          const left = budgetLeft();
          if (result && left !== undefined && left <= 0) {
            failure = { action: 'stop', reason: 'the run\'s budget is spent' };
            break;
          }
          attempt++;
          const attemptConfig = withinBudget(runtimeConfig, left);
          context.runtimeConfig = attemptConfig;
          const facts = this.stepFacts(step, phaseName, workflow, attemptConfig, context);
          context.sessionId = facts.session_id;
          openStep = { phase: phaseName, id: step.id };
          runState?.startStep(phaseName, step.id, facts);
          if (runState) ran.push({ phase: phaseName, step: step.id, attempt: runState.stepAttempts(phaseName, step.id) });
          // A shell step keeps its output instead
          const transcript = facts.kind === 'agent' ? detail?.transcript(phaseName, step.id) : undefined;
          const attemptStartTime = Date.now();
          try {
            result = await this.dispatchWithTranscript(transcript, step, phaseName, workflow, attemptConfig, context);
          } catch (error) {
            await endWith(async () => {
              detail?.writeStepFile(phaseName, step.id, 'error.txt', error instanceof Error ? error.message : String(error));
              runState?.finishStep(phaseName, step.id, {
                result: 'failure',
                error: EXECUTOR_THREW,
                duration_ms: Date.now() - attemptStartTime,
                decided_by: 'executor_error',
              });
              await saver?.save();
              runState?.finishPhase(phaseName);
              if (saver?.refused) runState?.finish(SAVE_ERRORS.other_runner, 'other_runner');
              else runState?.finish(`Step ${phaseName}:${step.id} failed: ${EXECUTOR_THREW}`, 'step_failed');
            });
            throw error;
          }
          // The step's own FABER response block decides its status
          result = applyStepResponse(result, { requireResponse: step.role === 'validator' });
          spentUsd += result.metadata.cost_usd ?? 0;
          if (detail) this.writeStepDetail(detail, phaseName, step.id, result);
          runState?.finishStep(phaseName, step.id, {
            result: result.status,
            error: result.error,
            reason: result.reason,
            duration_ms: result.metadata.duration_ms,
            cost_usd: result.metadata.cost_usd,
            tokens_used: result.metadata.tokens_used,
            decided_by: result.decided_by,
            exit_code: result.metadata.exit_code,
            loaded: result.loaded,
            facts_not_written: result.facts_not_written,
          });
          openStep = undefined;
          await saver?.save();
          tell('onStepComplete', phaseName, step, result);

          if (saver?.refused) {
            saveError = 'other_runner';
            break;
          }
          if (result.status !== 'failure') break;
          failure = await this.handleFailure({
            step,
            phaseName,
            phase,
            workflow,
            result,
            attempt,
            retriesUsed: runState?.retryCount(phaseName) ?? retriesUsed.get(phaseName) ?? 0,
            context,
            phaseDefaults,
            cliOverrides,
            options,
            tell,
            runId,
            detail,
            budgetLeftUsd: budgetLeft(),
            saver,
          });
          spentUsd += failure.handlerCostUsd ?? 0;
          saveError = failure.saveError;
          if (failure.action !== 'retry') break;
          retriesUsed.set(phaseName, (retriesUsed.get(phaseName) ?? 0) + 1);
          tell('onStepRetry', phaseName, step, attempt + 1, failure.reason ?? 'retry');
        }

        if (result === undefined) {
          throw new Error(`Step ${phaseName}:${step.id} did not run`);
        }

        stepResults.push({
          stepId: step.id,
          stepName: step.name,
          result,
          attempts: attempt,
        });

        // Track outputs
        previousOutputs[step.id] = {
          output: result.output,
          status: result.status,
        };

        totalStepsCompleted++;
        globalStepIndex++;

        if (saveError) {
          phaseFailed = true;
          break;
        }
        if (result.status === 'failure' && failure?.action === 'stop') {
          phaseFailed = true;
          workflowErrorCode = 'step_failed';
          workflowError =
            `Step ${phaseName}:${step.id} failed` +
            (attempt > 1 ? ` after ${attempt} attempts` : '') +
            (result.error ? `: ${result.error}` : '') +
            (failure.reason ? ` (${failure.reason})` : '');
          break;
        }
        // on_failure: continue goes on to the next step; the run ends failed
      }

      if (awaitingApproval) {
        // The phase is not finished: it continues when the run resumes
        phaseResults.push({
          phase: phaseName,
          status: 'awaiting_approval',
          steps: stepResults,
          duration_ms: Date.now() - phaseStartTime,
        });
        break;
      }

      const phaseStatus = phaseFailed ? 'failed' : 'completed';
      phaseResults.push({
        phase: phaseName,
        status: phaseStatus,
        steps: stepResults,
        duration_ms: Date.now() - phaseStartTime,
      });

      runState?.finishPhase(phaseName);
      openPhase = undefined;
      tell('onPhaseComplete', phaseName, phaseStatus);

      if (phaseFailed) {
        workflowFailed = true;
        break;
      }
    }

    if (awaitingApproval) {
      const durationMs = Date.now() - startTime;
      const refused = await closeOut();
      if (refused) return failedResult(refused);
      return {
        status: 'awaiting_approval',
        phases: phaseResults,
        duration_ms: durationMs,
        steps_completed: totalStepsCompleted,
        steps_total: totalSteps,
        awaiting_approval: awaitingApproval,
        ...(warnings.length > 0 && { warnings }),
        ...(runState && {
          steps_already_completed: stepsAlreadyCompleted,
          run_id: runState.runId,
          state_path: runState.statePath,
          run_status: runState.state.status,
          cost_usd: runState.state.cost_usd,
        }),
      };
    }

    // The retry of a push can show another runner too
    if (saver?.refused) saveError = 'other_runner';
    if (saveError) {
      runState?.finish(SAVE_ERRORS[saveError], saveError);
      return failedResult(await closeOut() ?? saveError);
    }
    const runStatus = runState?.finish(workflowFailed ? workflowError : undefined, workflowErrorCode);
    const durationMs = Date.now() - startTime;
    const refused = await closeOut();
    if (refused) return failedResult(refused);

    return {
      status: workflowFailed ? 'failed' : 'completed',
      phases: phaseResults,
      duration_ms: durationMs,
      steps_completed: totalStepsCompleted,
      steps_total: totalSteps,
      ...(warnings.length > 0 && { warnings }),
      ...(runState && {
        steps_already_completed: stepsAlreadyCompleted,
        run_id: runState.runId,
        state_path: runState.statePath,
        run_status: runStatus,
        cost_usd: runState.state.cost_usd,
      }),
    };
  }

  /** Save what a step attempt printed, and the errors behind its failure, as local detail */
  private writeStepDetail(detail: RunDetail, phaseName: string, stepId: string, result: ExecutorResult): void {
    const write = (name: string, content: string): void => void detail.writeStepFile(phaseName, stepId, name, content);
    if (result.metadata.provider === COMMAND_PROVIDER) write('output.txt', printedOutput(result));
    if (result.errors?.length) write('errors.json', JSON.stringify(result.errors, null, 2) + '\n');
    if (result.error_detail) write('error.txt', result.error_detail);
  }

  /** What is known of a step attempt before it runs: what runs it, and what it is given */
  private stepFacts(
    step: WorkflowStep,
    phaseName: string,
    workflow: {
      executor?: StepExecutorConfig;
      phase_executors?: Partial<Record<string, StepExecutorConfig>>;
    },
    runtimeConfig: StepRuntimeConfig,
    context: ExecutionContext & ClaudeAgentExecuteOptions,
  ): RunStepFacts {
    const role = step.role === 'validator' ? 'validator' : 'maker';
    // An executor that is not registered ends the step when it is dispatched, not here
    const config = found(() => this.routeStep(step, phaseName, workflow, runtimeConfig));
    const provider = config?.provider ?? null;
    if (provider === 'claude-agent' && found(() => isShellPrompt(step.prompt))) {
      return { role, kind: 'shell', provider: COMMAND_PROVIDER };
    }
    const session = found(() => config && this.registry.get(config.provider).describeSession?.(context, config));
    return {
      role,
      kind: 'agent',
      harness: provider === null ? null : EXECUTOR_HARNESSES.get(provider) ?? null,
      provider,
      model: session?.model,
      // A new session for every attempt: an ID cannot be used twice
      ...(session?.acceptsSessionId && { session_id: randomUUID() }),
      given: givenFacts(step.prompt, context.workingDirectory, runtimeConfig.plugins, session?.files),
    };
  }

  /**
   * Run a step whose session has a transcript, if it has one. An executor that
   * hands over no message, such as one that calls a model's API, gets a transcript
   * of two lines: what it was asked, and what it returned.
   */
  private async dispatchWithTranscript(
    transcript: RunDetailLog | undefined,
    step: WorkflowStep,
    phaseName: string,
    workflow: {
      executor?: StepExecutorConfig;
      phase_executors?: Partial<Record<string, StepExecutorConfig>>;
    },
    runtimeConfig: StepRuntimeConfig,
    context: ExecutionContext & ClaudeAgentExecuteOptions,
  ): Promise<ExecutorResult> {
    let result: ExecutorResult | undefined;
    try {
      result = await this.dispatchStep(step, phaseName, workflow, runtimeConfig, { ...context, onSessionMessage: transcript?.append });
      return result;
    } finally {
      if (transcript?.count === 0) {
        const config = found(() => this.routeStep(step, phaseName, workflow, runtimeConfig));
        const model = result?.metadata?.model ?? config?.model ?? runtimeConfig.model ?? null;
        transcript.append({ type: 'request', provider: config?.provider ?? null, model, prompt: step.prompt });
        // An executor that threw returned nothing. What it threw is in error.txt
        transcript.append({ type: 'response', status: result?.status ?? 'failure', output: result?.output ?? '' });
      }
    }
  }

  /**
   * Route a step to its executor and run it.
   */
  private dispatchStep(
    step: WorkflowStep,
    phaseName: string,
    workflow: {
      executor?: StepExecutorConfig;
      phase_executors?: Partial<Record<string, StepExecutorConfig>>;
    },
    runtimeConfig: StepRuntimeConfig,
    context: ExecutionContext & ClaudeAgentExecuteOptions,
  ): Promise<ExecutorResult> {
    const config = this.routeStep(step, phaseName, workflow, runtimeConfig);
    return this.registry.get(config.provider).execute(step.prompt, context, config);
  }

  /**
   * Find the executor of a step, by its name in the registry, and its config.
   *
   * Routing priority:
   * 1. If step prompt starts with `!` → direct shell command (via claude-agent executor)
   * 2. If step has `harness` (directly or via cascade) → use harness-mapped executor
   * 3. If step has legacy `executor` config → use ExecutorRegistry
   * 4. Default → 'claude-agent' executor (Agent SDK)
   */
  private routeStep(
    step: WorkflowStep,
    phaseName: string,
    workflow: {
      executor?: StepExecutorConfig;
      phase_executors?: Partial<Record<string, StepExecutorConfig>>;
    },
    runtimeConfig: StepRuntimeConfig,
  ): StepExecutorConfig {
    // Determine execution path
    const isCommand = step.prompt.trim().startsWith('!');
    const hasHarness = runtimeConfig.harness != null;
    const hasLegacyExecutor = step.executor != null;

    if (isCommand || hasHarness) {
      // Harness-based routing (new path)
      // Commands (! prefix) always go to claude-agent executor which handles them
      // Other steps route based on harness type
      return { provider: this.harnessToExecutor(runtimeConfig.harness || 'claude-code') };
    } else if (hasLegacyExecutor) {
      // Legacy executor-based routing
      const resolved = this.registry.resolveForStep(
        step,
        phaseName,
        workflow.executor,
        workflow.phase_executors,
      );
      return resolved?.config ?? { provider: 'claude-agent' };
    } else {
      // No routing config — use default executor (claude-agent for full agentic)
      return { provider: this.harnessToExecutor(runtimeConfig.harness || 'claude-code') };
    }
  }

  /**
   * Map a harness type to an executor provider name in the registry.
   */
  private harnessToExecutor(harness: HarnessType): string {
    switch (harness) {
      case 'claude-code': return 'claude-agent';
      case 'api': return 'claude';
      case 'opencode': return 'claude-agent'; // TODO: OpenCode executor
      case 'codex': return 'claude-agent';     // TODO: Codex executor
      default: return 'claude-agent';
    }
  }

  /**
   * Resolve a step's runtime config via the cascade:
   *   step > phase_defaults > workflow.defaults > CLI args > system defaults
   */
  private stepRuntimeConfig(
    step: WorkflowStep,
    phaseDefaults: Partial<RuntimeDefaults> | undefined,
    workflowDefaults: Partial<RuntimeDefaults> | undefined,
    cliOverrides: Partial<StepRuntimeConfig> | undefined,
  ): StepRuntimeConfig {
    const stepRuntimeAttrs: Partial<StepRuntimeConfig> = {
      model: step.model,
      harness: step.harness as HarnessType | undefined,
      maxTurns: step.max_turns,
      maxBudgetUsd: step.max_budget_usd,
      allowedTools: step.allowed_tools,
      skills: step.skills,
      mcp: step.mcp,
      permissionMode: step.permission_mode,
    };
    return resolveRuntimeConfig(stepRuntimeAttrs, phaseDefaults, workflowDefaults, cliOverrides);
  }

  /**
   * Check the permission mode of every agent step this execution will run.
   * @returns The steps that use `bypassPermissions`, as `{phase}:{step_id}`
   * @throws Error if a step's permission mode is not a known mode
   */
  private checkPermissionModes(
    workflow: {
      phases: ResolvedWorkflow['phases'];
      defaults?: Partial<RuntimeDefaults>;
      phase_defaults?: WorkflowFileConfig['phase_defaults'];
    },
    options: WorkflowExecuteOptions,
    cliOverrides: Partial<StepRuntimeConfig> | undefined,
  ): string[] {
    const bypass: string[] = [];
    for (const phaseName of PHASE_ORDER) {
      const phase = workflow.phases[phaseName];
      if (!phase.enabled || (options.phasesToRun && !options.phasesToRun.includes(phaseName))) continue;
      for (const step of phase.steps) {
        if (options.stepToRun && step.id !== options.stepToRun) continue;
        if (options.runState?.isStepDone(phaseName, step.id)) continue;
        const runtimeConfig = this.stepRuntimeConfig(step, workflow.phase_defaults?.[phaseName], workflow.defaults, cliOverrides);
        const mode = runtimeConfig.permissionMode;
        if (mode !== undefined && !PERMISSION_MODES.includes(mode)) {
          throw new Error(
            `Step ${phaseName}:${step.id} has an unknown permission_mode "${String(mode)}" ` +
            `(expected one of: ${PERMISSION_MODES.join(', ')})`
          );
        }
        // Only an agent session has permission checks; a ! command step runs a shell command
        const isAgentSession = !step.prompt.trim().startsWith('!') &&
          this.harnessToExecutor(runtimeConfig.harness || 'claude-code') === 'claude-agent';
        if (mode === 'bypassPermissions' && isAgentSession) bypass.push(`${phaseName}:${step.id}`);
      }
    }
    return bypass;
  }

  /**
   * Why a step needs a person's approval before it runs, if it does:
   * - it is listed in `autonomy.require_approval_for`
   * - it is the first step of a phase with `require_approval`
   * - it is the first release step and `autonomy.pause_before_release` is set
   */
  private approvalGates(
    step: WorkflowStep,
    phaseName: string,
    phase: ResolvedPhase,
    autonomy: WorkflowAutonomyConfig | undefined,
    phaseEntered: boolean,
  ): ApprovalGate[] {
    const gates: ApprovalGate[] = [];
    if (autonomy?.require_approval_for?.includes(step.id)) {
      gates.push({ code: 'require_approval_for', text: `${step.id} is listed in autonomy.require_approval_for` });
    }
    if (!phaseEntered && phase.require_approval) {
      gates.push({ code: 'phase_require_approval', text: `the ${phaseName} phase requires approval` });
    }
    if (!phaseEntered && phaseName === 'release' && autonomy?.pause_before_release) {
      gates.push({ code: 'pause_before_release', text: 'the workflow pauses before release (autonomy.pause_before_release)' });
    }
    return gates;
  }

  /**
   * Decide what happens after a step fails, from its on_failure:
   * - stop (default): the run stops
   * - continue: the run goes on to the next step, and ends failed
   * - retry: the step runs again while the phase has retries left
   * - a slash command: the command runs as a recovery step. The step runs
   *   again only when the command's recovery plan is `retry` with
   *   `requires_approval: false`, and the phase has retries left
   * Any other value stops the run. Retries are counted per phase, against its
   * `max_retries`, across resumes of the run. The reason is saved in the
   * committed state file, so it quotes nothing the command wrote.
   * When the run's saves keep the retry or the command from starting, nothing
   * is recorded and no retry is used up: the run stops for its saves.
   */
  private async handleFailure(failed: FailedAttempt): Promise<FailureDecision> {
    const { step, phaseName, phase, workflow, attempt, retriesUsed, options, tell } = failed;
    const onFailure = this.resolveResultHandling(step, phase, workflow).on_failure.trim();
    if (onFailure === 'stop') return { action: 'stop' };
    if (onFailure === 'continue') return { action: 'continue' };

    const maxRetries = phase.max_retries ?? 0;
    const retryLeft = retriesUsed < maxRetries;
    const nextRetry = `retry ${retriesUsed + 1} of ${maxRetries}`;
    const noRetries = maxRetries > 0
      ? `no retries left (max_retries ${maxRetries})`
      : `the ${phaseName} phase allows no retries (max_retries 0)`;

    const budgetSpent = failed.budgetLeftUsd !== undefined && failed.budgetLeftUsd <= 0;
    if (!budgetSpent && (onFailure.startsWith('/') || (onFailure === 'retry' && retryLeft))) {
      const saveError = await failed.saver?.whyNotStart();
      if (saveError) return { action: 'stop', saveError };
    }

    let decision: FailureDecision & { action: 'retry' | 'stop' };
    let handlerStatus: ExecutorResult['status'] | undefined;
    let handlerUsage: Pick<ExecutorResult['metadata'], 'cost_usd' | 'tokens_used'> = {};
    if (onFailure === 'retry') {
      decision = retryLeft
        ? { action: 'retry', reason: `on_failure is retry, ${nextRetry}` }
        : { action: 'stop', reason: `on_failure is retry, but ${noRetries}` };
    } else if (onFailure.startsWith('/') && budgetSpent) {
      decision = { action: 'stop', reason: 'the run\'s budget is spent, so the on_failure handler did not run' };
    } else if (onFailure.startsWith('/')) {
      const handlerResult = await this.runFailureHandler(onFailure, failed, maxRetries);
      handlerStatus = handlerResult.status;
      handlerUsage = handlerResult.metadata;
      tell('onFailureHandler', phaseName, step, onFailure, handlerResult);

      const block = handlerResult.status === 'failure' ? null : findResponseBlock(handlerResult.output);
      const rawPlan = block?.recovery_plan;
      const plan = isRecord(rawPlan) ? rawPlan : undefined;
      const action = typeof plan?.action === 'string' ? plan.action : undefined;
      if (handlerResult.status === 'failure') {
        this.writeHandlerDetail(failed, [handlerResult.error, handlerResult.error_detail, ...(handlerResult.errors ?? [])]);
        decision = { action: 'stop', reason: 'the on_failure handler failed' };
      } else if (action === 'retry' && plan?.requires_approval === false) {
        decision = retryLeft
          ? { action: 'retry', reason: `the on_failure handler asked for a retry, ${nextRetry}` }
          : { action: 'stop', reason: `the on_failure handler asked for a retry, but ${noRetries}` };
      } else if (action === 'retry') {
        decision = { action: 'stop', reason: 'the on_failure handler proposes a retry that needs a person\'s approval: resume the run to retry' };
      } else if (!action) {
        decision = { action: 'stop', reason: 'the on_failure handler returned no recovery plan' };
      } else if (RECOVERY_ACTIONS.includes(action)) {
        decision = { action: 'stop', reason: `the on_failure handler's recovery plan is ${action}` };
      } else {
        this.writeHandlerDetail(failed, [`Recovery plan action: ${action}`]);
        decision = { action: 'stop', reason: "the on_failure handler's recovery plan has an action that is not supported" };
      }
    } else {
      decision = { action: 'stop', reason: `on_failure "${onFailure}" is not supported` };
    }

    // A retry needs budget left after the handler, if one ran
    const budgetLeft = failed.budgetLeftUsd === undefined ? undefined : failed.budgetLeftUsd - (handlerUsage.cost_usd ?? 0);
    if (decision.action === 'retry' && budgetLeft !== undefined && budgetLeft <= 0) {
      decision = { action: 'stop', reason: `${decision.reason ?? 'retry'}, but the run's budget is spent` };
    }

    options.runState?.recordFailureRecovery(phaseName, step.id, {
      attempt,
      ...(onFailure.startsWith('/') && { handler: onFailure, handler_status: handlerStatus }),
      ...(handlerUsage.cost_usd !== undefined && { handler_cost_usd: handlerUsage.cost_usd }),
      ...(handlerUsage.tokens_used && { handler_tokens_used: handlerUsage.tokens_used }),
      action: decision.action,
      reason: decision.reason ?? '',
    });
    return { ...decision, ...(handlerUsage.cost_usd !== undefined && { handlerCostUsd: handlerUsage.cost_usd }) };
  }

  /** Save what a failed step's on_failure handler said, which the recovery's reason does not quote */
  private writeHandlerDetail(failed: FailedAttempt, lines: Array<string | undefined>): void {
    const text = lines.filter((line) => line).join('\n') + '\n';
    failed.detail?.writeStepFile(failed.phaseName, failed.step.id, 'handler-error.txt', text);
  }

  /**
   * Run a step's on_failure handler (a slash command) as a recovery step: a
   * fresh session with the phase's runtime settings. The failed step's context
   * (IDs, errors, the end of its output, retries) is written to a JSON file and
   * passed as `--step-context-file`, so the error reaches the handler as data,
   * not as part of its command. `{error}` in the command is not filled in.
   */
  private async runFailureHandler(handler: string, failed: FailedAttempt, maxRetries: number): Promise<ExecutorResult> {
    const startTime = Date.now();
    try {
      const contextFile = this.writeStepContext(failed, maxRetries);
      const handlerStep: WorkflowStep = {
        id: failed.step.id,
        name: `${failed.step.name} (on_failure)`,
        prompt: `${handler} --step-context-file "${contextFile}"`,
      };
      const runtimeConfig = withinBudget(
        resolveRuntimeConfig(undefined, failed.phaseDefaults, failed.workflow.defaults, failed.cliOverrides),
        failed.budgetLeftUsd,
      );
      // The step's session had its ID already, so the handler's session gets one of its own
      const context = { ...failed.context, stepName: handlerStep.name, runtimeConfig, sessionId: undefined };
      // Beside the transcript of the attempt that failed
      const transcript = failed.detail?.transcript(failed.phaseName, failed.step.id, 'handler-transcript.jsonl');
      const result = await this.dispatchWithTranscript(transcript, handlerStep, failed.phaseName, failed.workflow, runtimeConfig, context);
      return applyStepResponse(result);
    } catch (error) {
      return {
        output: '',
        status: 'failure',
        error: 'could not run',
        error_detail: error instanceof Error ? error.message : String(error),
        metadata: { provider: 'on_failure', duration_ms: Date.now() - startTime },
      };
    }
  }

  /**
   * Write the context of a failed step for its on_failure handler. It holds
   * output, so it goes in the step attempt's local detail, or in a temporary
   * directory when the execution has no run state or its detail may not be written.
   * @returns The file's absolute path
   */
  private writeStepContext(failed: FailedAttempt, maxRetries: number): string {
    const { step, phaseName, result, attempt, options, runId, detail } = failed;
    // A shell step's output may hold a response block too, which does not decide its status
    const stepContext = {
      work_id: options.workId,
      run_id: runId ?? null,
      plan_id: options.planId ?? null,
      phase: phaseName,
      step_id: step.id,
      step_name: step.name,
      attempt,
      status: result.status,
      error: result.error ?? null,
      ...(result.error_detail && { error_detail: result.error_detail }),
      ...(result.errors ? { errors: result.errors } : listedErrors(findResponseBlock(result.output) ?? {})),
      ...(result.reason && { reason: result.reason }),
      output: result.output.slice(-HANDLER_OUTPUT_TAIL),
      retry_count: failed.retriesUsed,
      max_retries: maxRetries,
      timestamp: new Date().toISOString(),
    };

    const content = JSON.stringify(stepContext, null, 2) + '\n';
    const saved = detail?.writeStepFile(phaseName, step.id, 'step-context.json', content);
    if (saved) return saved;

    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-step-context-')), 'step-context.json');
    fs.writeFileSync(file, content, 'utf-8');
    return path.resolve(file);
  }

  /**
   * Resolve result handling for a step using the cascade:
   * step > phase > workflow > defaults
   */
  private resolveResultHandling(
    step: WorkflowStep,
    phase: ResolvedPhase,
    workflow: { result_handling?: StepResultHandling },
  ): Required<Pick<StepResultHandling, 'on_success' | 'on_warning' | 'on_failure'>> {
    return {
      on_success:
        step.result_handling?.on_success ??
        phase.result_handling?.on_success ??
        workflow.result_handling?.on_success ??
        'continue',
      on_warning:
        step.result_handling?.on_warning ??
        phase.result_handling?.on_warning ??
        workflow.result_handling?.on_warning ??
        'continue',
      on_failure:
        step.result_handling?.on_failure ??
        phase.result_handling?.on_failure ??
        workflow.result_handling?.on_failure ??
        'stop',
    };
  }
}

/** The warning about steps that use `bypassPermissions` */
function bypassWarning(steps: string[]): string {
  return (
    `${steps.length} step(s) run with permission_mode bypassPermissions and no sandbox: ` +
    'every tool runs without a permission check, so these steps can change files outside the ' +
    `workspace and reach any network host. Steps: ${steps.join(', ')}`
  );
}

/** All a shell step printed: stdout, then stderr. Empty when it printed nothing. */
function printedOutput({ output, streams }: ExecutorResult): string {
  if (!streams) return output;
  return [streams.stdout, streams.stderr].filter(Boolean).join('\n--- stderr ---\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
