/**
 * @fractary/faber - Step Output Tests
 *
 * The run's state file is committed, and git history is permanent. Text from
 * outside FABER's code (command output, a session's errors, an exception) can
 * hold a secret, so none of it may reach that file.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { WorkflowExecutor } from '../workflow-executor.js';
import type { WorkflowExecuteOptions, WorkflowExecuteResult } from '../workflow-executor.js';
import { ExecutorRegistry } from '../registry.js';
import type { Executor, ExecutorResult } from '../types.js';
import { ClaudeAgentExecutor } from '../providers/claude-agent.js';
import type { ResolvedPhase } from '../../workflow/resolver.js';
import { RunStateStore } from '../../state/run-state.js';
import type { RunState } from '../../state/run-state.js';
import { FABER_RUNS_DIR } from '../../paths.js';

/** Stands for text that must not be committed */
const MARKER = 'purple-walrus-marker';
const PLAN_ID = 'acme-widgets-42';
const HANDLER = '/fractary-faber-workflow-debug --work-id {work_id}';

const block = (value: Record<string, unknown>): string => `Done.\n\n${JSON.stringify(value)}`;

/** The result of an agent session that ended normally with this output */
function session(output: string): ExecutorResult {
  return { output, status: 'success', metadata: { provider: 'fake', duration_ms: 5 } };
}

/** Executor that answers steps and on_failure handlers (prompts starting with `/`) with a scripted result */
class ScriptedExecutor implements Executor {
  readonly provider = 'claude-agent';
  readonly handlerPrompts: string[] = [];

  constructor(
    private readonly step: () => ExecutorResult,
    private readonly handler: () => ExecutorResult = () => session(block({ status: 'success', message: 'Diagnosed' })),
  ) {}

  execute(prompt: string): Promise<ExecutorResult> {
    const isHandler = prompt.startsWith('/');
    if (isHandler) this.handlerPrompts.push(prompt);
    // A script that throws rejects the promise
    return new Promise((resolve) => resolve(isHandler ? this.handler() : this.step()));
  }

  validate(): Promise<{ valid: boolean }> {
    return Promise.resolve({ valid: true });
  }
}

/** The real agent executor, with an Agent SDK whose session ends with the given result message */
class ResultAgentExecutor extends ClaudeAgentExecutor {
  constructor(private readonly resultMessage: Record<string, unknown>) {
    super();
  }

  protected override loadAgentSdk(): ReturnType<ClaudeAgentExecutor['loadAgentSdk']> {
    const resultMessage = this.resultMessage;
    return Promise.resolve({
      query: () =>
        (async function* (): AsyncGenerator<Record<string, unknown>> {
          yield { type: 'result', ...resultMessage };
        })(),
    } as unknown as Awaited<ReturnType<ClaudeAgentExecutor['loadAgentSdk']>>);
  }
}

