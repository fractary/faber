/**
 * @fractary/faber - Step Output Tests
 *
 * The run's state file and event log are committed, and git history is
 * permanent. Text from outside FABER's code (command output, a session's errors,
 * an exception) can hold a secret, so none of it may reach those files.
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

describe('step output', () => {
  let root: string;
  let planDir: string;
  let workflow: Parameters<WorkflowExecutor['execute']>[0];
  let savedEnv: NodeJS.ProcessEnv;

  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd: root, env: process.env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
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

  /** The text of the state file and the event log, which must not hold the marker, and the state */
  const savedState = (runState: RunStateStore): { text: string; log: string; state: RunState } => {
    const text = fs.readFileSync(runState.statePath, 'utf-8');
    const log = fs.readFileSync(runState.eventsPath, 'utf-8');
    return { text: text + log, log, state: JSON.parse(text) as RunState };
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

  it.each(['failure', 'pending_input'])("keeps the message of a step's %s block out of the event log", async (status) => {
    const runState = newRun();
    await run(new ScriptedExecutor(() => session(block({ status, message: MARKER, errors: [MARKER] }))), runState);

    const { log, state } = savedState(runState);
    // The state file may keep the message, cut to 500 characters. An event never does
    expect(state.error).toContain(MARKER);
    expect(log).toContain('"type":"step_error"');
    expect(log).not.toContain(MARKER);
  });

  it('keeps the text of an on_failure value that is not supported, and of a permission mode, out of the event log', async () => {
    workflow.result_handling = { on_failure: MARKER };
    const unsupported = newRun();
    await run(new ScriptedExecutor(() => session(block({ status: 'failure', message: 'm', errors: ['e'] }))), unsupported);
    expect(savedState(unsupported).log).not.toContain(MARKER);

    workflow.phases.build.steps[0].permission_mode = MARKER as never;
    const unknownMode = newRun();
    await expect(run(new ScriptedExecutor(() => session('')), unknownMode)).rejects.toThrow(MARKER);
    expect(savedState(unknownMode).log).not.toContain(MARKER);
  });

  it('names an on_failure handler in the event log by its command, without its arguments', async () => {
    workflow.phases.build.max_retries = 2;
    const step = (): ExecutorResult => session(block({ status: 'failure', message: 'm', errors: ['e'] }));
    const handler = (): ExecutorResult =>
      session(block({ status: 'success', message: MARKER, recovery_plan: { action: 'retry', requires_approval: false } }));
    const handlersFor = async (onFailure: string): Promise<unknown[]> => {
      workflow.result_handling = { on_failure: onFailure };
      const runState = newRun();
      await run(new ScriptedExecutor(step, handler), runState);
      const { log } = savedState(runState);
      expect(log).not.toContain(MARKER);
      return log.trimEnd().split('\n')
        .map((line) => JSON.parse(line) as { type: string; metadata?: { handler?: string } })
        .filter((event) => event.type === 'step_retry')
        .map((event) => event.metadata?.handler);
    };
    expect(await handlersFor(`/acme-debug --note "${MARKER}"`)).toEqual(['/acme-debug', '/acme-debug']);
    expect(await handlersFor(`/home/${MARKER}/debug.sh`)).toEqual(['unknown', 'unknown']);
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

  describe('in local detail', () => {
    const detailDir = (runState: RunStateStore): string =>
      path.join(planDir, runState.runId.split('-run-')[1], 'detail');
    const read = (runState: RunStateStore, stepDir: string, name: string): string =>
      fs.readFileSync(path.join(detailDir(runState), 'steps', stepDir, name), 'utf-8');
    const staged = (): string[] => git('diff', '--cached', '--name-only').split('\n').filter(Boolean);

    it('saves the output of every shell step attempt, and numbers the attempts across a resume', async () => {
      workflow.phases.build = phase(true, '!echo stdout-walrus; echo stderr-walrus >&2; test -e fixed');
      const runState = newRun();
      const first = await run(new ClaudeAgentExecutor(), runState);
      expect(first.warnings).toBeUndefined();
      expect(read(runState, 'build.check.1', 'output.txt')).toBe('stdout-walrus\n--- stderr ---\nstderr-walrus');
      expect(read(runState, 'build.check.1', 'error.txt')).toBe('stderr-walrus');

      fs.writeFileSync(path.join(root, 'fixed'), '');
      const second = await run(new ClaudeAgentExecutor(), RunStateStore.load(planDir, runState.runId));
      expect(second.run_status).toBe('completed');
      expect(read(runState, 'build.check.2', 'output.txt')).toBe('stdout-walrus\n--- stderr ---\nstderr-walrus');
      expect(fs.readdirSync(path.join(detailDir(runState), 'steps', 'build.check.2'))).toEqual(['output.txt']);
      expect(savedState(runState).text).not.toContain('walrus');
    });

    it.each([
      ['only stdout', '!echo out', 'out', 'out'],
      ['only stderr', '!echo err >&2', 'err', 'err'],
      ['both', '!echo err >&2; echo out', 'out\n--- stderr ---\nerr', 'out'],
      ['nothing', '!true', '', '(no output)'],
    ])('holds all that a shell step printed: %s', async (_label, prompt, saved, output) => {
      workflow.phases.build = phase(true, prompt);
      const runState = newRun();
      const result = await run(new ClaudeAgentExecutor(), runState);
      expect(read(runState, 'build.check.1', 'output.txt')).toBe(saved);
      // What later steps and handlers read does not change
      expect(result.phases.find((p) => p.phase === 'build')?.steps[0].result.output).toBe(output);
    });

    it('is written before the outcome is recorded', async () => {
      workflow.phases.build = phase(true, '!exit 3');
      const runState = newRun();
      const finishStep = runState.finishStep.bind(runState);
      let savedFirst = false;
      runState.finishStep = (...args): void => {
        savedFirst = fs.existsSync(path.join(detailDir(runState), 'steps', 'build.check.1', 'output.txt'));
        finishStep(...args);
      };
      await run(new ClaudeAgentExecutor(), runState);
      expect(savedFirst).toBe(true);
    });

    it("holds the errors of a response block, of a failed session, and an exception's message", async () => {
      const listed = newRun();
      const output = block({ status: 'failure', message: 'm', errors: ['first', MARKER] });
      await run(new ScriptedExecutor(() => session(output)), listed);
      expect(JSON.parse(read(listed, 'build.check.1', 'errors.json'))).toEqual(['first', MARKER]);

      const failed = newRun();
      await run(new ResultAgentExecutor({ subtype: 'error_max_turns', errors: [MARKER] }), failed);
      expect(JSON.parse(read(failed, 'build.check.1', 'errors.json'))).toEqual([MARKER]);

      const crashed = newRun();
      const executor = new ScriptedExecutor((): ExecutorResult => { throw new Error(MARKER); });
      await expect(run(executor, crashed)).rejects.toThrow(MARKER);
      expect(read(crashed, 'build.check.1', 'error.txt')).toBe(MARKER);
    });

    it('makes a step ID safe for a path', async () => {
      // A new run refuses such an ID, but a run from before that check can have one
      const runState = RunStateStore.load(planDir, newRun().runId);
      workflow.phases.build.steps = [{ id: '../../up', name: 'Up', prompt: '!echo hi' }];
      await run(new ClaudeAgentExecutor(), runState);
      expect(read(runState, 'build..._.._up.1', 'output.txt')).toBe('hi');
    });

    it.each([['add', '.'], ['add', '-A']])('is not staged by git %s %s, with no ignore rule but its own', async (...args) => {
      workflow.phases.build = phase(true, '!echo stdout-walrus; exit 3');
      const runState = newRun();
      await run(new ClaudeAgentExecutor(), runState);
      expect(read(runState, 'build.check.1', 'output.txt')).toBe('stdout-walrus');

      git(...args);
      expect(staged()).toEqual([runState.eventsPath, runState.statePath].map((file) => path.relative(root, file)).sort());
    });

    it('is found next to the state file of a runs folder the project moved', async () => {
      planDir = path.join(root, 'records', PLAN_ID);
      workflow.phases.build = phase(true, '!echo hi');
      const runState = newRun();
      await run(new ClaudeAgentExecutor(), runState);
      expect(read(runState, 'build.check.1', 'output.txt')).toBe('hi');
    });

    it('is written when GIT_DIR is set to a path that git does not find from the folder', async () => {
      workflow.phases.build = phase(true, '!echo hi');
      const runState = newRun();
      process.env.GIT_DIR = '.git';
      const result = await run(new ClaudeAgentExecutor(), runState);
      delete process.env.GIT_DIR;

      expect(result.warnings).toBeUndefined();
      expect(read(runState, 'build.check.1', 'output.txt')).toBe('hi');
    });

    it('gives the on_failure handler its context, and keeps what a failed handler said', async () => {
      workflow.result_handling = { on_failure: HANDLER };
      const runState = newRun();
      const executor = new ScriptedExecutor(
        () => ({
          output: 'the output', status: 'failure', error: 'Failed', error_detail: 'the detail', errors: ['one', 'two'],
          metadata: { provider: 'fake', duration_ms: 5 },
        }),
        () => session(block({ status: 'failure', message: MARKER, errors: ['why'] })),
      );
      await run(executor, runState);

      const contextFile = path.join(detailDir(runState), 'steps', 'build.check.1', 'step-context.json');
      expect(executor.handlerPrompts[0]).toContain(`--step-context-file "${contextFile}"`);
      expect(JSON.parse(fs.readFileSync(contextFile, 'utf-8'))).toMatchObject({
        error: 'Failed', error_detail: 'the detail', errors: ['one', 'two'], output: 'the output',
      });
      expect(read(runState, 'build.check.1', 'handler-error.txt')).toBe(`${MARKER}\nwhy\n`);
    });

    describe('fails closed', () => {
      const messages: string[] = [];
      const runTwoSteps = async (runState: RunStateStore): Promise<WorkflowExecuteResult> =>
        run(new ClaudeAgentExecutor(), runState, { onWarning: (message) => messages.push(message) });

      const expectOneWarning = (result: WorkflowExecuteResult): void => {
        expect(messages).toHaveLength(1);
        expect(result.warnings).toEqual(messages);
        expect(messages[0]).toContain(path.join(FABER_RUNS_DIR, PLAN_ID));
        expect(messages[0]).not.toContain(root);
        expect(messages[0]).not.toContain('walrus');
      };

      beforeEach(() => {
        messages.length = 0;
        workflow.phases.build.steps = [
          { id: 'one', name: 'One', prompt: '!echo stdout-walrus' },
          { id: 'two', name: 'Two', prompt: '!echo stdout-walrus; exit 3' },
        ];
      });

      it('outside a git repository', async () => {
        fs.rmSync(path.join(root, '.git'), { recursive: true });
        const runState = newRun();
        const result = await runTwoSteps(runState);

        expectOneWarning(result);
        expect(fs.existsSync(detailDir(runState))).toBe(false);
        // The run itself goes on, and is recorded
        expect(savedState(runState).state.error).toBe('Step build:two failed: Command exited with code 3');
      });

      it('without git on the path', async () => {
        const bin = path.join(root, 'bin');
        fs.mkdirSync(bin);
        fs.symlinkSync(execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf-8' }).trim(), path.join(bin, 'bash'));
        const runState = newRun();
        process.env.PATH = bin;
        const result = await runTwoSteps(runState);
        process.env.PATH = savedEnv.PATH;

        expectOneWarning(result);
        expect(fs.existsSync(detailDir(runState))).toBe(false);
      });

      it('for a path that git tracks', async () => {
        const runState = newRun();
        const file = path.join(detailDir(runState), 'steps', 'build.one.1', 'output.txt');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'committed earlier');
        git('add', '-f', file);
        const result = await runTwoSteps(runState);

        expectOneWarning(result);
        expect(fs.readFileSync(file, 'utf-8')).toBe('committed earlier');
      });

      it('for a path that git tracks, also when GIT_DIR names another repository', async () => {
        const other = path.join(root, 'other');
        git('init', '-q', '-b', 'main', other);
        // The other repository would answer that everything is ignored
        fs.writeFileSync(path.join(other, '.git', 'info', 'exclude'), '*\n');
        const runState = newRun();
        const file = path.join(detailDir(runState), 'steps', 'build.one.1', 'output.txt');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'committed earlier');
        git('add', '-f', file);
        process.env.GIT_DIR = path.join(other, '.git');
        const result = await runTwoSteps(runState);
        delete process.env.GIT_DIR;

        expectOneWarning(result);
        expect(fs.readFileSync(file, 'utf-8')).toBe('committed earlier');
      });

      it('when the folder no longer ignores itself and no other rule does', async () => {
        const runState = newRun();
        fs.mkdirSync(detailDir(runState), { recursive: true });
        fs.writeFileSync(path.join(detailDir(runState), '.gitignore'), '');
        const result = await runTwoSteps(runState);

        expectOneWarning(result);
        git('add', '-A');
        expect(staged().filter((name) => name.endsWith('.txt'))).toEqual([]);
      });

      it('and gives the on_failure handler its context in a temporary directory', async () => {
        fs.rmSync(path.join(root, '.git'), { recursive: true });
        workflow.result_handling = { on_failure: HANDLER };
        const runState = newRun();
        const executor = new ScriptedExecutor(() => session(block({ status: 'failure', message: 'm', errors: [MARKER] })));
        await run(executor, runState);

        const file = /--step-context-file "([^"]+)"/.exec(executor.handlerPrompts[0])?.[1] ?? '';
        expect(file.startsWith(root)).toBe(false);
        expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toMatchObject({ errors: [MARKER] });
        fs.rmSync(path.dirname(file), { recursive: true });
      });
    });

    it('is not written, and gives no warning, without run state', async () => {
      workflow.phases.build = phase(true, '!echo stdout-walrus; exit 3');
      const result = await run(new ClaudeAgentExecutor(), undefined);
      expect(result.warnings).toBeUndefined();
      expect(fs.readdirSync(planDir)).toEqual([]);
    });
  });
});
