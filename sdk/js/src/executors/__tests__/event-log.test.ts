/**
 * @fractary/faber - Event Log Tests
 *
 * Every transition of a run has exactly one line in its events.jsonl, on the
 * paths that the CLI's tests (run-record.esm.test.ts) do not take.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WorkflowExecutor } from '../workflow-executor.js';
import type { WorkflowExecuteOptions, WorkflowExecuteResult } from '../workflow-executor.js';
import { ExecutorRegistry } from '../registry.js';
import type { Executor, ExecutorResult } from '../types.js';
import { RunStateStore } from '../../state/run-state.js';
import type { RunEvent } from '../../state/run-events.js';

type Attempt = 'ok' | 'fail' | 'crash' | 'mute' | 'broken';

/** Plays one scripted attempt per call, each at a cost of 0.10. Prompts that start with `/` are handlers */
class ScriptedExecutor implements Executor {
  readonly provider = 'claude-agent';

  constructor(private readonly script: Attempt[], private readonly handler: 'retry' | 'stop' | 'crash' = 'stop') {}

  execute(prompt: string): Promise<ExecutorResult> {
    const isHandler = prompt.startsWith('/');
    const attempt = isHandler ? this.handler : this.script.shift() ?? 'ok';
    if (attempt === 'crash') return Promise.reject(new Error('crashed'));
    const metadata = { provider: 'fake', duration_ms: 5, cost_usd: 0.1 };
    if (attempt === 'broken') return Promise.resolve({ output: '', status: 'failure', error: 'API error', metadata });
    const block = isHandler
      ? { status: 'success', message: 'm', recovery_plan: { action: attempt, requires_approval: false } }
      : attempt === 'ok' ? { status: 'success', message: 'm' } : { status: 'failure', message: 'm', errors: ['e'] };
    return Promise.resolve({ output: attempt === 'mute' ? 'Done.' : JSON.stringify(block), status: 'success', metadata });
  }

  validate(): Promise<{ valid: boolean }> {
    return Promise.resolve({ valid: true });
  }
}