describe('step output and the committed state file', () => {
  let root: string;
  let planDir: string;
  let workflow: Parameters<WorkflowExecutor['execute']>[0];
  let savedEnv: NodeJS.ProcessEnv;

  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();

  const phase = (enabled: boolean, prompt = 'Do it'): ResolvedPhase => ({
    enabled,
    steps: enabled ? [{ id: 'check', name: 'Check', prompt }] : [],
  });

  const newRun = (): RunStateStore =>
    RunStateStore.create(planDir, { planId: PLAN_ID, workId: '42', workflowId: 'default', phases: workflow.phases });

  const run = (
    executor: Executor,
    runState: RunStateStore | undefined,
    options: Partial<WorkflowExecuteOptions> = {},
  ): Promise<WorkflowExecuteResult> => {
    const registry = new ExecutorRegistry();
    registry.register('claude-agent', () => executor);
    return new WorkflowExecutor(registry).execute(workflow, { workId: '42', workingDirectory: root, runState, ...options });
  };

  /** The state file's text, which must not hold the marker, and its data */
  const savedState = (runState: RunStateStore): { text: string; state: RunState } => {
    const text = fs.readFileSync(runState.statePath, 'utf-8');
    return { text, state: JSON.parse(text) as RunState };
  };

  beforeEach(() => {
    // The machine's own git settings and ignore rules must not decide a test
    savedEnv = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GIT_')) delete process.env[key];
    }
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = '1';

    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-step-output-')));
    git('init', '-q', '-b', 'main');
    planDir = path.join(root, ...FABER_RUNS_DIR.split('/'), PLAN_ID);
    fs.mkdirSync(planDir, { recursive: true });
    workflow = {
      phases: {
        frame: phase(false),
        architect: phase(false),
        build: phase(true),
        evaluate: phase(false),
        release: phase(false),
      },
    };
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps a failed shell step's output out of the state file", async () => {
    workflow.phases.build = phase(true, '!echo stdout-walrus; echo stderr-walrus >&2; exit 3');
    const runState = newRun();
    const result = await run(new ClaudeAgentExecutor(), runState);

    expect(result.status).toBe('failed');
    const { text, state } = savedState(runState);
    expect(text).not.toContain('stdout-walrus');
    expect(text).not.toContain('stderr-walrus');
    expect(state.phases.build.steps.check.error).toBe('Command exited with code 3');
    expect(state.phases.build.error).toBe('Command exited with code 3');
    expect(state.error).toBe('Step build:check failed: Command exited with code 3');
  });

  it('keeps the output of a failed shell step that prints only to stdout out of the state file', async () => {
    workflow.phases.build = phase(true, '!echo stdout-walrus; exit 1');
    const runState = newRun();
    await run(new ClaudeAgentExecutor(), runState);

    const { text, state } = savedState(runState);
    expect(text).not.toContain('stdout-walrus');
    expect(state.error).toBe('Step build:check failed: Command exited with code 1');
  });

  it("keeps a failed session's error list out of the state file", async () => {
    const runState = newRun();
    await run(new ResultAgentExecutor({ subtype: 'error_during_execution', errors: [`API said ${MARKER}`] }), runState);

    const { text, state } = savedState(runState);
    expect(text).not.toContain(MARKER);
    expect(state.phases.build.steps.check.error).toBe('Agent SDK error (error_during_execution)');
  });

  it("keeps the errors list of a step's response block out of the state file", async () => {
    const runState = newRun();
    const output = block({ status: 'failure', message: '1 test failed', errors: [`expected ${MARKER}`] });
    await run(new ScriptedExecutor(() => session(output)), runState);

    const { text, state } = savedState(runState);
    expect(text).not.toContain(MARKER);
    expect(state.phases.build.steps.check.error).toBe('1 test failed');
  });

  it('cuts the message of a step that waits for input at 500 characters', async () => {
    const runState = newRun();
    const output = block({ status: 'pending_input', message: `${'a'.repeat(500)}${MARKER}` });
    await run(new ScriptedExecutor(() => session(output)), runState);

    const { text, state } = savedState(runState);
    expect(text).not.toContain(MARKER);
    expect(state.phases.build.steps.check.error).toBe(
      `Step is waiting for input, which a CLI run cannot provide: ${'a'.repeat(500)}`
    );
  });

  it('keeps an invalid status out of the state file', async () => {
    workflow.phases.build.steps[0].role = 'validator';
    const runState = newRun();
    await run(new ScriptedExecutor(() => session(block({ status: MARKER, message: 'm' }))), runState);

    const { text, state } = savedState(runState);
    expect(text).not.toContain(MARKER);
    expect(state.phases.build.steps.check).toMatchObject({ status: 'failed', reason: 'invalid_response_block' });
  });

  it('keeps an exception from the executor out of the state file, and throws it unchanged', async () => {
    const runState = newRun();
    const thrown = new Error(`crashed on ${MARKER}`);
    const executor = new ScriptedExecutor((): ExecutorResult => { throw thrown; });
    await expect(run(executor, runState)).rejects.toBe(thrown);

    const { text, state } = savedState(runState);
    expect(text).not.toContain(MARKER);
    expect(state).toMatchObject({ status: 'failed', phases: { build: { status: 'failed' } } });
  });

  describe('when an on_failure handler ran', () => {
    const failingStep = (): ExecutorResult => session(block({ status: 'failure', message: 'Failed', errors: ['e'] }));

    beforeEach(() => {
      workflow.result_handling = { on_failure: HANDLER };
    });

    it.each<[string, () => ExecutorResult]>([
      ['reports a failure', (): ExecutorResult => session(block({ status: 'failure', message: MARKER, errors: [MARKER] }))],
      ['throws', (): ExecutorResult => { throw new Error(`handler saw ${MARKER}`); }],
    ])("keeps the handler's error out of the state file when it %s", async (_label, handler) => {
      const runState = newRun();
      await run(new ScriptedExecutor(failingStep, handler), runState);

      const { text, state } = savedState(runState);
      expect(text).not.toContain(MARKER);
      expect(state.failure_recoveries?.[0]).toMatchObject({ handler_status: 'failure', action: 'stop' });
    });

    it('keeps an action the handler made up out of the state file', async () => {
      const runState = newRun();
      const handler = (): ExecutorResult =>
        session(block({ status: 'success', message: 'Diagnosed', recovery_plan: { action: MARKER } }));
      await run(new ScriptedExecutor(failingStep, handler), runState);

      const { text, state } = savedState(runState);
      expect(text).not.toContain(MARKER);
      expect(state.failure_recoveries?.[0]).toMatchObject({ handler_status: 'success', action: 'stop' });
    });
  });
});
