/**
 * What the runner writes matches the record's schemas in records/
 *
 * Plans come from the real plan builder, and runs from the real
 * workflow-execute command and the real eval runner. The steps are shell
 * commands: no model is called.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { jest } from '@jest/globals';
import Ajv from 'ajv';
import {
  ExecutorRegistry,
  RunStateStore,
  WorkflowExecutor,
  getPlanPath,
  loadEvalSuite,
  runEvalSuite,
  toExecutorWorkflow,
  type Executor,
  type RunEvent,
  type RunState,
} from '@fractary/faber';
import { AnthropicClient } from '../../../lib/anthropic-client.js';
import { createWorkflowExecuteCommand, EXIT_AWAITING_APPROVAL } from '../index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'));
const SDK_VERSION: string = readJson(path.join(REPO_ROOT, 'sdk', 'js', 'package.json')).version;

const ajv = new Ajv({ strict: true, allowUnionTypes: true, validateFormats: false });
const validatePlan = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'plan.schema.json')));
const validateState = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'state.schema.json')));
const validateEvent = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'event.schema.json')));

/** Read a plan and check that it matches the schema */
function readValidPlan(file: string) {
  const plan = readJson(file);
  validatePlan(plan);
  expect(validatePlan.errors ?? null).toBeNull();
  return plan;
}

/** Read a state file and check it: it matches the schema, and the runner signed it */
function readValidState(file: string): RunState {
  const state = readJson(file);
  validateState(state);
  expect(validateState.errors ?? null).toBeNull();
  expect(state).toMatchObject({ record_version: 1, writer: { name: 'runner', version: SDK_VERSION } });
  return state;
}

/** Read an event log and check every line: it matches the schema, the runner wrote it, and the IDs count from 1 */
function readValidLog(file: string, runId: string): RunEvent[] {
  const text = fs.readFileSync(file, 'utf-8');
  expect(text.endsWith('\n')).toBe(true);
  const events: RunEvent[] = text.trimEnd().split('\n').map((line) => JSON.parse(line));
  for (const event of events) {
    validateEvent(event);
    expect({ event, errors: validateEvent.errors ?? null }).toEqual({ event, errors: null });
    expect(event).toMatchObject({ run_id: runId, source: 'runner' });
  }
  expect(events.map((event) => event.event_id)).toEqual(events.map((_event, i) => i + 1));
  return events;
}

/** Each event as `type phase:step status`, without what it does not have */
const transitions = (events: RunEvent[]): string[] =>
  events.map((event) => [event.type, [event.phase, event.step].filter(Boolean).join(':'), event.status].filter(Boolean).join(' '));

/** The lines of phases that have no steps, such as those a workflow does not name */
const emptyPhases = (...names: string[]): string[] =>
  names.flatMap((name) => [`phase_start ${name} started`, `phase_complete ${name} completed`]);

