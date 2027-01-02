/**
 * @fractary/faber - Run End Tests
 *
 * A run that began comes to an end in its record, whatever throws: a callback of the
 * caller changes nothing, and any other error ends the run before it is thrown on.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { jest } from '@jest/globals';
import { WorkflowExecutor } from '../workflow-executor.js';
import type { WorkflowExecuteOptions, WorkflowExecuteResult } from '../workflow-executor.js';
import { ExecutorRegistry } from '../registry.js';
import type { Executor, ExecutorResult } from '../types.js';
import { RunStateStore } from '../../state/run-state.js';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */

const MARKER = 'purple-walrus';
const PLAN = 'acme-widgets-7';
const CALLBACKS = [
  'onPhaseStart', 'onStepSkipped', 'onApprovalRequired', 'onStepStart', 'onStepComplete', 'onStepRetry', 'onPhaseComplete', 'onFailureHandler',
] as const;
/** How a callback fails */
const FAILS: Array<[string, () => any]> = [
  ['throws', (): never => { throw new Error(MARKER); }],
  ['rejects', (): any => Promise.reject(new Error(MARKER))],
];

describe('the end of a run', () => {
  let savedEnv: NodeJS.ProcessEnv;
  let root: string;
  let planDir: string;
  let workflow: any;
  /** What each session does, in order; it succeeds when there is none left */
  let sessions: Array<'success' | 'failure' | 'throw' | 'nothing'>;
  /** The steps that ran, in order, and `/` for a handler */
  let ran: string[];
  /** What the step `code` does while it runs */
  let during: (() => void) | undefined;
  const thrown = new Error(MARKER);

  const agent: Executor = {
    provider: 'claude-agent',
    validate: () => Promise.resolve({ valid: true }),
    execute: (prompt, context): Promise<ExecutorResult> => {
      const metadata = { provider: 'fake', duration_ms: 5 };
      if (prompt.startsWith('/')) {
        ran.push('/');
        const output = JSON.stringify({ status: 'success', message: 'm', recovery_plan: { action: 'retry', requires_approval: false } });
        return Promise.resolve({ output, status: 'success', metadata });
      }
      ran.push(context.stepId ?? '');
      if (context.stepId === 'code') during?.();
      const session = sessions.shift() ?? 'success';
      if (session === 'throw') return Promise.reject(thrown);
      if (session === 'nothing') return Promise.resolve(undefined as never);
      return Promise.resolve({ output: JSON.stringify({ status: session, message: 'm', errors: ['e'] }), status: 'success', metadata });
    },
  };

  const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

  beforeEach(() => {
    // The machine's own config must not decide a test
    savedEnv = { ...process.env };
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-run-end-')));
    git('init', '-q', '-b', 'main');
    planDir = path.join(root, '.fractary', 'faber', 'runs', PLAN);
    const disabled = { enabled: false, steps: [] };
    const step = (id: string): object => ({ id, name: id, prompt: 'Do it' });
    workflow = {
      phases: {
        frame: disabled,
        architect: disabled,
        build: { enabled: true, max_retries: 1, steps: [step('code')] },
        evaluate: { enabled: true, steps: [step('test')] },
        release: disabled,
      },
    };
    sessions = [];
    ran = [];
    during = undefined;
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const newRun = (): RunStateStore =>
    RunStateStore.create(planDir, { planId: PLAN, workId: '7', workflowId: 'default', phases: workflow.phases });
  const resumed = (runState: RunStateStore): RunStateStore => RunStateStore.load(planDir, runState.runId);
  const onDetailArchive = jest.fn();
  const run = (runState: RunStateStore | undefined, options: Partial<WorkflowExecuteOptions> = {}): Promise<WorkflowExecuteResult> => {
    onDetailArchive.mockClear();
    const registry = new ExecutorRegistry();
    registry.register('claude-agent', () => agent);
    return new WorkflowExecutor(registry).execute(workflow, { workId: '7', workingDirectory: root, runState, save: 'local', onDetailArchive, ...options });
  };
  const saved = (runState: RunStateStore): any => JSON.parse(fs.readFileSync(runState.statePath, 'utf-8'));
  const events = (runState: RunStateStore): any[] => fs.readFileSync(runState.eventsPath, 'utf-8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const transitions = (runState: RunStateStore): string[] => events(runState).map(({ type, step, phase, status, error }) =>
    [type, step ?? phase, status, error?.code].filter(Boolean).join(' '));
  /** The record says how the run ended, its last save has all of it, and it quotes nothing that was thrown */
  const expectClosed = (runState: RunStateStore, status: string): void => {
    expect(saved(runState).status).toBe(status);
    expect(events(runState).at(-1)).toMatchObject({ type: 'checkpoint', metadata: { detail_archive: {} } });
    expect(onDetailArchive).toHaveBeenCalledTimes(1);
    const suffix = runState.runId.split('-run-')[1];
    const inSave = (file: string): string => git('show', `refs/faber/runs/${runState.runId}:${file}`);
    expect(JSON.parse(inSave(`state-${suffix}.json`))).toEqual(saved(runState));
    expect(inSave(`${suffix}/events.jsonl`)).toBe(fs.readFileSync(runState.eventsPath, 'utf-8').trimEnd());
    for (const file of [runState.statePath, runState.eventsPath]) expect(fs.readFileSync(file, 'utf-8')).not.toContain(MARKER);
  };

  describe('is its own when a callback of the caller', () => {
    /** A run that calls every callback: a handler and a retry, a stop for an approval, and a resume */
    const runTwice = async (options: Partial<WorkflowExecuteOptions>): Promise<{ results: WorkflowExecuteResult[]; log: string[] }> => {
      workflow.phases.build.steps[0].result_handling = { on_failure: '/fix' };
      workflow.autonomy = { level: 'guarded', require_approval_for: ['test'] };
      sessions = ['failure'];
      const runState = newRun();
      const first = await run(runState, options);
      expect(first).toMatchObject({ status: 'awaiting_approval', run_status: 'awaiting_approval' });
      expectClosed(runState, 'awaiting_approval');
      const second = await run(resumed(runState), { ...options, approvedSteps: ['test'] });
      expect(second).toMatchObject({ status: 'completed', run_status: 'completed' });
      expectClosed(runState, 'completed');
      return { results: [first, second], log: transitions(runState) };
    };

    it.each(CALLBACKS.flatMap((name) => FAILS.map(([how, fail]) => [name, how, fail] as const)))('%s %s', async (name, _how, fail) => {
      const callback = jest.fn(fail);
      const told: string[] = [];
      const calls: number[] = [];
      const { results, log } = await runTwice({
        [name]: callback,
        onWarning: (message) => { told.push(message); },
        onDetailArchive: (outcome) => { onDetailArchive(outcome); calls.push(callback.mock.calls.length); },
      });
      const [inFirst, inBoth] = calls;
      expect(inBoth).toBeGreaterThan(0);
      // Once in each run that calls it, however often that is
      const count = [inFirst, inBoth - inFirst].map((times) => Math.min(times, 1));
      expect(results.map(({ warnings = [] }) => warnings.length)).toEqual(count);
      expect(told).toEqual(results.flatMap(({ warnings = [] }) => warnings));
      for (const message of told) {
        expect(message).toContain(name);
        expect(message).toContain(MARKER);
      }
      // The run went as one without callbacks
      expect(log).toEqual((await runTwice({})).log);
    });

    it.each(FAILS)('onWarning %s, at a warning from before the first step', async (_how, fail) => {
      const runState = newRun();
      const result = await run(runState, { saveSettingNotRead: true, onWarning: fail });
      expect(result).toMatchObject({ status: 'completed', run_status: 'completed' });
      expect(result.warnings).toEqual([expect.stringContaining('faber.runs.save'), expect.stringContaining('onWarning')]);
      expectClosed(runState, 'completed');
    });

    it.each(FAILS)('of every kind %s', async (_how, fail) => {
      const { results } = await runTwice(Object.fromEntries([...CALLBACKS, 'onWarning'].map((name) => [name, fail])));
      for (const { warnings = [] } of results) {
        const named = warnings.map((message) => /\bon[A-Z]\w+/.exec(message)?.[0]);
        expect(new Set(named).size).toBe(named.length);
      }
      expect(new Set(results.flatMap(({ warnings = [] }) => warnings)).size).toBe(CALLBACKS.length + 1);
    });

    it('throws something that has no text', async () => {
      const runState = newRun();
      const result = await run(runState, { onStepStart: () => { throw Object.create(null); } });
      expect(result.warnings).toEqual([expect.stringContaining('onStepStart')]);
      expectClosed(runState, 'completed');
    });

    it('throws in a run without run state', async () => {
      const result = await run(undefined, { save: undefined, onStepComplete: FAILS[0][1] });
      expect(result).toMatchObject({ status: 'completed', steps_completed: 2, warnings: [expect.stringContaining('onStepComplete')] });
    });

    it('does not come back, or rejects after the run', async () => {
      const runState = newRun();
      const onWarning = jest.fn();
      let reject: (error: Error) => void = () => undefined;
      const result = await run(runState, {
        onWarning,
        onStepStart: (): any => new Promise(() => undefined),
        onStepComplete: (): any => new Promise((_resolve, no) => { reject = no; }),
      });
      expect(result.status).toBe('completed');
      reject(new Error(MARKER));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(onWarning).not.toHaveBeenCalled();
      expect(result.warnings).toBeUndefined();
      expectClosed(runState, 'completed');
    });
  });

  describe('is a failure when something else throws', () => {
    const boom = (): never => { throw thrown; };
    const ends = (runState: RunStateStore): any[] => events(runState).filter(({ type }) => /^workflow_(error|complete)$/.test(type));
    const checkpoints = (runState: RunStateStore): any[] => events(runState).filter(({ type }) => type === 'checkpoint');
    /** The status of each phase that is enabled and of its step */
    const statuses = (runState: RunStateStore): string[] => ['build', 'evaluate'].map((name) => {
      const phase = saved(runState).phases[name];
      return [phase.status, ...Object.values(phase.steps).map((step: any) => step.status)].join(' ');
    });

    it.each<[string, (runState: RunStateStore) => void, string[], string[]]>([
      ['the start of a step', (runState) => jest.spyOn(runState, 'startStep').mockImplementationOnce(boom),
        ['in_progress pending', 'pending pending'], ['code', 'test']],
      ['the record of a step\'s result', (runState) => jest.spyOn(runState, 'finishStep').mockImplementationOnce(boom),
        ['failed failed', 'pending pending'], ['code', 'code', 'test']],
      ['an executor that returns nothing', () => { sessions = ['nothing']; },
        ['failed failed', 'pending pending'], ['code', 'code', 'test']],
      ['the record of a retry', (runState) => { sessions = ['failure']; jest.spyOn(runState, 'recordFailureRecovery').mockImplementationOnce(boom); },
        ['failed failed', 'pending pending'], ['code', 'code', 'test']],
      ['the end of a phase', (runState) => jest.spyOn(runState, 'finishPhase').mockImplementationOnce(boom),
        ['completed completed', 'pending pending'], ['code', 'test']],
      ['the start of the next phase', (runState) => {
        const start = runState.startPhase.bind(runState);
        jest.spyOn(runState, 'startPhase').mockImplementation((phase) => (phase === 'evaluate' ? boom() : start(phase)));
      }, ['completed completed', 'pending pending'], ['code', 'test']],
      ['the end of the run', (runState) => jest.spyOn(runState, 'finish').mockImplementationOnce(boom),
        ['completed completed', 'completed completed'], ['code', 'test']],
    ])('at %s', async (_where, arrange, left, all) => {
      workflow.phases.build.steps[0].result_handling = { on_failure: 'retry' };
      const runState = newRun();
      arrange(runState);
      const error = await run(runState).then(() => undefined, (reason: unknown) => reason);
      if (sessions.length === 0 && error !== thrown) expect(error).toBeInstanceOf(TypeError);
      else expect(error).toBe(thrown);
      expectClosed(runState, 'failed');
      expect(saved(runState).error).toBe('The run failed');
      expect(saved(runState).error_code).toBeUndefined();
      expect(ends(runState)).toMatchObject([{ type: 'workflow_error', error: { code: 'run_failed', message: 'The run failed' } }]);
      expect(checkpoints(runState)).toHaveLength(1);
      expect(statuses(runState)).toEqual(left);

      // What completed is skipped, and what started and did not complete runs again
      const again = resumed(runState);
      expect(await run(again)).toMatchObject({ run_status: 'completed' });
      expectClosed(again, 'completed');
      expect(saved(again).error).toBeUndefined();
      expect(ran).toEqual(all);
    });

    it('and the step that it cut off has an end line that names no cause', async () => {
      sessions = ['nothing'];
      const runState = newRun();
      await expect(run(runState)).rejects.toThrow(TypeError);
      expect(transitions(runState).slice(-5)).toEqual([
        'step_start code started', 'step_error code failed step_failed', 'phase_error build failed step_failed', 'workflow_error failed run_failed', 'checkpoint',
      ]);
    });

    it('throws the same error when the run cannot be ended', async () => {
      const runState = newRun();
      for (const method of ['startStep', 'finishPhase', 'recordDetailArchive', 'recordWork'] as const) {
        jest.spyOn(runState, method).mockImplementation(() => { throw method === 'startStep' ? thrown : new Error('another'); });
      }
      jest.spyOn(runState, 'finish').mockImplementation(() => { throw new Error('another'); });
      await expect(run(runState)).rejects.toBe(thrown);
    });

    it('says that another runner has the run, when its save showed that', async () => {
      const runState = newRun();
      // Another runner's save: a commit that this runner did not write
      during = () => {
        const env = { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@acme.invalid', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@acme.invalid' };
        const tree = git('hash-object', '-t', 'tree', '-w', os.devNull);
        const commit = execFileSync('git', ['commit-tree', tree, '-m', 'x'], { cwd: root, encoding: 'utf-8', env }).trim();
        git('update-ref', `refs/faber/runs/${runState.runId}`, commit);
      };
      jest.spyOn(runState, 'finishPhase').mockImplementationOnce(boom);
      await expect(run(runState)).rejects.toBe(thrown);
      expect(saved(runState)).toMatchObject({ status: 'failed', error_code: 'other_runner' });
      expect(ends(runState)).toMatchObject([{ error: { code: 'other_runner' } }]);
      expect(checkpoints(runState)).toHaveLength(1);
    });
  });

  describe('is not written twice', () => {
    it.each<[string, () => void, string]>([
      ['a step executor that throws', () => { sessions = ['throw']; }, 'step_failed'],
      ['an unknown permission mode', () => { workflow.phases.build.steps[0].permission_mode = 'no-such-mode'; }, 'unknown_permission_mode'],
    ])('after %s', async (_what, arrange, code) => {
      arrange();
      const runState = newRun();
      const error = await run(runState).then(() => undefined, (reason: unknown) => reason);
      if (code === 'step_failed') expect(error).toBe(thrown);
      else expect(String(error)).toContain('no-such-mode');
      expectClosed(runState, 'failed');
      expect(transitions(runState).filter((line) => /^(workflow_error|checkpoint)/.test(line))).toEqual([`workflow_error failed ${code}`, 'checkpoint']);
    });

    it.each<[string, 'finishStep' | 'finish', () => void, string]>([
      ['the end of its step', 'finishStep', () => { sessions = ['throw']; }, MARKER],
      ['the end of the run', 'finish', () => { workflow.phases.build.steps[0].permission_mode = 'no-such-mode'; }, 'no-such-mode'],
    ])('when %s cannot be written at once, and the first error is thrown', async (_what, method, arrange, message) => {
      arrange();
      const runState = newRun();
      jest.spyOn(runState, method).mockImplementationOnce(() => { throw new Error('another'); });
      await expect(run(runState)).rejects.toThrow(message);
      expectClosed(runState, 'failed');
      expect(transitions(runState).filter((line) => /^(workflow_error|checkpoint)/.test(line))).toEqual(['workflow_error failed run_failed', 'checkpoint']);
    });
  });

  it('has the error that a step executor threw, also when it has no text', async () => {
    const error = Object.create(null);
    during = () => { throw error; };
    const runState = newRun();
    expect(await run(runState).then(() => undefined, (reason: unknown) => reason)).toBe(error);
    expectClosed(runState, 'failed');
  });

  describe('is not written when the run did not begin', () => {
    it.each<[string, (runState: RunStateStore) => void, RegExp]>([
      ['its copy is refused', (runState) => { runState.finish('Another runner continued this run', 'other_runner'); }, /another one continued/],
      ['its start cannot be written', (runState) => { jest.spyOn(runState, 'begin').mockImplementation(() => { throw thrown; }); }, /purple-walrus/],
    ])('because %s', async (_why, arrange, message) => {
      const runState = newRun();
      arrange(runState);
      const files = (): unknown[] => [fs.readFileSync(runState.statePath, 'utf-8'), fs.existsSync(runState.eventsPath) && fs.readFileSync(runState.eventsPath, 'utf-8')];
      const before = files();
      await expect(run(runState)).rejects.toThrow(message);
      await expect(run(runState, { save: undefined })).rejects.toThrow(message);
      expect(files()).toEqual(before);
      expect(ran).toEqual([]);
      expect(onDetailArchive).not.toHaveBeenCalled();
    });
  });
});
