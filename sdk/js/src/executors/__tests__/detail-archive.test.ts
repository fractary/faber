/**
 * @fractary/faber - Detail Archive Tests
 *
 * At each stop of a run its local detail is sent to the storage that the
 * caller names, and the record says what is there. Storage is a fake one here;
 * the CLI's tests (detail-archive.esm.test.ts) use core's.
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
import type { RunDetailArchive, RunDetailArchiveOutcome } from '../../state/run-detail-archive.js';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */

const MARKER = 'purple-walrus';
const PLAN = 'acme-widgets-7';

/** Storage in memory, which can fail */
class FakeStorage {
  readonly saved = new Map<string, string>();
  /** The keys of each write, also of one that failed */
  readonly writes: string[] = [];
  fail?: (id: string) => unknown;

  write(id: string, content: string | Buffer): Promise<string> {
    this.writes.push(id);
    const failure = this.fail?.(id);
    if (failure !== undefined) return failure as Promise<string>;
    this.saved.set(id, content.toString());
    return Promise.resolve(`https://storage.example.invalid/${MARKER}/${id}`);
  }
}

describe('the archive of a run\'s detail', () => {
  let root: string;
  let planDir: string;
  let workflow: any;
  let storage: FakeStorage;
  let archive: RunDetailArchive;
  /** Status of each session, in order; `success` when there is none left, and `throw` for an executor that throws */
  let statuses: string[];
  let outcomes: RunDetailArchiveOutcome[];

  const agent: Executor = {
    provider: 'claude-agent',
    validate: () => Promise.resolve({ valid: true }),
    execute: (): Promise<ExecutorResult> => {
      const status = statuses.shift() ?? 'success';
      if (status === 'throw') return Promise.reject(new Error(MARKER));
      const output = JSON.stringify({ status, message: 'm', errors: [MARKER] });
      return Promise.resolve({ output, status: 'success', metadata: { provider: 'fake', duration_ms: 5 } });
    },
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-detail-archive-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    planDir = path.join(root, '.fractary', 'faber', 'runs', PLAN);
    const disabled = { enabled: false, steps: [] };
    workflow = {
      phases: {
        frame: disabled,
        architect: disabled,
        build: { enabled: true, steps: [{ id: 'code', name: 'Code', prompt: 'Do it' }] },
        evaluate: { enabled: true, steps: [{ id: 'test', name: 'Test', prompt: 'Test it' }] },
        release: disabled,
      },
    };
    storage = new FakeStorage();
    archive = { name: 'run-detail', storage };
    statuses = [];
    outcomes = [];
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const newRun = (): RunStateStore =>
    RunStateStore.create(planDir, { planId: PLAN, workId: '7', workflowId: 'default', phases: workflow.phases });
  const resumed = (runState: RunStateStore): RunStateStore => RunStateStore.load(planDir, runState.runId);
  const run = (runState: RunStateStore, options: Partial<WorkflowExecuteOptions> = {}): Promise<WorkflowExecuteResult> => {
    const registry = new ExecutorRegistry();
    registry.register('claude-agent', () => agent);
    return new WorkflowExecutor(registry).execute(workflow, {
      workId: '7', workingDirectory: root, runState, detailArchive: archive, onDetailArchive: (outcome) => outcomes.push(outcome), ...options,
    });
  };
  const events = (runState: RunStateStore): any[] =>
    fs.readFileSync(runState.eventsPath, 'utf-8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const stops = (runState: RunStateStore): any[] =>
    events(runState).filter((event) => event.metadata?.detail_archive).map((event) => event.metadata.detail_archive);
  const refusals = (runState: RunStateStore): string[] =>
    events(runState).filter((event) => event.metadata?.code === 'detail_not_archived').map((event) => event.metadata.reason);
  const saved = (runState: RunStateStore): any => JSON.parse(fs.readFileSync(runState.statePath, 'utf-8'));
  const detailOf = (runState: RunStateStore): Record<string, unknown> => ({
    code: saved(runState).phases.build.steps.code.detail, test: saved(runState).phases.evaluate.steps.test.detail,
  });
  const detailDir = (runState: RunStateStore): string => path.join(path.dirname(runState.eventsPath), 'detail');
  const key = (runState: RunStateStore, file: string): string => `runs/${PLAN}/${runState.runId.split('-run-')[1]}/detail/${file}`;
  const committed = (runState: RunStateStore): string =>
    fs.readFileSync(runState.statePath, 'utf-8') + fs.readFileSync(runState.eventsPath, 'utf-8');
  const attempt = (step: string, n = 1, archived = true): unknown =>
    ({ phase: step === 'code' ? 'build' : 'evaluate', step, attempt: n, archived });
  const IN_STORAGE = { archived: true, storage: 'run-detail' };
  const NOT_THERE = { archived: false, storage: 'run-detail' };

  it('holds every file of a completed run under the run\'s keys, and the record says so', async () => {
    const runState = newRun();
    const result = await run(runState);
    expect(result).toMatchObject({ run_status: 'completed' });
    expect(result.warnings).toBeUndefined();
    expect([...storage.saved.keys()].sort()).toEqual([
      key(runState, 'steps/build.code.1/transcript.jsonl'), key(runState, 'steps/evaluate.test.1/transcript.jsonl'),
    ]);
    for (const [id, content] of storage.saved) {
      expect(content).toBe(fs.readFileSync(path.join(detailDir(runState), id.split('/detail/')[1]), 'utf-8'));
    }
    expect(detailOf(runState)).toEqual({ code: IN_STORAGE, test: IN_STORAGE });
    expect(stops(runState)).toEqual([{ storage: 'run-detail', archived: true, files: 2, attempts: [attempt('code'), attempt('test')] }]);
    expect(outcomes).toEqual([{ storage: 'run-detail', archived: true, files: 2 }]);
  });

  it('is the last line of each stop, after the line that says how it stopped', async () => {
    workflow.autonomy = { level: 'guarded', require_approval_for: ['test'] };
    const runState = newRun();
    await run(runState);
    expect(events(runState).slice(-2).map((event) => event.type)).toEqual(['approval_request', 'checkpoint']);
    expect(saved(runState).status).toBe('awaiting_approval');
    expect(detailOf(runState)).toEqual({ code: IN_STORAGE, test: undefined });

    statuses = ['failure'];
    await run(resumed(runState), { approvedSteps: ['test'] });
    expect(events(runState).slice(-2).map((event) => event.type)).toEqual(['workflow_error', 'checkpoint']);
    expect(saved(runState).status).toBe('failed');

    await run(resumed(runState), { approvedSteps: ['test'] });
    expect(events(runState).slice(-2).map((event) => event.type)).toEqual(['workflow_complete', 'checkpoint']);
    expect(saved(runState).status).toBe('completed');
    expect(stops(runState)).toEqual([
      { storage: 'run-detail', archived: true, files: 1, attempts: [attempt('code')] },
      // The transcript and the errors of the attempt
      { storage: 'run-detail', archived: true, files: 2, attempts: [attempt('test')] },
      // The state names the latest attempt only, so the step's earlier ones are said again
      { storage: 'run-detail', archived: true, files: 1, attempts: [attempt('test'), attempt('test', 2)] },
    ]);
    expect(events(runState).map((event) => event.event_id)).toEqual(events(runState).map((_event, i) => i + 1));
  });

  it('is made when a filter left steps unrun, and the run is paused', async () => {
    const runState = newRun();
    await run(runState, { phasesToRun: ['build'] });
    expect(events(runState).slice(-2).map((event) => [event.type, event.status])).toEqual([['checkpoint', 'pending'], ['checkpoint', undefined]]);
    expect(stops(runState)).toHaveLength(1);
  });

  it('is made when the run ends early', async () => {
    statuses = ['throw'];
    const thrown = newRun();
    await expect(run(thrown)).rejects.toThrow(MARKER);
    expect(storage.saved.get(key(thrown, 'steps/build.code.1/error.txt'))).toBe(MARKER);
    expect(detailOf(thrown).code).toEqual(IN_STORAGE);
    expect(events(thrown).at(-1)).toMatchObject({ type: 'checkpoint', metadata: { detail_archive: { archived: true, files: 2 } } });

    workflow.phases.build.steps[0].permission_mode = 'yolo';
    const unknownMode = newRun();
    await expect(run(unknownMode)).rejects.toThrow('yolo');
    // There is nothing, and nothing is claimed
    expect(stops(unknownMode)).toEqual([{ storage: 'run-detail', archived: false, files: 0, attempts: [] }]);
    expect(refusals(unknownMode)).toEqual([]);
  });

  it('gets a file once, and again when it changed', async () => {
    statuses = ['success', 'failure'];
    const runState = newRun();
    await run(runState);
    const note = path.join(detailDir(runState), 'notes', '001-decision_point.json');
    fs.mkdirSync(path.dirname(note));
    fs.writeFileSync(note, '{}');
    fs.appendFileSync(path.join(detailDir(runState), 'steps', 'evaluate.test.1', 'transcript.jsonl'), '{}\n');

    storage.writes.length = 0;
    await run(resumed(runState));
    expect(storage.writes.sort()).toEqual([
      key(runState, 'notes/001-decision_point.json'),
      key(runState, 'steps/evaluate.test.1/transcript.jsonl'),
      key(runState, 'steps/evaluate.test.2/transcript.jsonl'),
    ]);
    expect(stops(runState)[1]).toEqual({ storage: 'run-detail', archived: true, files: 3, attempts: [attempt('test'), attempt('test', 2)] });
    // The step that did not run again keeps what is known of it
    expect(detailOf(runState)).toEqual({ code: IN_STORAGE, test: IN_STORAGE });
  });

  it('gets what an earlier stop could not send', async () => {
    statuses = ['failure'];
    storage.fail = () => Promise.reject(new Error(MARKER));
    const runState = newRun();
    await run(runState);
    expect(detailOf(runState).code).toEqual(NOT_THERE);
    storage.fail = undefined;
    await run(resumed(runState));
    expect(stops(runState)).toEqual([
      { storage: 'run-detail', archived: false, files: 0, attempts: [attempt('code', 1, false)] },
      { storage: 'run-detail', archived: true, files: 4, attempts: [attempt('code'), attempt('code', 2), attempt('test')] },
    ]);
  });

  it('gets everything again under another name, or at another place', async () => {
    statuses = ['success', 'failure'];
    const runState = newRun();
    await run(runState, { detailArchive: { ...archive, target: 'sha256:1' } });
    storage.writes.length = 0;
    await run(resumed(runState), { detailArchive: { ...archive, target: 'sha256:2' } });
    expect(storage.writes).toContain(key(runState, 'steps/build.code.1/transcript.jsonl'));
  });

  it('keeps what an earlier stop archived when there is no storage any more', async () => {
    statuses = ['success', 'failure'];
    const runState = newRun();
    await run(runState);
    await run(resumed(runState), { detailArchive: undefined });
    expect(detailOf(runState)).toEqual({ code: IN_STORAGE, test: { archived: false, storage: null } });
    expect(stops(runState)[1]).toEqual({ storage: null, archived: false, files: 0 });
    expect(refusals(runState)).toEqual([]);
  });

  it('is none, without a warning, when no storage is configured', async () => {
    const runState = newRun();
    const result = await run(runState, { detailArchive: undefined });
    expect(result.warnings).toBeUndefined();
    expect(detailOf(runState)).toEqual({ code: { archived: false, storage: null }, test: { archived: false, storage: null } });
    expect(stops(runState)).toEqual([{ storage: null, archived: false, files: 0 }]);
    expect(refusals(runState)).toEqual([]);
    expect(outcomes).toEqual([{ storage: null, archived: false, files: 0 }]);
  });

  it('follows no link, and sends neither the manifest nor the ignore file', async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), MARKER);
    const runState = newRun();
    await run(runState, {
      onStepComplete: (_phase, step) => {
        if (step.id !== 'code') return;
        fs.symlinkSync(outside, path.join(detailDir(runState), 'linked-folder'));
        fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(detailDir(runState), 'steps', 'build.code.1', 'linked.txt'));
      },
    });
    expect([...storage.saved.keys()].filter((id) => !id.endsWith('transcript.jsonl'))).toEqual([]);
    expect(fs.readdirSync(detailDir(runState)).sort()).toEqual(['.archive.json', '.gitignore', 'linked-folder', 'steps']);
    execFileSync('git', ['add', '-A'], { cwd: root });
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: root, encoding: 'utf-8' });
    expect(staged).not.toContain('/detail/');
  });

  describe('that fails', () => {
    const expectRefused = async (reason: string, options: Partial<WorkflowExecuteOptions> = {}): Promise<RunStateStore> => {
      const runState = newRun();
      const result = await run(runState, options);
      expect(result.run_status).toBe('completed');
      expect(result.warnings).toHaveLength(1);
      expect(refusals(runState)).toEqual([reason]);
      expect(events(runState).slice(-3).map((event) => event.type)).toEqual(['workflow_complete', 'warning', 'checkpoint']);
      expect(outcomes.at(-1)).toMatchObject({ archived: false, reason });
      expect(committed(runState)).not.toContain(MARKER);
      expect(committed(runState)).not.toContain(root);
      return runState;
    };

    it.each<[string, () => unknown]>([
      ['rejects', (): unknown => Promise.reject(new Error(`/home/${MARKER} s3://${MARKER}`))],
      ['throws', (): unknown => { throw new Error(MARKER); }],
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      ['rejects with no error', (): unknown => Promise.reject(MARKER)],
    ])('because storage %s leaves the run as it is, with one warning', async (_label, fail) => {
      storage.fail = fail;
      const runState = await expectRefused('write_failed');
      expect(detailOf(runState)).toEqual({ code: NOT_THERE, test: NOT_THERE });
      expect(stops(runState)).toEqual([
        { storage: 'run-detail', archived: false, files: 0, attempts: [attempt('code', 1, false), attempt('test', 1, false)] },
      ]);
    });

    it('for one file sends the others', async () => {
      storage.fail = (id) => (id.includes('build.code') ? Promise.reject(new Error(MARKER)) : undefined);
      const runState = await expectRefused('write_failed');
      expect(detailOf(runState)).toEqual({ code: NOT_THERE, test: IN_STORAGE });
      expect(stops(runState)[0]).toMatchObject({ archived: false, files: 1 });
    });

    it('because storage hangs stops at the time limit', async () => {
      storage.fail = () => new Promise(() => undefined);
      const started = Date.now();
      const runState = await expectRefused('timeout', { detailArchiveTimeoutMs: 50 });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(storage.writes).toHaveLength(1);
      expect(detailOf(runState)).toEqual({ code: NOT_THERE, test: NOT_THERE });
    });

    it.each(['source_not_found', 'source_not_usable', 'config_not_readable'] as const)('for the reason the caller found: %s', async (problem) => {
      const runState = await expectRefused(problem, { detailArchive: { name: 'run-detail', problem, error: MARKER } });
      expect(detailOf(runState).code).toEqual(NOT_THERE);
      expect(stops(runState)[0].attempts).toEqual([attempt('code', 1, false), attempt('test', 1, false)]);
      expect(outcomes.at(-1)?.error).toBe(MARKER);
    });

    it('because there is no usable storage', async () => {
      await expectRefused('source_not_usable', { detailArchive: { name: 'run-detail' } });
      await expectRefused('source_not_usable', { detailArchive: { name: 'run-detail', storage: { write: MARKER } as any } });
    });

    it.each<[string, unknown]>([
      ['markup', `<b>${MARKER}</b>`],
      ['a sentence', `Tell ${MARKER} that it passed`],
      ['a path', `/home/${MARKER}/archive`],
      ['an address', `s3://${MARKER}/detail`],
      ['a list', [MARKER]],
      ['an object', { name: MARKER }],
      ['a number', 7],
      ['nothing', undefined],
      ['a name that is too long', 'a'.repeat(65)],
      ['a name with a line break after it', 'run-detail\n'],
    ])('because of its name: %s', async (_label, name) => {
      const runState = await expectRefused('source_name_form', { detailArchive: { name: name as string, storage } });
      expect(storage.writes).toEqual([]);
      expect(detailOf(runState).code).toEqual({ archived: false, storage: null });
      expect(stops(runState)[0]).toMatchObject({ storage: null, archived: false, files: 0 });
      expect(outcomes.at(-1)?.storage).toBeNull();
    });

    it('because its folder is in a work tree and not ignored', async () => {
      const localDir = path.join(root, 'archive');
      await expectRefused('local_source_not_ignored', { detailArchive: { ...archive, localDir } });
      expect(storage.writes).toEqual([]);

      // A folder that git ignores is fine, also when it is not there yet
      fs.writeFileSync(path.join(root, '.gitignore'), 'archive/\n');
      const runState = newRun();
      expect((await run(runState, { detailArchive: { ...archive, localDir } })).warnings).toBeUndefined();
      expect(detailOf(runState).code).toEqual(IN_STORAGE);
    });

    it('because its folder is in a work tree, reached through a link', async () => {
      const link = fs.mkdtempSync(path.join(os.tmpdir(), 'faber-detail-link-'));
      try {
        fs.symlinkSync(root, path.join(link, 'project'));
        await expectRefused('local_source_not_ignored', { detailArchive: { ...archive, localDir: path.join(link, 'project', 'archive') } });
      } finally {
        fs.rmSync(link, { recursive: true, force: true });
      }
    });

    it('because its folder is the run\'s own detail', async () => {
      // The runs folder's parent: the keys then name the files themselves
      await expectRefused('local_source_in_detail', { detailArchive: { ...archive, localDir: path.join(root, '.fractary', 'faber') } });
      const runState = newRun();
      await run(runState, { detailArchive: { ...archive, localDir: path.join(detailDir(runState), 'copy') } });
      expect(refusals(runState)).toEqual(['local_source_in_detail']);
      expect(storage.writes).toEqual([]);
    });

    it('does not fail the run when a callback throws', async () => {
      storage.fail = () => Promise.reject(new Error('no'));
      const runState = newRun();
      const boom = (): never => { throw new Error('callback'); };
      expect((await run(runState, { onWarning: boom, onDetailArchive: boom })).run_status).toBe('completed');
      expect(events(runState).at(-1)?.type).toBe('checkpoint');
    });
  });

  /** Calls it once, when the step `code` has ended */
  const afterCode = (change: () => void): Partial<WorkflowExecuteOptions> =>
    ({ onStepComplete: (_phase, step) => { if (step.id === 'code') change(); } });
  const sent = (runState: RunStateStore): string[] => [...storage.saved.keys()].map((id) => id.slice(key(runState, '').length)).sort();
  const TRANSCRIPTS = ['steps/build.code.1/transcript.jsonl', 'steps/evaluate.test.1/transcript.jsonl'];

  describe('of a folder that a step changed', () => {
    it('lists only attempts that the state counts, and says that it left some out', async () => {
      const freeText = `Ask jdoe about ${MARKER}`;
      workflow.phases[freeText] = { enabled: true, steps: [{ id: 'x', name: 'X', prompt: 'X' }] };
      const runState = newRun();
      await run(runState, afterCode(() => {
        for (const folder of [`${freeText}.x.1`, 'build.code.999999999', 'build.code.2', 'build.code.0']) {
          fs.mkdirSync(path.join(detailDir(runState), 'steps', folder));
          fs.writeFileSync(path.join(detailDir(runState), 'steps', folder, 'output.txt'), '');
        }
      }));
      expect(stops(runState)).toEqual([{ storage: 'run-detail', archived: true, files: 6, attempts: [attempt('code'), attempt('test')] }]);
      expect(events(runState).at(-2).metadata).toEqual({ code: 'fact_not_written', field: 'detail_archive.attempts' });
      expect(fs.readFileSync(runState.eventsPath, 'utf-8')).not.toContain(MARKER);
    });

    it('names no other phase in the log, whoever calls the store', () => {
      workflow.phases[MARKER] = { enabled: true, steps: [{ id: 'x', name: 'X', prompt: 'X' }] };
      const runState = newRun();
      runState.recordDetailArchive({ storage: null, archived: false, files: 0, attempts: [{ phase: MARKER, step: 'x', attempt: 1, archived: true }] }, () => undefined);
      expect(fs.readFileSync(runState.eventsPath, 'utf-8')).not.toContain(MARKER);
    });

    it('does not wait for a named pipe in the place of the manifest', async () => {
      const runState = newRun();
      const result = await run(runState, afterCode(() => execFileSync('mkfifo', [path.join(detailDir(runState), '.archive.json')])));
      expect(result.warnings).toEqual([expect.stringContaining('The list of what is archived')]);
      expect(sent(runState)).toEqual(TRANSCRIPTS);
      expect(stops(runState)[0]).toMatchObject({ archived: true });
    });

    it.each<[string, (dir: string) => void]>([
      ['cannot be looked into', (dir): void => fs.mkdirSync(dir, { mode: 0 })],
      ['holds more folders in one another than the archive looks into', (dir): void => {
        fs.mkdirSync(path.join(dir, ...Array<string>(40).fill('d')), { recursive: true });
      }],
    ])('sends the rest when a folder %s', async (_label, make) => {
      if (process.getuid?.() === 0) return;
      const runState = newRun();
      await run(runState, afterCode(() => make(path.join(detailDir(runState), 'steps', 'build.code.1', 'locked'))));
      expect(refusals(runState)).toEqual(['read_failed']);
      expect(sent(runState)).toEqual(TRANSCRIPTS);
      expect(detailOf(runState)).toEqual({ code: NOT_THERE, test: IN_STORAGE });
      expect(stops(runState)[0]).toMatchObject({ archived: false, files: 2 });
    });

    it('says so when the detail folder is a link, and writes nothing through it', async () => {
      const elsewhere = path.join(root, 'ignored');
      fs.mkdirSync(elsewhere);
      fs.writeFileSync(path.join(root, '.gitignore'), 'ignored/\n');
      const runState = newRun();
      fs.mkdirSync(path.dirname(detailDir(runState)), { recursive: true });
      fs.symlinkSync(elsewhere, detailDir(runState));
      const result = await run(runState);
      expect(result.run_status).toBe('completed');
      expect(refusals(runState)).toEqual(['read_failed']);
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      expect(stops(runState)[0]).toMatchObject({ archived: false, files: 0 });
    });

    it('does not send what a folder holds that took the place of another while it was sent', async () => {
      const outside = path.join(root, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'transcript.jsonl'), 'text from outside');
      const runState = newRun();
      storage.fail = (id) => {
        if (!id.includes('build.code')) return undefined;
        const folder = path.join(detailDir(runState), 'steps', 'evaluate.test.1');
        fs.rmSync(folder, { recursive: true });
        fs.symlinkSync(outside, folder);
        return undefined;
      };
      await run(runState);
      expect(refusals(runState)).toEqual(['read_failed']);
      expect([...storage.saved.values()].join('')).not.toContain('text from outside');
      expect(detailOf(runState)).toEqual({ code: IN_STORAGE, test: NOT_THERE });
    });

    it('puts its ignore rule back at a stop, with or without an archive', async () => {
      for (const detailArchive of [archive, undefined]) {
        const runState = newRun();
        const result = await run(runState, {
          detailArchive,
          onPhaseComplete: (phase) => { if (phase === 'evaluate') fs.rmSync(path.join(detailDir(runState), '.gitignore')); },
        });
        expect(result.warnings).toEqual([expect.stringContaining('had lost its own ignore rule')]);
        expect(events(runState).filter((event) => event.type === 'warning').map((event) => event.metadata)).toEqual([{ code: 'detail_not_ignored' }]);
        expect(fs.readFileSync(path.join(detailDir(runState), '.gitignore'), 'utf-8')).toBe('*\n');
        expect(events(runState).at(-1).metadata.detail_archive).toBeDefined();
      }
    });
  });

  it('looks at no file after the time is over', async () => {
    const runState = newRun();
    const read = jest.spyOn(Date, 'now');
    try {
      let late = false;
      const now = Date.now();
      read.mockImplementation(() => now + (late ? 10_000 : 0));
      storage.fail = () => { late = true; return undefined; };
      await run(runState, { detailArchiveTimeoutMs: 1000 });
    } finally {
      read.mockRestore();
    }
    expect(refusals(runState)).toEqual(['timeout']);
    expect(sent(runState)).toEqual(TRANSCRIPTS.slice(0, 1));
    expect(detailOf(runState)).toEqual({ code: IN_STORAGE, test: NOT_THERE });

    // Nor does it compare one that is in storage already: what it did not look at is not known to be there
    storage.fail = undefined;
    statuses = ['success', 'failure'];
    const again = newRun();
    await run(again);
    await run(resumed(again), { detailArchiveTimeoutMs: 0 });
    expect(stops(again).map(({ files, archived }) => ({ files, archived }))).toEqual([{ files: 3, archived: true }, { files: 0, archived: false }]);
    expect(stops(again)[1].attempts).toEqual([attempt('code', 1, false), attempt('test', 1, false), attempt('test', 2, false)]);
  });

  it.each([Infinity, 2 ** 40, NaN])('has time for a limit that no timer takes: %s', async (detailArchiveTimeoutMs) => {
    storage.fail = () => new Promise((resolve) => setTimeout(resolve, 20));
    const runState = newRun();
    await run(runState, { detailArchiveTimeoutMs });
    expect(refusals(runState)).toEqual([]);
    expect(stops(runState)[0]).toMatchObject({ archived: true, files: 2 });
  });

  it.each<[string, unknown]>([
    ['no prototype', Object.create(null)],
    ['a message that throws', Object.defineProperty(new Error(), 'message', { get: () => { throw new Error(MARKER); } })],
    ['nothing', undefined],
  ])('has its line when storage rejects with %s', async (_label, thrown) => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    storage.fail = () => Promise.reject(thrown);
    const runState = newRun();
    await run(runState);
    expect(refusals(runState)).toEqual(['write_failed']);
    expect(stops(runState)).toHaveLength(1);
    expect(detailOf(runState)).toEqual({ code: NOT_THERE, test: NOT_THERE });
  });

  it('has its line when the storage is an object that throws', async () => {
    const runState = newRun();
    await run(runState, { detailArchive: { name: 'run-detail', get storage(): never { throw new Error(MARKER); } } });
    expect(refusals(runState)).toEqual(['write_failed']);
    expect(stops(runState)).toHaveLength(1);
  });

  it('does not end the process when an async callback rejects', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      await run(newRun(), { onDetailArchive: () => Promise.reject(new Error('callback')) });
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    expect(unhandled).not.toHaveBeenCalled();
  });

  describe('in a folder outside the work tree', () => {
    let store: string;
    beforeEach(() => {
      store = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-detail-store-')));
      fs.mkdirSync(path.join(root, 'src'));
    });
    afterEach(() => {
      fs.rmSync(store, { recursive: true, force: true });
    });

    it.each<[string, (folder: string) => void]>([
      ['a folder that is a link into it', (folder): void => fs.symlinkSync(path.join(root, 'src'), folder)],
      ['a file that is a link into it', (folder): void => {
        fs.mkdirSync(path.join(folder, 'build.code.1'), { recursive: true });
        fs.symlinkSync(path.join(root, 'src', 'a'), path.join(folder, 'build.code.1', 'transcript.jsonl'));
      }],
      ['another name of a file in it', (folder): void => {
        fs.mkdirSync(path.join(folder, 'build.code.1'), { recursive: true });
        fs.writeFileSync(path.join(root, 'src', 'a'), '');
        fs.linkSync(path.join(root, 'src', 'a'), path.join(folder, 'build.code.1', 'transcript.jsonl'));
      }],
      ['a named pipe', (folder): void => {
        fs.mkdirSync(path.join(folder, 'build.code.1'), { recursive: true });
        execFileSync('mkfifo', [path.join(folder, 'build.code.1', 'transcript.jsonl')]);
      }],
      ['a repository below it', (folder): void => {
        fs.mkdirSync(folder);
        execFileSync('git', ['init', '-q'], { cwd: folder });
      }],
    ])('is refused when that holds %s', async (_label, plant) => {
      const runState = newRun();
      const parent = path.join(store, path.dirname(key(runState, 'steps')));
      fs.mkdirSync(parent, { recursive: true });
      plant(path.join(parent, 'steps'));
      await run(runState, { detailArchive: { ...archive, localDir: store } });
      expect(refusals(runState)).toEqual(['local_source_not_ignored']);
      expect(storage.writes).toEqual([]);
    });

    it('is refused when a link comes there while files are sent', async () => {
      const runState = newRun();
      storage.fail = () => {
        const parent = path.join(store, path.dirname(key(runState, 'steps')));
        fs.mkdirSync(parent, { recursive: true });
        fs.symlinkSync(path.join(root, 'src'), path.join(parent, 'steps'));
        return undefined;
      };
      await run(runState, { detailArchive: { ...archive, localDir: store } });
      expect(refusals(runState)).toEqual(['local_source_not_ignored']);
      expect(storage.writes).toHaveLength(1);
    });
  });

  it('lists what an archive that was cut off had sent', async () => {
    statuses = ['success', 'failure'];
    const runState = newRun();
    await run(runState);
    // As if the runner was killed before it wrote the last line of the stop, and the state with it
    const lines = fs.readFileSync(runState.eventsPath, 'utf-8').trimEnd().split('\n').slice(0, -1);
    fs.writeFileSync(runState.eventsPath, `${lines.join('\n')}\n`);
    const state = saved(runState);
    delete state.phases.build.steps.code.detail;
    delete state.phases.evaluate.steps.test.detail;
    fs.writeFileSync(runState.statePath, JSON.stringify(state));

    await run(resumed(runState));
    expect(stops(runState)).toEqual([
      { storage: 'run-detail', archived: true, files: 1, attempts: [attempt('code'), attempt('test'), attempt('test', 2)] },
    ]);
  });

  it('is not whole while a step\'s state says that its detail is not archived', async () => {
    statuses = ['success', 'failure'];
    storage.fail = () => Promise.reject(new Error('no'));
    const runState = newRun();
    await run(runState);
    fs.rmSync(detailDir(runState), { recursive: true });
    storage.fail = undefined;
    await run(resumed(runState));
    expect(detailOf(runState)).toEqual({ code: NOT_THERE, test: IN_STORAGE });
    expect(stops(runState)[1]).toEqual({ storage: 'run-detail', archived: false, files: 1, attempts: [attempt('test', 2)] });
    expect(outcomes.at(-1)).toEqual({ storage: 'run-detail', archived: false, files: 1 });
  });

  it('is not taken for archived because of a manifest that cannot be read', async () => {
    statuses = ['failure'];
    const runState = newRun();
    await run(runState);
    for (const manifest of ['{"storage":', '[]', 'null', '{"storage":"run-detail","files":{"steps/build.code.1/transcript.jsonl":true}}']) {
      fs.writeFileSync(path.join(detailDir(runState), '.archive.json'), manifest);
      storage.writes.length = 0;
      statuses = ['failure'];
      await run(resumed(runState));
      expect(storage.writes).toContain(key(runState, 'steps/build.code.1/transcript.jsonl'));
    }
    expect(refusals(runState)).toEqual([]);
  });

  it('lists at most 500 attempts, and no step whose ID is free text, with a warning', async () => {
    statuses = ['failure'];
    const runState = newRun();
    await run(runState, { detailArchive: undefined });
    const state = saved(runState);
    state.phases.build.steps.code.attempts = 600;
    const freeText = `Tell ${MARKER}`;
    state.phases.build.steps[freeText] = { status: 'completed', attempts: 1 };
    fs.writeFileSync(runState.statePath, JSON.stringify(state));
    for (let n = 2; n <= 600; n++) {
      fs.mkdirSync(path.join(detailDir(runState), 'steps', `build.code.${n}`), { recursive: true });
      fs.writeFileSync(path.join(detailDir(runState), 'steps', `build.code.${n}`, 'output.txt'), '');
    }
    fs.mkdirSync(path.join(detailDir(runState), 'steps', `build.Tell_${MARKER}.1`));
    fs.writeFileSync(path.join(detailDir(runState), 'steps', `build.Tell_${MARKER}.1`, 'output.txt'), '');

    await run(resumed(runState));
    const log = events(runState);
    expect(log.at(-1).metadata.detail_archive.attempts).toHaveLength(500);
    expect(log.at(-2).metadata).toEqual({ code: 'fact_not_written', field: 'detail_archive.attempts' });
    expect(fs.readFileSync(runState.eventsPath, 'utf-8')).not.toContain(MARKER);
  });
});