describe('the record of a run', () => {
  const originalCwd = process.cwd();
  let root: string;
  let exit: jest.SpiedFunction<typeof process.exit>;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-run-record-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: root });
    process.chdir(root);

    // The command ends the process with its exit code: record the code instead
    exit = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.chdir(originalCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Build a plan for a workflow, check it against the schema, and write it where workflow-plan does */
  async function writePlan(workflow: { id: string; [field: string]: unknown }): Promise<string> {
    const workflows = path.join(root, '.fractary', 'faber', 'workflows');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, `${workflow.id}.json`), JSON.stringify(workflow));
    const plan = await new AnthropicClient({}).generatePlan({
      workflow: workflow.id,
      issueTitle: 'Add an export button',
      issueDescription: '',
      issueNumber: 7,
      branch: { name: 'feature/7', status: 'new' },
    });
    const planPath = getPlanPath(plan.id, root);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
    readValidPlan(planPath);
    return planPath;
  }

  const execute = (planPath: string, ...options: string[]) =>
    createWorkflowExecuteCommand().parseAsync([planPath, ...options], { from: 'user' });

  /** The one state file beside the plan */
  function stateFile(planPath: string): string {
    const files = fs.readdirSync(path.dirname(planPath)).filter((name) => name.startsWith('state-'));
    expect(files).toHaveLength(1);
    return path.join(path.dirname(planPath), files[0]);
  }

  /** The event log of the plan's one run, checked */
  function eventLog(planPath: string): RunEvent[] {
    const { run_id: runId } = readJson(stateFile(planPath));
    return readValidLog(path.join(path.dirname(planPath), runId.split('-run-')[1], 'events.jsonl'), runId);
  }

  it('matches the schemas while the run goes on and when it completes', async () => {
    const planPath = await writePlan({
      id: 'completes',
      phases: {
        architect: { enabled: false, steps: [{ id: 'design', name: 'Design', prompt: '!false' }] },
        build: {
          enabled: true,
          steps: [
            { id: 'compile', name: 'Compile', prompt: '!true' },
            { id: 'look', name: 'Copy the state as it is now', prompt: '!cp .fractary/faber/runs/*/state-*.json during.json' },
          ],
        },
      },
    });
    await execute(planPath);

    expect(readValidState(path.join(root, 'during.json'))).toMatchObject({ status: 'in_progress', current_step_id: 'build:look' });
    const state = readValidState(stateFile(planPath));
    expect(state.status).toBe('completed');
    expect(state.phases.architect.status).toBe('skipped');
    // A shell step reports no cost: it is absent, not zero
    expect(state).not.toHaveProperty('cost_usd');

    const events = eventLog(planPath);
    expect(transitions(events)).toEqual([
      'workflow_start started',
      'step_complete architect:design skipped',
      'phase_skip architect skipped',
      ...emptyPhases('frame'),
      'phase_start build started',
      'step_start build:compile started',
      'step_complete build:compile completed',
      'step_start build:look started',
      'step_complete build:look completed',
      'phase_complete build completed',
      ...emptyPhases('evaluate', 'release'),
      'workflow_complete completed',
      'checkpoint',
    ]);
    expect(events[0].metadata).toEqual({
      record_version: 1, writer: { name: 'runner', version: SDK_VERSION }, workflow_id: 'completes',
      // run-facts.esm.test.ts checks these
      sdk_version: SDK_VERSION, cli_version: expect.any(String), plugins: null,
      inheritance_chain: ['completes'], workflow_hash: expect.any(String),
    });
    expect(events[6]).toMatchObject({ metadata: { attempt: 1 }, timestamp: state.phases.build.steps.compile.started_at });
    expect(events[7]).toEqual({
      event_id: 8,
      type: 'step_complete',
      timestamp: state.phases.build.steps.compile.completed_at,
      run_id: state.run_id,
      phase: 'build',
      step: 'compile',
      status: 'completed',
      source: 'runner',
      duration_ms: state.phases.build.steps.compile.duration_ms,
      metadata: { attempt: 1, result: 'success', decided_by: 'exit_code', exit_code: 0 },
    });
    expect(events.at(-2)?.metadata).toEqual({ run_status: 'completed', steps_completed: 2, failure_recoveries: 0 });
    // The last line of every stop. Nothing is configured here (detail-archive.esm.test.ts)
    expect(events.at(-1)?.metadata).toEqual({ detail_archive: { storage: null, archived: false, files: 0 } });
  });

  it('matches the schema when a step fails after a retry', async () => {
    const planPath = await writePlan({
      id: 'fails',
      phases: {
        build: {
          enabled: true,
          max_retries: 1,
          steps: [{ id: 'compile', name: 'Compile', prompt: '!exit 3', result_handling: { on_failure: 'retry' } }],
        },
      },
    });
    await execute(planPath);

    const state = readValidState(stateFile(planPath));
    expect(state.status).toBe('failed');
    expect(state.phases.build.steps.compile).toMatchObject({ status: 'failed', attempts: 2, error: 'Command exited with code 3' });
    expect(state.failure_recoveries?.map((recovery) => recovery.action)).toEqual(['retry', 'stop']);
    expect(exit.mock.calls).toEqual([[1]]);

    const events = eventLog(planPath);
    expect(transitions(events)).toEqual([
      'workflow_start started',
      ...emptyPhases('frame', 'architect'),
      'phase_start build started',
      'step_start build:compile started',
      'step_error build:compile failed',
      'step_retry build:compile',
      'step_start build:compile started',
      'step_error build:compile failed',
      'phase_error build failed',
      'workflow_error failed',
      'checkpoint',
    ]);
    expect(events[7]).toMatchObject({
      metadata: { attempt: 1, result: 'failure', decided_by: 'exit_code', exit_code: 3 },
      error: { code: 'exit_code', message: 'The command exited with code 3' },
    });
    expect(events[8].metadata).toEqual({ attempt: 2, reason: 'on_failure_retry' });
    expect(events[10].metadata).toMatchObject({ attempt: 2 });
    expect(events[12].metadata).toEqual({ run_status: 'failed', steps_completed: 0, failure_recoveries: 2 });
  });

  it('has an event for a warning, and no output in any event', async () => {
    const planPath = await writePlan({
      id: 'warns',
      phases: { build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!echo purple-walrus; echo purple-walrus >&2; exit 3' }] } },
    });
    // Outside a repository, git confirms no ignore rule, so the output is not saved
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    await execute(planPath);

    const events = eventLog(planPath);
    expect(events.filter((event) => event.type === 'warning').map((event) => event.metadata))
      .toEqual([{ code: 'detail_not_ignored' }, { code: 'save_not_written', reason: 'no_repository' }]);
    expect(transitions(events).slice(-7)).toEqual([
      'step_start build:compile started', 'warning', 'step_error build:compile failed', 'warning', 'phase_error build failed', 'workflow_error failed', 'checkpoint',
    ]);
    expect(JSON.stringify(events)).not.toContain('purple-walrus');
    expect(JSON.stringify(events)).not.toContain(root);
  });

  it('continues the event log of a run that is resumed after a failure', async () => {
    const planPath = await writePlan({
      id: 'resumes',
      phases: {
        frame: { enabled: true, steps: [{ id: 'fetch', name: 'Fetch', prompt: '!true' }] },
        build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!test -e fixed' }] },
      },
    });
    await execute(planPath);
    const failed = eventLog(planPath);
    expect(transitions(failed)).toEqual([
      'workflow_start started',
      'phase_start frame started',
      'step_start frame:fetch started',
      'step_complete frame:fetch completed',
      'phase_complete frame completed',
      ...emptyPhases('architect'),
      'phase_start build started',
      'step_start build:compile started',
      'step_error build:compile failed',
      'phase_error build failed',
      'workflow_error failed',
      'checkpoint',
    ]);

    fs.writeFileSync(path.join(root, 'fixed'), '');
    const { run_id: runId } = readValidState(stateFile(planPath));
    await execute(planPath, '--resume', runId);

    // The IDs go on from the last one. The step that completed earlier gets no line
    const events = eventLog(planPath);
    expect(events.slice(0, failed.length)).toEqual(failed);
    expect(transitions(events.slice(failed.length))).toEqual([
      'workflow_resumed started',
      'phase_start build started',
      'step_start build:compile started',
      'step_complete build:compile completed',
      'phase_complete build completed',
      ...emptyPhases('evaluate', 'release'),
      'workflow_complete completed',
      'checkpoint',
    ]);
    expect(events[failed.length].metadata).toEqual(events[0].metadata);
    expect(events[failed.length + 2].metadata).toEqual({ attempt: 2, role: 'maker', kind: 'shell', provider: 'command' });
  });

  it('continues the event log after its last line was cut off', async () => {
    const planPath = await writePlan({
      id: 'cut',
      phases: { build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!test -e fixed' }] } },
    });
    await execute(planPath);
    const { run_id: runId } = readValidState(stateFile(planPath));
    const log = path.join(path.dirname(planPath), runId.split('-run-')[1], 'events.jsonl');
    // A line after the last save: one that the save has must be there as a whole
    const whole = fs.readFileSync(log, 'utf-8');
    const count = whole.trimEnd().split('\n').length + 1;
    fs.writeFileSync(log, whole + whole.slice(0, 40));

    fs.writeFileSync(path.join(root, 'fixed'), '');
    await execute(planPath, '--resume', runId);

    // The cut line stays as it is, alone on its line. Its ID was never readable, so the next line has it
    const lines = fs.readFileSync(log, 'utf-8').trimEnd().split('\n');
    expect(() => JSON.parse(lines[count - 1])).toThrow(SyntaxError);
    lines.splice(count - 1, 1);
    const events = lines.map((line): RunEvent => JSON.parse(line));
    expect(events.map((event) => event.event_id)).toEqual(events.map((_event, i) => i + 1));
    expect(events[count - 1]).toMatchObject({ event_id: count, type: 'workflow_resumed' });
  });

  it('matches the schema when the run waits for an approval, and when it is resumed', async () => {
    const planPath = await writePlan({
      id: 'waits',
      phases: {
        build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!true' }] },
        release: { enabled: true, steps: [{ id: 'ship', name: 'Ship', prompt: '!true' }] },
      },
      autonomy: { level: 'guarded', require_approval_for: ['ship'] },
    });
    await execute(planPath);

    const waiting = readValidState(stateFile(planPath));
    expect(waiting).toMatchObject({ status: 'awaiting_approval', awaiting_approval: { phase: 'release', step_id: 'ship' } });
    expect(exit.mock.calls).toEqual([[EXIT_AWAITING_APPROVAL]]);

    const stopped = eventLog(planPath);
    expect(transitions(stopped)).toEqual([
      'workflow_start started',
      ...emptyPhases('frame', 'architect'),
      'phase_start build started',
      'step_start build:compile started',
      'step_complete build:compile completed',
      'phase_complete build completed',
      ...emptyPhases('evaluate'),
      'phase_start release started',
      'approval_request release:ship pending',
      'checkpoint',
    ]);
    expect(stopped.at(-2)?.metadata).toEqual({ reasons: ['require_approval_for'] });

    await execute(planPath, '--resume', waiting.run_id, '--approve', 'ship');

    const resumed = readValidState(stateFile(planPath));
    expect(resumed).toMatchObject({ run_id: waiting.run_id, status: 'completed' });
    expect(resumed.phases.release.steps.ship.approved_at).toBeDefined();
    // The release phase started before the run stopped, so it does not start again
    expect(transitions(eventLog(planPath).slice(stopped.length))).toEqual([
      'workflow_resumed started',
      'approval_granted release:ship completed',
      'step_start release:ship started',
      'step_complete release:ship completed',
      'phase_complete release completed',
      'workflow_complete completed',
      'checkpoint',
    ]);
  });

  it('matches the schema with the cost and tokens of steps and of an on_failure handler', async () => {
    const planPath = await writePlan({
      id: 'costs',
      phases: {
        build: {
          enabled: true,
          max_retries: 1,
          steps: [{ id: 'implement', name: 'Implement', prompt: 'Implement it.', result_handling: { on_failure: '/diagnose' } }],
        },
      },
    });
    const plan = readValidPlan(planPath);
    const runState = RunStateStore.create(path.dirname(planPath), {
      planId: plan.id, workId: '7', workflowId: plan.workflow.id, phases: plan.workflow.phases,
    });

    // Stands in for agent sessions: every step attempt fails, and the handler asks for a retry
    const sessions: string[] = [];
    const agent: Executor = {
      provider: 'claude-agent',
      validate: async () => ({ valid: true }),
      execute: async (prompt) => {
        const handler = prompt.startsWith('/diagnose');
        sessions.push(handler ? 'handler' : 'step');
        const block = handler
          ? { status: 'success', message: 'Diagnosed', recovery_plan: { action: 'retry', requires_approval: false } }
          : { status: 'failure', message: 'The button is missing', errors: ['no export button'] };
        return {
          output: JSON.stringify(block),
          status: 'success',
          metadata: {
            provider: 'claude-agent',
            duration_ms: 5,
            cost_usd: handler ? 0.05 : 0.1,
            tokens_used: handler ? { input: 50, output: 5 } : { input: 100, output: 10 },
          },
        };
      },
    };
    const registry = new ExecutorRegistry();
    registry.register('claude-agent', () => agent);
    await new WorkflowExecutor(registry).execute(toExecutorWorkflow(plan.workflow), { workId: '7', workingDirectory: root, runState });

    expect(sessions).toEqual(['step', 'handler', 'step', 'handler']);
    const state = readValidState(runState.statePath);
    const handled = { handler: '/diagnose', handler_status: 'success', handler_cost_usd: 0.05, handler_tokens_used: { input: 50, output: 5 } };
    expect(state).toMatchObject({
      status: 'failed',
      cost_usd: 0.3,
      tokens_used: { input: 300, output: 30 },
      phases: { build: { steps: { implement: { attempts: 2, cost_usd: 0.2, tokens_used: { input: 200, output: 20 } } } } },
      failure_recoveries: [{ ...handled, attempt: 1, action: 'retry' }, { ...handled, attempt: 2, action: 'stop' }],
    });

    const events = eventLog(planPath);
    const ended = events.filter((event) => event.type === 'step_error');
    expect(ended.map((event) => event.metadata)).toEqual([1, 2].map((attempt) => ({
      attempt, result: 'failure', decided_by: 'response_block', cost_usd: 0.1, tokens_used: { input: 100, output: 10 },
    })));
    expect(events.filter((event) => event.type === 'step_retry').map((event) => event.metadata)).toEqual([{
      attempt: 2, reason: 'handler_asked_retry', handler: '/diagnose', handler_cost_usd: 0.05, handler_tokens_used: { input: 50, output: 5 },
    }]);
    expect(events.at(-2)?.metadata).toEqual({
      run_status: 'failed', steps_completed: 0, cost_usd: 0.3, tokens_used: { input: 300, output: 30 }, failure_recoveries: 2,
    });
  });

  it.each([
    ['startStep', { build: 'in_progress', test: 'pending' }],
    ['finishStep', { build: 'failed', test: 'failed' }],
    ['finishPhase', { build: 'completed', test: 'completed' }],
    ['finish', { build: 'completed', test: 'completed' }],
  ] as const)('matches the schemas when the runner itself failed at %s, and when that run is resumed', async (method, left) => {
    const planPath = await writePlan({
      id: 'breaks',
      phases: {
        build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!true' }, { id: 'test', name: 'Test', prompt: '!true' }] },
      },
    });
    const plan = readJson(planPath);
    const runState = RunStateStore.create(path.dirname(planPath), { planId: plan.id, workId: '7', workflowId: 'breaks', phases: plan.workflow.phases });
    const write = (runState[method] as (...args: unknown[]) => unknown).bind(runState);
    let broke = false;
    jest.spyOn(runState, method).mockImplementation(((...args: unknown[]) => {
      // Once, and at the second step when it is about a step
      const isHere = method.endsWith('Step') ? args[1] === 'test' : method === 'finish' || args[0] === 'build';
      if (broke || !isHere) return write(...args);
      broke = true;
      throw new Error('purple-walrus');
    }) as never);
    await expect(new WorkflowExecutor(ExecutorRegistry.createDefault()).execute(toExecutorWorkflow(plan.workflow), {
      workId: '7', workingDirectory: root, runState, onStepComplete: () => { throw new Error('purple-walrus'); },
    })).rejects.toThrow('purple-walrus');

    const state = readValidState(runState.statePath);
    expect(state).toMatchObject({ status: 'failed', error: 'The run failed', phases: { build: { status: left.build, steps: { compile: { status: 'completed' }, test: { status: left.test } } } } });
    const events = eventLog(planPath);
    expect(events.slice(-2)).toMatchObject([{ type: 'workflow_error', error: { code: 'run_failed' } }, { type: 'checkpoint' }]);
    expect(JSON.stringify([state, events])).not.toContain('purple-walrus');

    await execute(planPath, '--resume', runState.runId);
    expect(readValidState(runState.statePath)).toMatchObject({ status: 'completed', phases: { build: { steps: { compile: { attempts: 1 } } } } });
    expect(eventLog(planPath).slice(-2)).toMatchObject([{ type: 'workflow_complete' }, { type: 'checkpoint' }]);
  });

  it.each([
    ['its id', 'Acme-Widgets', 'acme-widgets-7'],
    ['its folder, without an id', undefined, 'Acme_Widgets'],
  ])('is not begun for a plan whose ID does not fit, from %s', async (_source, id, folder) => {
    const planPath = path.join(root, '.fractary', 'faber', 'runs', folder, 'plan.json');
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    const phases = { build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!touch ran.txt' }] } };
    fs.writeFileSync(planPath, JSON.stringify({ ...(id && { id }), workflow: { id: 'simple', phases } }));
    await execute(planPath);

    const printed = jest.mocked(console.error).mock.calls.flat().join('\n');
    expect(printed).toContain(`Plan ID "${id ?? folder}" cannot name a run`);
    expect(printed).toContain(`Set "id" in ${planPath}`);
    expect(exit.mock.calls).toEqual([[1]]);
    expect(fs.existsSync(path.join(root, 'ran.txt'))).toBe(false);
    expect(fs.readdirSync(path.dirname(planPath))).toEqual(['plan.json']);
  });

  it('matches the schemas when an eval trial wrote it', async () => {
    const outputDir = path.join(root, 'results');
    const suite = loadEvalSuite(path.join(REPO_ROOT, 'evals', 'fixtures'));
    const { trials } = await runEvalSuite(suite, { trials: 1, outputDir, workDir: path.join(root, 'work'), keepWorkspaces: true });

    const statuses = trials.map((trial) => readValidState(path.join(trial.artifacts_dir ?? '', 'state.json')).status);
    expect(statuses).toEqual(['paused', 'completed']);

    const logs = trials.map(({ artifacts_dir: dir = '' }) =>
      transitions(readValidLog(path.join(dir, 'events.jsonl'), readJson(path.join(dir, 'state.json')).run_id)));
    expect(logs).toEqual([
      [
        'workflow_start started',
        'phase_skip architect skipped',
        'phase_start frame started',
        'step_start frame:frame-read-work-item started',
        'step_complete frame:frame-read-work-item completed',
        'phase_complete frame completed',
        'phase_start build started',
        'step_start build:build-implement started',
        'step_complete build:build-implement completed',
        'step_start build:build-commit started',
        'step_complete build:build-commit completed',
        'phase_complete build completed',
        'phase_start evaluate started',
        'step_start evaluate:evaluate-report started',
        'step_complete evaluate:evaluate-report completed',
        'phase_complete evaluate completed',
        // Release never runs in an eval
        'checkpoint pending',
        'checkpoint',
      ],
      [
        'workflow_start started',
        'phase_skip architect skipped',
        'phase_skip evaluate skipped',
        'phase_skip release skipped',
        'phase_start frame started',
        'step_start frame:frame-read-work-item started',
        'step_complete frame:frame-read-work-item completed',
        'phase_complete frame completed',
        'phase_start build started',
        'step_start build:build-implement started',
        'step_complete build:build-implement completed',
        'phase_complete build completed',
        'workflow_complete completed',
        'checkpoint',
      ],
    ]);

    for (const { task_id: task } of trials) {
      const plan = path.join(root, 'work', task, 'trial-1', 'repo', '.fractary', 'faber', 'runs', `eval-${task}-1`, 'plan.json');
      expect(readValidPlan(plan)).toMatchObject({ id: `eval-${task}-1`, created_by: 'api' });
    }
  }, 120_000);
});
