/**
 * @fractary/faber - Agent Session Tests
 *
 * What every session that the runner starts is given, so that it gets nothing of the
 * account that is signed in and leaves no copy of itself, and how the cost that it
 * reports reaches the record. Sessions are those of a fake Agent SDK.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WorkflowExecutor } from '../workflow-executor.js';
import type { WorkflowExecuteOptions, WorkflowExecuteResult } from '../workflow-executor.js';
import { ExecutorRegistry } from '../registry.js';
import { setAgentSdkLoader } from '../providers/claude-agent.js';
import { RunStateStore } from '../../state/run-state.js';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */

const MARKER = 'purple-walrus';
const SETTINGS_ERROR = "The run's settings file could not be read, or is not a JSON object";

const micros = (usd: number): number => Math.round(usd * 1e6) / 1e6;

describe('the session of an agent step', () => {
  let dir: string;
  let root: string;
  let planDir: string;
  let workflow: any;
  /** The options of every session, in order */
  let sessions: any[];
  /** What the sessions answer and cost, in order; a success without a cost when there is none left */
  let answers: Array<{ status?: string; cost?: number; recovery_plan?: unknown }>;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-agent-session-')));
    root = path.join(dir, 'root');
    planDir = path.join(root, '.fractary', 'faber', 'runs', 'acme-widgets-7');
    fs.mkdirSync(root);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    const disabled = { enabled: false, steps: [] };
    workflow = {
      phases: {
        frame: disabled,
        architect: disabled,
        build: { enabled: true, steps: ['one', 'two', 'three'].map((id) => ({ id, name: id, prompt: `Do ${id}` })) },
        evaluate: disabled,
        release: disabled,
      },
    };
    sessions = [];
    answers = [];
    setAgentSdkLoader(() => Promise.resolve({
      query: ({ options }: { options: Record<string, unknown> }) => {
        sessions.push(options);
        const { status = 'success', cost, recovery_plan } = answers.shift() ?? {};
        return (async function* (): AsyncGenerator<Record<string, unknown>> {
          yield {
            type: 'result', subtype: 'success', total_cost_usd: cost,
            result: JSON.stringify({ status, message: 'm', errors: ['e'], recovery_plan }),
          };
        })();
      },
    }));
  });

  afterEach(() => {
    setAgentSdkLoader(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const newRun = (): RunStateStore =>
    RunStateStore.create(planDir, { planId: 'acme-widgets-7', workId: '7', workflowId: 'default', phases: workflow.phases });
  const run = (runState: RunStateStore, options: Partial<WorkflowExecuteOptions> = {}): Promise<WorkflowExecuteResult> =>
    new WorkflowExecutor(ExecutorRegistry.createDefault()).execute(workflow, { workId: '7', workingDirectory: root, runState, ...options });
  const state = (runState: RunStateStore): any => JSON.parse(fs.readFileSync(runState.statePath, 'utf-8'));
  const events = (runState: RunStateStore): any[] =>
    fs.readFileSync(runState.eventsPath, 'utf-8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const ofType = (runState: RunStateStore, ...types: string[]): any[] => events(runState).filter((event) => types.includes(event.type));
  const committed = (runState: RunStateStore): string =>
    fs.readFileSync(runState.statePath, 'utf-8') + fs.readFileSync(runState.eventsPath, 'utf-8');

  /** The first step fails, and its on_failure handler asks for a retry */
  const withHandler = (handlerCost?: number, stepCost?: number): void => {
    workflow.phases.build.steps.length = 1;
    workflow.phases.build.max_retries = 1;
    workflow.result_handling = { on_failure: '/debug' };
    answers = [
      { status: 'failure', cost: stepCost },
      { cost: handlerCost, recovery_plan: { action: 'retry', requires_approval: false } },
      { cost: stepCost },
    ];
  };

  describe('is kept apart from the machine', () => {
    it('gets no connector of the account, and is not saved by the harness', async () => {
      await run(newRun());
      expect(sessions).toHaveLength(3);
      for (const session of sessions) {
        expect(session).toMatchObject({ persistSession: false, settings: { disableClaudeAiConnectors: true } });
        // The project's own servers stay
        expect(session).not.toHaveProperty('strictMcpConfig');
      }
    });

    it('also when it is that of an on_failure handler', async () => {
      withHandler();
      await run(newRun());
      // The step, its handler, and the step again
      expect(sessions).toHaveLength(3);
      for (const session of sessions) {
        expect(session).toMatchObject({ persistSession: false, settings: { disableClaudeAiConnectors: true } });
      }
    });
  });

  describe("with the run's own settings file", () => {
    let settings: string;
    beforeEach(() => { settings = path.join(dir, 'suite-folder', 'trial.json'); });
    const write = (text: string): void => {
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, text);
    };

    it.each([
      ['does not name the key', {}],
      ['turns the connectors on', { disableClaudeAiConnectors: false }],
    ])('keeps what the file sets when it %s, in the handler\'s session too', async (_what, key) => {
      const text = JSON.stringify({ permissions: { allow: ['Bash(npm:*)'] }, model: 'claude-sonnet-5', ...key });
      write(text);
      withHandler();
      const runState = newRun();
      await run(runState, { settings });
      expect(sessions).toHaveLength(3);
      for (const session of sessions) {
        expect(session.settings).toEqual({
          permissions: { allow: ['Bash(npm:*)'] }, model: 'claude-sonnet-5', disableClaudeAiConnectors: true,
        });
      }
      // The record names the file as it is, not what was passed
      expect(state(runState).phases.build.steps.one.given.context_files).toEqual([
        { path: null, name: 'run_settings', hash: `sha256:${crypto.createHash('sha256').update(text).digest('hex')}` },
      ]);
      expect(fs.readFileSync(settings, 'utf-8')).toBe(text);
    });

    it('reads a relative path from the working directory, as the harness does', async () => {
      fs.writeFileSync(path.join(root, 'trial.json'), '{"model":"claude-sonnet-5"}');
      await run(newRun(), { settings: 'trial.json' });
      expect(sessions[0].settings).toEqual({ model: 'claude-sonnet-5', disableClaudeAiConnectors: true });
    });

    it.each<[string, string | undefined]>([
      ['is missing', undefined],
      ['is not JSON', `${MARKER} {`],
      ['holds a list', `["${MARKER}"]`],
      ['holds null', 'null'],
      ['holds text', `"${MARKER}"`],
    ])('fails the step before a session starts when the file %s', async (_what, text) => {
      if (text !== undefined) write(text);
      const runState = newRun();
      const result = await run(runState, { settings });
      expect(result.status).toBe('failed');
      expect(sessions).toEqual([]);
      const step = state(runState).phases.build.steps.one;
      expect(step).toMatchObject({ status: 'failed', error: SETTINGS_ERROR });
      expect(step).not.toHaveProperty('cost_usd');
      expect(ofType(runState, 'step_error')).toHaveLength(1);
      expect(committed(runState)).not.toContain(MARKER);
      expect(committed(runState)).not.toContain('suite-folder');
      // Why is in the local detail
      const detail = path.join(path.dirname(runState.eventsPath), 'detail', 'steps', 'build.one.1', 'error.txt');
      expect(fs.readFileSync(detail, 'utf-8')).not.toBe('');
    });
  });

  describe('has one cost in the record', () => {
    /** Every line of an attempt or a handler, added up */
    const sumOfLines = (runState: RunStateStore): number => micros(
      ofType(runState, 'step_complete', 'step_error', 'step_retry')
        .reduce((sum, { metadata }) => sum + (metadata.cost_usd ?? metadata.handler_cost_usd), 0),
    );

    it.each([
      ['with the noise of a float', [0.15680049999999998, 0.00337871, 0.0018815300000000002], [0.1568, 0.003379, 0.001882], 0.162061],
      ['below a millionth of a dollar', [0.0000004, 0.0000004, 0.0000004], [0, 0, 0], 0],
    ])('%s: the same in the state file, the step\'s line and the total', async (_what, costs, written, total) => {
      answers = costs.map((cost) => ({ cost }));
      const runState = newRun();
      await run(runState);
      const { steps } = state(runState).phases.build;
      expect(ofType(runState, 'step_complete').map((event) => event.metadata.cost_usd)).toEqual(written);
      expect(['one', 'two', 'three'].map((id) => steps[id].cost_usd)).toEqual(written);
      expect(state(runState).cost_usd).toBe(total);
      expect(ofType(runState, 'workflow_complete')[0].metadata.cost_usd).toBe(total);
      expect(sumOfLines(runState)).toBe(total);
    });

    it('of a failed attempt and of its handler too', async () => {
      withHandler(0.00337871, 0.15680049999999998);
      const runState = newRun();
      await run(runState);
      expect(ofType(runState, 'step_error')[0].metadata.cost_usd).toBe(0.1568);
      expect(ofType(runState, 'step_retry')[0].metadata.handler_cost_usd).toBe(0.003379);
      expect(state(runState).failure_recoveries[0].handler_cost_usd).toBe(0.003379);
      expect(state(runState).phases.build.steps.one.cost_usd).toBe(0.3136);
      expect(state(runState).cost_usd).toBe(0.316979);
      expect(ofType(runState, 'workflow_complete')[0].metadata.cost_usd).toBe(0.316979);
      expect(sumOfLines(runState)).toBe(0.316979);
    });

    it('in the checkpoint of a run that pauses', async () => {
      answers = [{ cost: 0.15680049999999998 }];
      const runState = newRun();
      await run(runState, { stepToRun: 'one' });
      const [line] = ofType(runState, 'checkpoint').filter((event) => event.metadata.run_status);
      expect(line.metadata).toMatchObject({ run_status: 'paused', cost_usd: 0.1568 });
      expect(ofType(runState, 'step_complete')[0].metadata.cost_usd).toBe(0.1568);
    });

    it('and the caller still gets what the session reported', async () => {
      answers = [{ cost: 0.15680049999999998 }];
      const reported: unknown[] = [];
      await run(newRun(), { onStepComplete: (_phase, _step, result) => { reported.push(result.metadata.cost_usd); } });
      expect(reported[0]).toBe(0.15680049999999998);
    });
  });
});
