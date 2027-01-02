/**
 * @fractary/faber - Agent Session Tests
 *
 * What every session that the runner starts is given, so that it gets no connector of
 * the account that is signed in and leaves no copy of itself, and how the cost that it
 * reports reaches the record. Sessions are those of a fake Agent SDK.
 */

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
/** The harness's switch for the account's connectors, and a variable it does not know */
const SWITCH = 'ENABLE_CLAUDEAI_MCP_SERVERS';
const OTHER = 'FABER_TEST_MARKER';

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
    let before: Array<[string, string | undefined]>;
    beforeEach(() => {
      before = [SWITCH, OTHER].map((name) => [name, process.env[name]]);
      delete process.env[SWITCH];
    });
    afterEach(() => {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    it.each(['step', 'on_failure handler'])('is not saved by the harness: %s', async (kind) => {
      if (kind !== 'step') withHandler();
      await run(newRun());
      // Three steps, or a step, its handler, and the step again
      expect(sessions.map((session) => session.persistSession)).toEqual([false, false, false]);
    });

    it.each([
      ['step', undefined], ['step', 'true'], ['on_failure handler', undefined], ['on_failure handler', 'true'],
    ])('gets no connector of the account: %s, with the switch %s in the environment', async (kind, value) => {
      if (value !== undefined) process.env[SWITCH] = value;
      if (kind !== 'step') withHandler();
      const runState = newRun();
      // As it is when the session starts, and not when the module was loaded
      process.env[OTHER] = MARKER;
      const environment = { ...process.env };
      await run(runState);
      expect(sessions).toHaveLength(3);
      for (const session of sessions) {
        // The option replaces the environment, so all of it is passed on
        expect(session.env).toEqual({ ...environment, [SWITCH]: 'false' });
        expect(session.env[OTHER]).toBe(MARKER);
        // The project's own servers stay
        expect(session).not.toHaveProperty('strictMcpConfig');
      }
      // The runner's own environment stays as it was
      expect(process.env[SWITCH]).toBe(value);
    });

    it.each(['step', 'on_failure handler'])("gets the path of the run's own settings file, and no settings without one: %s", async (kind) => {
      const settings = path.join(dir, 'suite-folder', 'trial.json');
      const handled = kind !== 'step';
      if (handled) withHandler();
      await run(newRun(), { settings });
      if (handled) withHandler();
      await run(newRun());
      expect(sessions.slice(0, 3).map((session) => session.settings)).toEqual([settings, settings, settings]);
      expect(sessions).toHaveLength(6);
      for (const session of sessions.slice(3)) expect(session).not.toHaveProperty('settings');
      for (const session of sessions) expect(session.env[SWITCH]).toBe('false');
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
