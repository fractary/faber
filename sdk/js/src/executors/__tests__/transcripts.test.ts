/**
 * @fractary/faber - Transcript Tests
 *
 * Every attempt of an agent step keeps a transcript in the run's local detail,
 * one JSON value per line, written while its session runs. None of it reaches
 * the state file or the event log. Sessions are those of a fake Agent SDK.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { jest } from '@jest/globals';
import { WorkflowExecutor } from '../workflow-executor.js';
import type { WorkflowExecuteOptions, WorkflowExecuteResult } from '../workflow-executor.js';
import { ExecutorRegistry } from '../registry.js';
import { setAgentSdkLoader } from '../providers/claude-agent.js';
import type { Executor, ExecutorResult } from '../types.js';
import { RunStateStore } from '../../state/run-state.js';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */

const MARKER = 'purple-walrus';
type Message = Record<string, unknown>;

const answer = (block: Message): Message =>
  ({ type: 'result', subtype: 'success', result: JSON.stringify(block), total_cost_usd: 0.1 });
const success = answer({ status: 'success', message: MARKER });
const failure = answer({ status: 'failure', message: 'm', errors: [MARKER] });

describe('the transcript of an agent step', () => {
  let root: string;
  let planDir: string;
  let workflow: any;
  /** Plays one session: what it does, given its prompt and its number, from 1 */
  let session: (prompt: string, n: number) => AsyncGenerator<unknown> | Generator<unknown>;
  let sessionIds: Array<string | undefined>;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-transcripts-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    planDir = path.join(root, '.fractary', 'faber', 'runs', 'acme-widgets-7');
    const disabled = { enabled: false, steps: [] };
    workflow = {
      phases: {
        frame: disabled,
        architect: disabled,
        build: { enabled: true, steps: [{ id: 'code', name: 'Code', prompt: `Implement {work_id} as ${MARKER}` }] },
        evaluate: disabled,
        release: disabled,
      },
    };
    sessionIds = [];
    session = function* (): Generator<unknown> { yield success; };
    setAgentSdkLoader(() => Promise.resolve({
      query: ({ prompt, options }: { prompt: string; options: { sessionId?: string } }) => {
        sessionIds.push(options.sessionId);
        return session(prompt, sessionIds.length);
      },
    }));
  });

  afterEach(() => {
    setAgentSdkLoader(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const newRun = (): RunStateStore =>
    RunStateStore.create(planDir, { planId: 'acme-widgets-7', workId: '7', workflowId: 'default', phases: workflow.phases });
  const run = (
    runState: RunStateStore | undefined,
    options: Partial<WorkflowExecuteOptions> = {},
    registry = ExecutorRegistry.createDefault(),
  ): Promise<WorkflowExecuteResult> =>
    new WorkflowExecutor(registry).execute(workflow, { workId: '7', workingDirectory: root, runState, ...options });
  const attemptDir = (runState: RunStateStore, attempt = 1, step = 'code'): string =>
    path.join(path.dirname(runState.eventsPath), 'detail', 'steps', `build.${step}.${attempt}`);
  const transcript = (runState: RunStateStore, attempt = 1, name = 'transcript.jsonl'): any[] => {
    const text = fs.readFileSync(path.join(attemptDir(runState, attempt), name), 'utf-8');
    expect(text.endsWith('\n')).toBe(true);
    return text.trimEnd().split('\n').map((line) => JSON.parse(line));
  };
  const committed = (runState: RunStateStore): string =>
    fs.readFileSync(runState.statePath, 'utf-8') + fs.readFileSync(runState.eventsPath, 'utf-8');
  const warningCodes = (runState: RunStateStore): string[] =>
    fs.readFileSync(runState.eventsPath, 'utf-8').trimEnd().split('\n').map((line) => JSON.parse(line))
      .filter((event) => event.type === 'warning').map((event) => event.metadata.code);
  const prompt = (content: string, n = 1): Message =>
    ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: sessionIds[n - 1] });

  it('holds the prompt as it was sent, then every message as the session gave it', async () => {
    const messages = [
      { type: 'system', subtype: 'init', model: 'claude-sonnet-5', cwd: root },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `${MARKER}\nsecond line` }] } },
      { type: 'something-new', value: null },
      success,
    ];
    session = function* (): Generator<unknown> { yield* messages; };
    const runState = newRun();
    const result = await run(runState);
    expect(result.warnings).toBeUndefined();
    expect(transcript(runState)).toEqual([prompt(`Implement 7 as ${MARKER}`), ...messages]);
    expect(committed(runState)).not.toContain(MARKER);
  });

  it('grows while the session runs', async () => {
    const seen: number[] = [];
    const runState = newRun();
    session = function* (): Generator<unknown> {
      seen.push(transcript(runState).length);
      yield { type: 'assistant', n: 1 };
      seen.push(transcript(runState).length);
      yield success;
      seen.push(transcript(runState).length);
    };
    await run(runState);
    expect(seen).toEqual([1, 2, 3]);
  });

  it('keeps the lines before a session that throws midway', async () => {
    session = function* (): Generator<unknown> {
      yield { type: 'assistant', n: 1 };
      throw new Error(MARKER);
    };
    const runState = newRun();
    await run(runState);
    expect(transcript(runState).slice(1)).toEqual([{ type: 'assistant', n: 1 }]);
    expect(warningCodes(runState)).toEqual([]);
    expect(committed(runState)).not.toContain(MARKER);
  });

  it('is one for each attempt, of a retry and across a resume', async () => {
    workflow.phases.build.max_retries = 1;
    workflow.phases.build.steps[0].result_handling = { on_failure: 'retry' };
    session = function* (_prompt, n): Generator<unknown> {
      yield { type: 'assistant', n };
      yield n < 3 ? failure : success;
    };
    const runState = newRun();
    await run(runState);
    await run(RunStateStore.load(planDir, runState.runId));
    expect([1, 2, 3].map((attempt) => transcript(runState, attempt)[1])).toEqual([1, 2, 3].map((n) => ({ type: 'assistant', n })));
    expect(new Set([1, 2, 3].map((attempt) => transcript(runState, attempt)[0].session_id)).size).toBe(3);
  });

  it('has one beside it for the session of an on_failure handler', async () => {
    workflow.phases.build.steps[0].result_handling = { on_failure: '/diagnose' };
    session = function* (sent): Generator<unknown> {
      const handler = sent.startsWith('/diagnose');
      yield { type: 'assistant', handler };
      yield handler ? success : failure;
    };
    const runState = newRun();
    await run(runState);
    expect(transcript(runState).slice(1)).toEqual([{ type: 'assistant', handler: false }, failure]);
    const handler = transcript(runState, 1, 'handler-transcript.jsonl');
    expect(handler[0].message.content).toMatch(/^\/diagnose --step-context-file /);
    // The runner gives this session no ID, so it names none
    expect(handler[0]).not.toHaveProperty('session_id');
    expect(handler.slice(1)).toEqual([{ type: 'assistant', handler: true }, success]);
    expect(committed(runState)).not.toContain(MARKER);
  });

  it('is not written for a shell step, which keeps its output', async () => {
    workflow.phases.build.steps[0].prompt = '!echo hi';
    const runState = newRun();
    await run(runState);
    expect(fs.readdirSync(attemptDir(runState))).toEqual(['output.txt']);
  });

  it('has a line that says so for a message that is no JSON, and goes on', async () => {
    const circular: Message = { type: 'assistant' };
    circular.self = circular;
    session = function* (): Generator<unknown> {
      yield circular;
      yield { type: 'assistant', big: BigInt(1) };
      yield { type: 'assistant', toJSON: () => undefined };
      yield success;
    };
    const runState = newRun();
    expect((await run(runState)).run_status).toBe('completed');
    const notWritten = { type: 'not_written', reason: 'not_json' };
    expect(transcript(runState).slice(1)).toEqual([notWritten, notWritten, notWritten, success]);
    expect(warningCodes(runState)).toEqual([]);
  });

  describe('of an executor that hands over no message', () => {
    class ApiExecutor implements Executor {
      readonly provider = 'claude';
      constructor(private readonly answer: () => ExecutorResult) {}
      execute(): Promise<ExecutorResult> {
        return new Promise((resolve) => resolve(this.answer()));
      }
      validate(): Promise<{ valid: boolean }> {
        return Promise.resolve({ valid: true });
      }
    }
    const withApi = (respond: () => ExecutorResult): ExecutorRegistry => {
      const registry = new ExecutorRegistry();
      registry.register('claude', () => new ApiExecutor(respond));
      Object.assign(workflow.phases.build.steps[0], { harness: 'api', model: 'configured-model' });
      return registry;
    };
    const request = (fields: Message): Message => ({ type: 'request', prompt: `Implement {work_id} as ${MARKER}`, ...fields });

    it('is a request and a response', async () => {
      const output = `${MARKER} {"status":"success","message":"m"}`;
      const registry = withApi(() => ({ output, status: 'success', metadata: { provider: 'claude', model: 'answering-model', duration_ms: 5 } }));
      const runState = newRun();
      await run(runState, {}, registry);
      expect(transcript(runState)).toEqual([
        request({ provider: 'claude', model: 'answering-model' }), { type: 'response', status: 'success', output },
      ]);
      expect(committed(runState)).not.toContain(MARKER);
    });

    it('is the same when the executor throws, with what is known', async () => {
      const registry = withApi(() => { throw new Error(MARKER); });
      const runState = newRun();
      await expect(run(runState, {}, registry)).rejects.toThrow(MARKER);
      expect(transcript(runState)).toEqual([
        request({ provider: 'claude', model: 'configured-model' }), { type: 'response', status: 'failure', output: '' },
      ]);
    });

    it('is that of the Agent SDK step too when the SDK could not be loaded', async () => {
      setAgentSdkLoader(() => Promise.reject(new Error('no SDK')));
      const runState = newRun();
      await run(runState);
      expect(transcript(runState).map((line) => line.type)).toEqual(['request', 'response']);
    });

    it('holds what a caller\'s own executor hands over', async () => {
      const registry = new ExecutorRegistry();
      let late: ((message: unknown) => void) | undefined;
      registry.register('claude-agent', () => ({
        provider: 'claude-agent',
        validate: () => Promise.resolve({ valid: true }),
        execute: (_prompt, context): Promise<ExecutorResult> => {
          late?.({ late: true });
          late = context.onSessionMessage;
          late?.({ own: 'message' });
          return Promise.resolve({ output: '', status: 'failure', metadata: { provider: 'fake', duration_ms: 1 } });
        },
      }));
      workflow.phases.build.max_retries = 1;
      workflow.phases.build.steps[0].result_handling = { on_failure: 'retry' };
      const runState = newRun();
      await run(runState, {}, registry);
      // A message that comes late stays with the attempt it belongs to
      expect(transcript(runState, 1)).toEqual([{ own: 'message' }, { late: true }]);
      expect(transcript(runState, 2)).toEqual([{ own: 'message' }]);
    });
  });

  describe('is left out', () => {
    it('when git does not confirm that the folder is ignored, with one warning', async () => {
      fs.rmSync(path.join(root, '.git'), { recursive: true });
      const runState = newRun();
      const result = await run(runState);
      expect(result).toMatchObject({ run_status: 'completed', warnings: [expect.stringContaining('git did not confirm')] });
      expect(warningCodes(runState)).toEqual(['detail_not_ignored']);
      expect(fs.existsSync(path.join(path.dirname(runState.eventsPath), 'detail'))).toBe(false);
    });

    it('from the line that could not be written, with one warning, when a session removes the folder', async () => {
      workflow.phases.build.steps.push({ id: 'again', name: 'Again', prompt: 'Again' });
      const runState = newRun();
      session = function* (): Generator<unknown> {
        yield { type: 'assistant', n: 1 };
        execFileSync('git', ['clean', '-fdXq'], { cwd: root });
        yield { type: 'assistant', n: 2 };
        yield success;
      };
      const result = await run(runState);
      expect(result).toMatchObject({ run_status: 'completed', warnings: [expect.stringContaining('transcript')] });
      expect(warningCodes(runState)).toEqual(['transcript_not_written']);
      // The rest of it is not written as if it was the whole
      expect(fs.existsSync(path.join(attemptDir(runState), 'transcript.jsonl'))).toBe(false);
    });

    describe('and the run goes on, when a step put something in its way', () => {
      const pipe = (file: string): void => {
        fs.rmSync(file, { force: true });
        fs.mkdirSync(path.dirname(file), { recursive: true });
        execFileSync('mkfifo', [file]);
      };
      const nextDir = (runState: RunStateStore): string => path.join(path.dirname(attemptDir(runState)), 'build.again.1');
      /** Runs two agent steps, and calls it during the first */
      const runTwo = async (runState: RunStateStore, change: () => void, options: Partial<WorkflowExecuteOptions> = {}): Promise<WorkflowExecuteResult> => {
        workflow.phases.build.steps.push({ id: 'again', name: 'Again', prompt: 'Again' });
        session = function* (_prompt, n): Generator<unknown> {
          if (n === 1) change();
          yield { type: 'assistant', text: MARKER };
          yield success;
        };
        const result = await run(runState, options);
        expect(result.run_status).toBe('completed');
        return result;
      };
      const staged = (): string[] => {
        execFileSync('git', ['add', '-A'], { cwd: root });
        return execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: root, encoding: 'utf-8' }).split('\n');
      };
      const expectNothingStaged = (): void => expect(staged().filter((file) => file.includes('/detail/'))).toEqual([]);

      it('a named pipe for its own transcript', async () => {
        const runState = newRun();
        await runTwo(runState, () => pipe(path.join(attemptDir(runState), 'transcript.jsonl')));
        expect(warningCodes(runState)).toEqual(['transcript_not_written']);
      });

      it('a named pipe for the next transcript', async () => {
        const runState = newRun();
        await runTwo(runState, () => pipe(path.join(nextDir(runState), 'transcript.jsonl')));
        expect(warningCodes(runState)).toEqual(['detail_not_written']);
      });

      it('a named pipe for a shell step\'s output', async () => {
        const runState = newRun();
        workflow.phases.build.steps.push({ id: 'shell', name: 'Shell', prompt: '!echo hi' });
        await runTwo(runState, () => pipe(path.join(path.dirname(nextDir(runState)), 'build.shell.1', 'output.txt')));
        expect(warningCodes(runState)).toEqual(['detail_not_written']);
      });

      it.each<[string, (file: string) => void]>([
        ['a named pipe', pipe],
        ['nothing', (file): void => fs.rmSync(file)],
        ['no rule', (file): void => fs.writeFileSync(file, '')],
        ['the opposite rule', (file): void => fs.writeFileSync(file, '*\n!*\n')],
        ['a folder', (file): void => { fs.rmSync(file); fs.mkdirSync(path.join(file, 'x'), { recursive: true }); }],
        ['a file that nobody can read', (file): void => fs.chmodSync(file, 0)],
        ['a link', (file): void => {
          fs.rmSync(file);
          fs.writeFileSync(path.join(root, 'rules'), '*\n');
          fs.symlinkSync(path.join(root, 'rules'), file);
        }],
      ])('%s for the ignore rule, which is put back', async (label, change) => {
        if (label.startsWith('a file') && process.getuid?.() === 0) return;
        const runState = newRun();
        const result = await runTwo(runState, () => change(path.join(attemptDir(runState), '..', '..', '.gitignore')));
        expect(result.warnings).toEqual([expect.stringContaining('had lost its own ignore rule')]);
        expect(warningCodes(runState)).toEqual(['detail_not_ignored']);
        expect(transcript(runState)).toHaveLength(3);
        expectNothingStaged();
      });

      it.each<[string, (file: string, leak: string) => void]>([
        ['link', (file, leak): void => fs.symlinkSync(leak, file)],
        ['second name', (file, leak): void => { fs.writeFileSync(leak, ''); fs.linkSync(leak, file); }],
      ])('a %s from a transcript to a file that git can stage', async (_label, plant) => {
        const runState = newRun();
        const leak = path.join(root, 'leak.txt');
        await runTwo(runState, () => {
          fs.mkdirSync(nextDir(runState), { recursive: true });
          plant(path.join(nextDir(runState), 'transcript.jsonl'), leak);
        });
        expect(fs.existsSync(leak) ? fs.readFileSync(leak, 'utf-8') : '').toBe('');
        expect(warningCodes(runState)).toEqual(['detail_not_written']);
      });

      it('a link in the place of its own transcript, or of the folder it is in', async () => {
        for (const whole of [false, true]) {
          const runState = newRun();
          const out = path.join(root, 'out');
          fs.mkdirSync(out, { recursive: true });
          fs.writeFileSync(path.join(out, 'transcript.jsonl'), '');
          workflow.phases.build.steps.length = 1;
          sessionIds.length = 0;
          await runTwo(runState, () => {
            const at = whole ? attemptDir(runState) : path.join(attemptDir(runState), 'transcript.jsonl');
            fs.rmSync(at, { recursive: true });
            fs.symlinkSync(whole ? out : path.join(out, 'transcript.jsonl'), at);
          });
          expect(fs.readFileSync(path.join(out, 'transcript.jsonl'), 'utf-8')).toBe('');
          expect(warningCodes(runState)).toEqual(['transcript_not_written']);
        }
      });

      it('and the caller\'s callback for the warning throws', async () => {
        const runState = newRun();
        await runTwo(runState, () => fs.rmSync(path.join(attemptDir(runState), 'transcript.jsonl')), { onWarning: () => { throw new Error('callback'); } });
        // The record has the warning all the same
        expect(warningCodes(runState)).toEqual(['transcript_not_written']);
      });
    });

    it('but for a line that says so, when a message is as long as text can be', async () => {
      const runState = newRun();
      const long = { type: 'assistant', long: true };
      session = function* (): Generator<unknown> { yield long; yield success; };
      const stringify = JSON.stringify.bind(JSON);
      const spy = jest.spyOn(JSON, 'stringify').mockImplementation((value: unknown, ...rest: any[]) =>
        // No room for the line break
        (value === long ? { [Symbol.toPrimitive]: () => { throw new RangeError('Invalid string length'); } } as never : stringify(value, ...rest)));
      try {
        expect((await run(runState)).run_status).toBe('completed');
      } finally {
        spy.mockRestore();
      }
      expect(transcript(runState).slice(1)).toEqual([{ type: 'not_written', reason: 'not_json' }, success]);
    });

    it('without run state', async () => {
      expect((await run(undefined)).warnings).toBeUndefined();
      expect(fs.readdirSync(root)).toEqual(['.git']);
    });
  });
});