describe('the event log of an execution', () => {
  let planDir: string;
  let workflow: Parameters<WorkflowExecutor['execute']>[0];

  const newRun = (): RunStateStore =>
    RunStateStore.create(planDir, { planId: 'acme-widgets-42', workId: '42', workflowId: 'default', phases: workflow.phases });

  const run = (
    executor: Executor,
    runState: RunStateStore | undefined,
    options: Partial<WorkflowExecuteOptions> = {},
  ): Promise<WorkflowExecuteResult> => {
    const registry = new ExecutorRegistry();
    registry.register('claude-agent', () => executor);
    return new WorkflowExecutor(registry).execute(workflow, { workId: '42', workingDirectory: planDir, runState, ...options });
  };

  /** Every line but the one that ends each stop, which says what was archived (detail-archive.test.ts) */
  const events = (runState: RunStateStore): RunEvent[] =>
    fs.readFileSync(runState.eventsPath, 'utf-8').trimEnd().split('\n').map((line) => JSON.parse(line) as RunEvent)
      .filter((event) => !event.metadata?.detail_archive);

  /** Each event as `type phase:step status code`, after the first `skip` lines and without the phases skipped at the start */
  const transitions = (runState: RunStateStore, skip = 0): string[] =>
    events(runState)
      .slice(skip)
      .filter((event) => event.type !== 'phase_skip')
      .map((event) => [
        event.type,
        [event.phase, event.step].filter(Boolean).join(':'),
        event.status,
        event.error?.code ?? event.metadata?.code,
      ].filter(Boolean).join(' '));

  beforeEach(() => {
    planDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-event-log-')));
    // In a repository, step detail can be saved, so no run warns about it
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: planDir });
    const step = (id: string): { id: string; name: string; prompt: string } => ({ id, name: id, prompt: 'Do it' });
    workflow = {
      phases: {
        frame: { enabled: false, steps: [] },
        architect: { enabled: false, steps: [] },
        build: { enabled: true, steps: [step('code')] },
        evaluate: { enabled: true, steps: [step('test')] },
        release: { enabled: false, steps: [] },
      },
    };
  });

  afterEach(() => {
    fs.rmSync(planDir, { recursive: true, force: true });
  });

  it.each<[string, Attempt, string | undefined, string, string, string]>([
    ['a response block', 'ok', undefined, 'step_complete', 'response_block', ''],
    ['no response block', 'mute', undefined, 'step_complete', 'no_block', ''],
    ['no response block of a validator', 'mute', 'validator', 'step_error', 'no_block', 'no_response_block'],
    ['a failure block', 'fail', undefined, 'step_error', 'response_block', 'reported_failure'],
    ['an executor that reports an error', 'broken', undefined, 'step_error', 'executor_error', 'executor_error'],
  ])('says how the result was decided: %s', async (_label, attempt, role, type, decidedBy, code) => {
    workflow.phases.build.steps[0].role = role as never;
    const runState = newRun();
    await run(new ScriptedExecutor([attempt]), runState);
    const ended = events(runState).find((event) => event.type === type);
    expect(ended).toMatchObject({ step: 'code', duration_ms: 5, metadata: { attempt: 1, decided_by: decidedBy, cost_usd: 0.1 } });
    expect(ended?.error?.code ?? '').toBe(code);
  });

  it('ends the step, the phase and the run once when the executor throws', async () => {
    const runState = newRun();
    await expect(run(new ScriptedExecutor(['crash']), runState)).rejects.toThrow('crashed');
    expect(transitions(runState)).toEqual([
      'workflow_start started',
      'phase_start build started',
      'step_start build:code started',
      'step_error build:code failed executor_error',
      'phase_error build failed step_failed',
      'workflow_error failed step_failed',
    ]);
    const ended = events(runState).find((event) => event.type === 'step_error');
    expect(ended?.metadata).toEqual({ attempt: 1, result: 'failure', decided_by: 'executor_error' });
    expect(ended?.duration_ms).toBe(runState.state.phases.build.steps.code.duration_ms);
  });

  it.each(['stop', 'crash'] as const)('gives a handler that led to a stop no line of its own (%s)', async (handler) => {
    workflow.result_handling = { on_failure: '/debug' };
    const runState = newRun();
    await run(new ScriptedExecutor(['fail'], handler), runState);
    expect(transitions(runState).slice(3)).toEqual([
      'step_error build:code failed reported_failure', 'phase_error build failed step_failed', 'workflow_error failed step_failed',
    ]);
    // What the handler cost is in the run's totals
    expect(events(runState).at(-1)?.metadata).toEqual({
      run_status: 'failed', steps_completed: 0, failure_recoveries: 1, cost_usd: handler === 'stop' ? 0.2 : 0.1,
    });
  });

  it('goes on after a failure with on_failure: continue, and ends failed with the count', async () => {
    workflow.result_handling = { on_failure: 'continue' };
    const runState = newRun();
    await run(new ScriptedExecutor(['fail', 'ok']), runState);
    expect(transitions(runState).slice(3)).toEqual([
      'step_error build:code failed reported_failure',
      'phase_error build failed step_failed',
      'phase_start evaluate started',
      'step_start evaluate:test started',
      'step_complete evaluate:test completed',
      'phase_complete evaluate completed',
      'workflow_error failed steps_failed',
    ]);
    expect(events(runState).at(-1)?.error?.message).toBe('1 step(s) failed');
  });

  it('numbers the attempts of a step across a resume, as the state file does', async () => {
    workflow.phases.build.max_retries = 2;
    workflow.result_handling = { on_failure: 'retry' };
    const runState = newRun();
    await run(new ScriptedExecutor(['fail', 'crash']), runState).catch(() => undefined);
    await run(new ScriptedExecutor(['fail', 'ok', 'ok']), RunStateStore.load(planDir, runState.runId));
    const attempts = events(runState).filter((event) => event.step === 'code').map((event) => `${event.type} ${event.metadata?.attempt}`);
    expect(attempts).toEqual([
      'step_start 1', 'step_error 1', 'step_retry 2', 'step_start 2', 'step_error 2',
      'step_start 3', 'step_error 3', 'step_retry 4', 'step_start 4', 'step_complete 4',
    ]);
  });

  it('ends the run, and not the phase, when the budget is spent before a step: the phase goes on later', async () => {
    workflow.phases.evaluate.enabled = false;
    workflow.phases.build.steps.push({ id: 'commit', name: 'commit', prompt: 'Do it' });
    const runState = newRun();
    await run(new ScriptedExecutor([]), runState, { maxCostUsd: 0.1 });
    expect(transitions(runState).slice(-2)).toEqual(['step_complete build:code completed', 'workflow_error failed budget_spent']);
    expect(runState.state.phases.build.status).toBe('in_progress');

    const count = events(runState).length;
    await run(new ScriptedExecutor([]), RunStateStore.load(planDir, runState.runId), { maxCostUsd: 5 });
    expect(transitions(runState, count)).toEqual([
      'workflow_resumed started',
      'step_start build:commit started',
      'step_complete build:commit completed',
      'phase_complete build completed',
      'workflow_complete completed',
    ]);
  });

  it('ends the run before any phase when a permission mode is unknown', async () => {
    workflow.phases.build.steps[0].permission_mode = 'yolo' as never;
    const runState = newRun();
    await expect(run(new ScriptedExecutor([]), runState)).rejects.toThrow('yolo');
    expect(transitions(runState)).toEqual(['workflow_start started', 'workflow_error failed unknown_permission_mode']);
  });

  it('resumes and completes a run that had nothing left to do', async () => {
    const runState = newRun();
    runState.begin();
    for (const [phase, step] of [['build', 'code'], ['evaluate', 'test']]) {
      runState.startPhase(phase);
      runState.startStep(phase, step);
      runState.finishStep(phase, step, { result: 'success' });
      runState.finishPhase(phase);
    }
    const count = events(runState).length;
    await run(new ScriptedExecutor([]), RunStateStore.load(planDir, runState.runId));
    expect(transitions(runState, count)).toEqual(['workflow_resumed started', 'workflow_complete completed']);
  });

  it('writes a checkpoint when a filter left steps unrun', async () => {
    const runState = newRun();
    await run(new ScriptedExecutor([]), runState, { phasesToRun: ['build'] });
    expect(transitions(runState).slice(-2)).toEqual(['phase_complete build completed', 'checkpoint pending']);
    expect(events(runState).at(-1)?.metadata).toEqual({ run_status: 'paused', steps_completed: 1, cost_usd: 0.1, failure_recoveries: 0 });
  });

  it('asks again when a run is resumed without the approval, and names every gate', async () => {
    workflow.autonomy = { level: 'guarded', require_approval_for: ['code'] } as never;
    workflow.phases.build.require_approval = true;
    const runState = newRun();
    await run(new ScriptedExecutor([]), runState);
    await run(new ScriptedExecutor([]), RunStateStore.load(planDir, runState.runId));
    expect(transitions(runState)).toEqual([
      'workflow_start started', 'phase_start build started', 'approval_request build:code pending',
      'workflow_resumed started', 'approval_request build:code pending',
    ]);
    expect(events(runState).at(-1)?.metadata).toEqual({ reasons: ['require_approval_for', 'phase_require_approval'] });
  });

  it('skips a phase that is disabled on a resume, with its unfinished steps', async () => {
    const runState = newRun();
    await run(new ScriptedExecutor(['ok', 'fail']), runState);
    const count = events(runState).length;
    workflow.phases.evaluate.enabled = false;
    await run(new ScriptedExecutor([]), RunStateStore.load(planDir, runState.runId));
    expect(events(runState).slice(count).map((event) => [event.type, event.phase, event.step, event.status])).toEqual([
      ['workflow_resumed', undefined, undefined, 'started'],
      ['step_complete', 'evaluate', 'test', 'skipped'],
      ['phase_skip', 'evaluate', undefined, 'skipped'],
      ['workflow_complete', undefined, undefined, 'completed'],
    ]);
  });

  describe('warnings', () => {
    const warnings = (runState: RunStateStore): unknown[] =>
      events(runState).filter((event) => event.type === 'warning').map(({ status, metadata }) => ({ status, metadata }));

    it('has a line with a code and the count for steps that bypass permission checks', async () => {
      workflow.defaults = { permission_mode: 'bypassPermissions' };
      const runState = newRun();
      const { warnings: given } = await run(new ScriptedExecutor([]), runState);
      expect(given).toHaveLength(1);
      expect(warnings(runState)).toEqual([{ status: undefined, metadata: { code: 'permissions_bypassed', steps: 2 } }]);
      expect(transitions(runState)[1]).toBe('warning permissions_bypassed');
    });

    it('has one line when step detail is not ignored by git', async () => {
      fs.rmSync(path.join(planDir, '.git'), { recursive: true });
      const runState = newRun();
      workflow.phases.build.steps[0].prompt = '!true';
      const given: string[] = [];
      await run(new ScriptedExecutor(['fail', 'fail']), runState, { onWarning: (message) => given.push(message) });
      expect(given).toHaveLength(1);
      expect(warnings(runState)).toEqual([{ status: undefined, metadata: { code: 'detail_not_ignored' } }]);
    });

    it('has one line when step detail cannot be written', async () => {
      const runState = newRun();
      const detail = path.join(path.dirname(runState.eventsPath), 'detail');
      fs.mkdirSync(path.dirname(detail));
      fs.writeFileSync(detail, 'a file in the place of the folder');
      await run(new ScriptedExecutor(['fail']), runState);
      expect(warnings(runState)).toEqual([{ status: undefined, metadata: { code: 'detail_not_written' } }]);
    });
  });

  describe('numbers that a provider reports', () => {
    /** Runs `code` with these numbers and `test` with good ones */
    class ReportingExecutor implements Executor {
      readonly provider = 'claude-agent';
      private calls = 0;

      constructor(private readonly reported: Record<string, unknown>) {}

      execute(): Promise<ExecutorResult> {
        const good = { provider: 'fake', duration_ms: 5, cost_usd: 0.1, tokens_used: { input: 10, output: 2 } };
        const metadata = this.calls++ === 0 ? { ...good, ...this.reported } : good;
        return Promise.resolve({ output: '{"status":"success","message":"m"}', status: 'success', metadata });
      }

      validate(): Promise<{ valid: boolean }> {
        return Promise.resolve({ valid: true });
      }
    }

    const TEXT = 'text from a provider';
    it.each<[string, Record<string, unknown>]>([
      ['a token count that is text', { tokens_used: { input: TEXT, output: 5 } }],
      ['a token count that is a number as text', { tokens_used: { input: '7', output: 5 } }],
      ['a token count with a fraction', { tokens_used: { input: 1.5, output: 5 } }],
      ['a negative token count', { tokens_used: { input: 7, output: -1 } }],
      ['a token count that is NaN', { tokens_used: { input: NaN, output: 5 } }],
      ['a token count that is null', { tokens_used: { input: null, output: 5 } }],
      ['only the input tokens', { tokens_used: { input: 7 } }],
      ['only the output tokens', { tokens_used: { output: 5 } }],
      ['tokens that are text', { tokens_used: TEXT }],
      ['a cost that is text', { cost_usd: TEXT }],
      ['a cost that is NaN', { cost_usd: NaN }],
      ['an infinite cost', { cost_usd: Infinity }],
      ['a negative cost', { cost_usd: -1 }],
      ['a duration that is NaN', { duration_ms: NaN }],
      ['a duration that is text', { duration_ms: TEXT }],
      ['a negative duration', { duration_ms: -5 }],
      ['an exit code that is text', { exit_code: TEXT }],
      ['an exit code with a fraction', { exit_code: 1.5 }],
    ])('leaves out %s, as if it was not reported', async (_label, reported) => {
      const runState = newRun();
      await run(new ReportingExecutor(reported), runState);

      const [field] = Object.keys(reported);
      const good = { duration_ms: 5, cost_usd: 0.1, tokens_used: { input: 10, output: 2 } } as Record<string, unknown>;
      delete good[field];
      const state = JSON.parse(fs.readFileSync(runState.statePath, 'utf-8')) as typeof runState.state;
      const { duration_ms, cost_usd, tokens_used } = state.phases.build.steps.code;
      expect({ duration_ms, cost_usd, tokens_used }).toEqual(good);
      expect('exit_code' in state.phases.build.steps.code).toBe(false);

      const { duration_ms: duration, ...facts } = good;
      const ended = events(runState).find((event) => event.type === 'step_complete' && event.step === 'code');
      expect(ended?.duration_ms).toBe(duration);
      expect(ended?.metadata).toEqual({ attempt: 1, result: 'success', decided_by: 'response_block', ...facts });
      if (!(field in facts)) expect(ended?.metadata).not.toHaveProperty(field);

      // The totals count what was reported: this step's good numbers and the other step's
      const totals = {
        cost_usd: field === 'cost_usd' ? 0.1 : 0.2,
        tokens_used: field === 'tokens_used' ? { input: 10, output: 2 } : { input: 20, output: 4 },
      };
      expect(state).toMatchObject(totals);
      expect(events(runState).at(-1)?.metadata).toMatchObject(totals);

      for (const file of [runState.statePath, runState.eventsPath]) {
        expect(fs.readFileSync(file, 'utf-8')).not.toContain(TEXT);
      }
      // Null is for a fact that is not known, and never stands for a number
      expect(fs.readFileSync(runState.eventsPath, 'utf-8')).not.toMatch(/"(duration_ms|cost_usd|tokens_used|input|output|exit_code)":null/);
    });

    it('keeps zero, which a provider can report', async () => {
      const runState = newRun();
      await run(new ReportingExecutor({ cost_usd: 0, duration_ms: 0, tokens_used: { input: 0, output: 0 } }), runState);
      const zero = { cost_usd: 0, tokens_used: { input: 0, output: 0 } };
      expect(runState.state.phases.build.steps.code).toMatchObject({ ...zero, duration_ms: 0 });
      expect(events(runState).find((event) => event.type === 'step_complete')).toMatchObject({ duration_ms: 0, metadata: zero });
    });
  });

  it('warns once, through the callback, when the log cannot be written, and the run goes on', async () => {
    const runState = newRun();
    fs.mkdirSync(runState.eventsPath, { recursive: true });
    const given: string[] = [];
    const result = await run(new ScriptedExecutor([]), runState, { onWarning: (message) => given.push(message) });
    expect(result.run_status).toBe('completed');
    expect(given).toEqual([expect.stringContaining('event log')]);
    expect(given[0]).not.toContain(planDir);
    expect(result.warnings).toEqual(given);
  });

  it('says in the log that lines are missing, once it can be written again', async () => {
    const runState = newRun();
    const moved = `${runState.eventsPath}.moved`;
    const result = await run(new ScriptedExecutor([]), runState, {
      // The log cannot be written while the first step runs
      onStepStart: (_phase, step) => {
        if (step.id !== 'code') return;
        fs.renameSync(runState.eventsPath, moved);
        fs.mkdirSync(runState.eventsPath);
      },
      onStepComplete: (_phase, step) => {
        if (step.id !== 'code') return;
        fs.rmdirSync(runState.eventsPath);
        fs.renameSync(moved, runState.eventsPath);
      },
    });
    expect(result.warnings).toHaveLength(1);
    expect(transitions(runState)).toEqual([
      'workflow_start started',
      'phase_start build started',
      'warning events_not_written',
      'phase_complete build completed',
      'phase_start evaluate started',
      'step_start evaluate:test started',
      'step_complete evaluate:test completed',
      'phase_complete evaluate completed',
      'workflow_complete completed',
    ]);
    // The IDs do not show that lines are missing
    expect(events(runState).map((event) => event.event_id)).toEqual(events(runState).map((_event, i) => i + 1));
  });

  it('completes the run when the callback for a log that cannot be written throws', async () => {
    const runState = newRun();
    fs.mkdirSync(runState.eventsPath, { recursive: true });
    const result = await run(new ScriptedExecutor([]), runState, { onWarning: () => { throw new Error('callback'); } });
    expect(result.run_status).toBe('completed');
    expect(runState.state.status).toBe('completed');
  });

  it('is not written without run state', async () => {
    await run(new ScriptedExecutor([]), undefined);
    expect(fs.readdirSync(planDir)).toEqual(['.git']);
  });
});
