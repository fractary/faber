/**
 * @fractary/faber - Run Restore Tests
 *
 * A run whose record is not in this working tree, or is older than its last save, gets
 * the record back from the run's ref, and goes on. Two clones of one bare repository in
 * the test's own folder stand for two machines: no network is used. The CLI's tests
 * (run-restore.esm.test.ts) have the command and the schemas.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn, spawnSync } from 'child_process';
import { jest } from '@jest/globals';
import { WorkflowExecutor } from '../workflow-executor.js';
import type { WorkflowExecuteOptions, WorkflowExecuteResult } from '../workflow-executor.js';
import { ExecutorRegistry } from '../registry.js';
import type { Executor, ExecutorResult } from '../types.js';
import { RunStateStore } from '../../state/run-state.js';
import { fetchRuns } from '../../state/run-fetch.js';
import { restoreRun } from '../../state/run-restore.js';
import type { RunRestoreOptions, RunRestoreOutcome } from '../../state/run-restore.js';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */

const PLAN = 'acme-widgets-7';
const RUNS = path.join('.fractary', 'faber', 'runs');
const STEPS = ['one', 'two', 'three', 'four'];

describe('the record of a run from its last save', () => {
  let savedEnv: NodeJS.ProcessEnv;
  let dir: string;
  let remote: string;
  let here: string;
  let runId: string;
  /** The steps whose session fails */
  let failing: string[];
  let ran: string[];

  const agent: Executor = {
    provider: 'claude-agent',
    validate: () => Promise.resolve({ valid: true }),
    execute: (_prompt, context): Promise<ExecutorResult> => {
      const step = context.stepId ?? '';
      ran.push(step);
      const status = failing.includes(step) ? 'failure' : 'success';
      context.onSessionMessage?.({ type: 'assistant', text: step });
      return Promise.resolve({ output: JSON.stringify({ status, message: 'm' }), status: 'success', metadata: { provider: 'fake', duration_ms: 5 } });
    },
  };
  const disabled = { enabled: false, steps: [] };
  const workflow: any = {
    phases: {
      frame: disabled, architect: disabled, evaluate: disabled, release: disabled,
      build: { enabled: true, steps: STEPS.map((id) => ({ id, name: id, prompt: 'Do it' })) },
    },
  };

  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const as = ['-c', 'user.name=x', '-c', 'user.email=x@acme.invalid'];
  const commit = (cwd: string, message: string): string => {
    git(cwd, ...as, 'commit', '-q', '--allow-empty', '-m', message);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const folder = (root = here): string => path.join(root, RUNS, PLAN);
  const suffix = (): string => runId.split('-run-')[1];
  const refName = (): string => `refs/faber/runs/${runId}`;
  const tip = (root = here): string => spawnSync('git', ['rev-parse', '-q', '--verify', refName()], { cwd: root, encoding: 'utf-8' }).stdout.trim();
  const names = (): string[] => ['plan.json', `state-${suffix()}.json`, `${suffix()}/events.jsonl`];
  const inSave = (root = here): string[] => names().map((name) => execFileSync('git', ['show', `${tip(root)}:${name}`], { cwd: root, encoding: 'utf-8' }));
  const onDisk = (root = here): Array<string | null> => names().map((name) => {
    const file = path.join(folder(root), name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null;
  });
  const events = (root = here): any[] => (onDisk(root)[2] ?? '').trimEnd().split('\n').map((line) => JSON.parse(line));
  const stateHere = (root = here): any => JSON.parse(onDisk(root)[1] ?? '');
  const write = (i: number, content: string, root = here): void => fs.writeFileSync(path.join(folder(root), names()[i]), content);

  /** Every file and every ref, to show that nothing changed */
  const everything = (root = here): unknown[] => {
    const files = fs.readdirSync(root, { recursive: true, withFileTypes: true });
    const at = (entry: any): string => path.join(entry.parentPath ?? entry.path, entry.name);
    return [
      ...files.filter((entry) => !path.relative(root, at(entry)).startsWith('.git')).map((entry) => [at(entry), entry.isFile() ? fs.readFileSync(at(entry), 'utf-8') : '']),
      git(root, 'for-each-ref'), git(root, 'rev-parse', 'HEAD'), fs.existsSync(remote) && git(remote, 'for-each-ref'),
    ];
  };

  const execute = (root = here, options: Partial<WorkflowExecuteOptions> = {}): Promise<WorkflowExecuteResult> => {
    const registry = new ExecutorRegistry();
    registry.register('claude-agent', () => agent);
    ran = [];
    return new WorkflowExecutor(registry).execute(workflow, {
      workId: '7', workingDirectory: root, runState: RunStateStore.load(folder(root), runId), save: 'local', ...options,
    });
  };
  const restore = (root = here, options: Partial<RunRestoreOptions> = {}): Promise<RunRestoreOutcome> =>
    restoreRun({ runId, planDir: folder(root), workingDirectory: root, mode: 'local', ...options });
  const aliveFolder = (root: string): string => path.join(root, '.git', 'faber', 'runs');
  /** A restore that is refused, and changes nothing */
  async function refused(reason: string, options: Partial<RunRestoreOptions> = {}, root = here): Promise<string> {
    const before = everything(root);
    const error = await restore(root, options).then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toMatchObject({ name: 'RunNotStartedError', reason });
    expect(everything(root)).toEqual(before);
    // Nor is this process left as one that works on the run
    const left = fs.existsSync(aliveFolder(root)) ? fs.readdirSync(aliveFolder(root)) : [];
    expect(left.filter((name) => !name.endsWith('.alive') || JSON.parse(fs.readFileSync(path.join(aliveFolder(root), name), 'utf-8')).pid === process.pid)).toEqual([]);
    return (error as Error).message;
  }
  /** A run that failed in its fourth step */
  async function stopped(root = here, options: Partial<WorkflowExecuteOptions> = {}): Promise<void> {
    fs.mkdirSync(folder(root), { recursive: true });
    fs.writeFileSync(path.join(folder(root), 'plan.json'), `${JSON.stringify({ id: PLAN, workflow: { id: 'default', ...workflow } })}\n`);
    runId = RunStateStore.create(folder(root), { planId: PLAN, workId: '7', workflowId: 'default', phases: workflow.phases }).runId;
    failing = ['four'];
    expect(await execute(root, options)).toMatchObject({ run_status: 'failed' });
    failing = [];
  }
  const clone = (name: string): string => {
    const root = path.join(dir, name);
    git(dir, 'clone', '-q', `file://${remote}`, root);
    return root;
  };
  const removeRecord = (root = here): void => fs.rmSync(path.join(root, RUNS), { recursive: true });
  const blob = (input: string, root = here): string => execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input, encoding: 'utf-8' }).trim();
  const tree = (input: string, root = here): string => execFileSync('git', ['mktree', '--missing'], { cwd: root, input, encoding: 'utf-8' }).trim();
  /** The state here, with other steps */
  const withSteps = (steps: Record<string, unknown>, more: Record<string, unknown> = {}): string => {
    const state = stateHere();
    Object.assign(state.phases.build.steps, steps);
    return JSON.stringify({ ...state, ...more });
  };
  /** The state and the log of the save that was made once so many steps were completed */
  const earlier = (completed = 2): string[] => {
    const saves = git(here, 'rev-list', '--first-parent', refName()).split('\n').map((save) => [1, 2].map((i) =>
      spawnSync('git', ['show', `${save}:${names()[i]}`], { cwd: here, encoding: 'utf-8' }).stdout));
    return saves.find(([state]) => state !== '' && JSON.parse(state).steps_completed.length === completed) ?? [];
  };
  /** The state of an earlier save: it lacks completed steps, and its clock is behind */
  const older = (): string => earlier()[0];
  /** One that no save has, as after a change by hand */
  const olderByHand = (): string => JSON.stringify({ ...JSON.parse(older()), own: 1 });
  /** The state from after the fourth step was run again. Its clock is behind */
  const newer = (): string => withSteps({ four: { status: 'completed', attempts: 2, result: 'success' } }, { updated_at: '2020-01-01T00:00:00.000Z' });
  const line = (type: string, step: string): string =>
    `${JSON.stringify({ event_id: 99, type, phase: 'build', step, ...(type === 'step_complete' && { status: 'completed' }) })}\n`;
  /** Put a save with another state in the place of the run's last one. Other entries of its tree are given as git lists them */
  function changeSave(change: (saved: any) => unknown, root = here, leave: string[] = [], other: Partial<Record<'plan' | 'state' | 'log' | 'folder', string>> = {}): void {
    const [plan, saved, log] = inSave(root);
    const entries = {
      plan: other.plan ?? `100644 blob ${blob(plan, root)}`,
      state: other.state ?? `100644 blob ${blob(JSON.stringify(change(JSON.parse(saved))), root)}`,
      log: other.folder ?? `040000 tree ${tree(`${other.log ?? `100644 blob ${blob(log, root)}`}\tevents.jsonl\n`, root)}`,
    };
    const at = { plan: 'plan.json', state: `state-${suffix()}.json`, log: suffix() };
    const all = (['plan', 'state', 'log'] as const).filter((name) => !leave.includes(name)).map((name) => `${entries[name]}\t${at[name]}\n`).join('');
    git(root, 'update-ref', refName(), git(root, ...as, 'commit-tree', tree(all, root), '-p', tip(root), '-m', 'x'));
  }

  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-run-restore-')));
    remote = path.join(dir, 'remote.git');
    here = path.join(dir, 'here');
    git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    git(dir, 'init', '-q', '-b', 'main', here);
    git(here, 'remote', 'add', 'origin', remote);
    commit(here, 'first');
    git(here, 'push', '-q', 'origin', 'main');
    failing = [];
    ran = [];
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  describe('that is not here', () => {
    it('is written from a ref that was fetched, byte for byte, and the run goes on at the next step', async () => {
      await stopped(here, { save: 'push' });
      const other = clone('other');
      await fetchRuns(other, [runId]);
      const before = [git(other, 'for-each-ref'), git(other, 'rev-parse', 'HEAD'), git(other, 'ls-files', '-s')];
      const last = tip(other);
      expect(await restore(other, { mode: 'push' })).toEqual({ restored: 'missing', unsaved: 0 });
      expect(onDisk(other)).toEqual(inSave(here));
      expect([git(other, 'for-each-ref'), git(other, 'rev-parse', 'HEAD'), git(other, 'ls-files', '-s')]).toEqual(before);
      expect(fs.readdirSync(folder(other)).sort()).toEqual(names().map((name) => name.split('/')[0]).sort());
      expect(fs.readdirSync(path.join(folder(other), suffix()))).toEqual(['events.jsonl']);

      const earlier = stateHere(other).phases.build.steps;
      expect(await execute(other, { save: 'push' })).toMatchObject({ run_status: 'completed', steps_already_completed: 3 });
      expect(ran).toEqual(['four']);
      expect(events(other).map((event) => event.event_id)).toEqual(events(other).map((_event, i) => i + 1));
      // The saves go on from the one that was restored
      expect(git(other, 'rev-list', refName()).split('\n')).toContain(last);
      expect(tip(remote)).toBe(tip(other));
      // The detail of the first steps was never on the code host, and the record says of them what it said
      const { steps } = stateHere(other).phases.build;
      for (const step of ['one', 'two', 'three']) expect(steps[step]).toEqual(earlier[step]);
      expect(fs.readdirSync(path.join(folder(other), suffix(), 'detail', 'steps'))).toEqual(['build.four.2']);

      // The first machine is behind now: it is refused, and goes on once it has the saves
      await expect(execute(here, { save: 'push' })).rejects.toMatchObject({ reason: 'remote_ahead', message: expect.stringContaining(`\`fractary-faber runs fetch ${runId}\``) });
      expect(await fetchRuns(here)).toEqual([{ run_id: runId, status: 'moved' }]);
      // Its record is the save that the other machine went on from
      expect(await restore(here, { mode: 'push' })).toEqual({ restored: 'behind', unsaved: 0 });
      expect(onDisk(here)).toEqual(onDisk(other));
    });

    it('leaves a plan that is the same, also with other line breaks, and refuses one that differs', async () => {
      await stopped();
      const plan = onDisk()[0] ?? '';
      for (const same of [plan, plan.replace(/\n/g, '\r\n')]) {
        removeRecord();
        fs.mkdirSync(folder(), { recursive: true });
        write(0, same);
        const { mtimeMs } = fs.statSync(path.join(folder(), 'plan.json'));
        expect(await restore()).toMatchObject({ restored: 'missing' });
        expect(onDisk()).toEqual([same, ...inSave().slice(1)]);
        expect(fs.statSync(path.join(folder(), 'plan.json')).mtimeMs).toBe(mtimeMs);
      }
      removeRecord();
      fs.mkdirSync(folder(), { recursive: true });
      write(0, '{"id":"other"}');
      for (const replace of [false, true]) expect(await refused('plan_differs', { replace })).toContain('plan.json');
    });

    it('is not fetched: without a ref here the command to fetch it is named', async () => {
      await stopped(here, { save: 'push' });
      const other = clone('other');
      git(other, 'config', 'remote.origin.uploadpack', `echo x > '${dir}/asked'; git-upload-pack`);
      for (const replace of [false, true]) expect(await refused('no_record', { replace, mode: 'required' }, other)).toContain(`\`fractary-faber runs fetch ${runId}\``);
      expect(fs.existsSync(path.join(dir, 'asked'))).toBe(false);
      fs.mkdirSync(path.join(dir, 'none'));
      const error = await restore(path.join(dir, 'none')).then(() => undefined, (thrown: unknown) => thrown);
      expect(error).toMatchObject({ reason: 'no_record' });
    });

    it('is refused when the work is not here, and when the checkout does not contain it', async () => {
      git(here, 'checkout', '-q', '-b', 'feature/7');
      const work = commit(here, 'work that no branch on the code host has');
      await stopped(here, { save: 'push' });
      const other = clone('other');
      await fetchRuns(other);
      expect(await refused('work_not_here', {}, other)).toContain(work);
      git(other, 'checkout', '-q', '-b', 'feature/7', work);
      commit(other, 'one more on top');
      expect(await restore(other)).toMatchObject({ restored: 'missing' });

      removeRecord();
      changeSave((saved) => ({ ...saved, work: { commit: 'ab'.repeat(20), unsaved: 0 } }));
      expect(await refused('work_not_here')).toContain('ab'.repeat(20));
      changeSave((saved) => ({ ...saved, work: { commit: '--all', unsaved: 0 } }));
      await refused('save_not_usable');
    });

    it('needs no commit when the save names none, and says how much of the work is in none', async () => {
      await stopped();
      removeRecord();
      changeSave((saved) => ({ ...saved, work: { commit: null, unsaved: 3 } }));
      expect(await restore()).toEqual({ restored: 'missing', unsaved: 3 });
      removeRecord();
      changeSave(({ work: _work, ...saved }) => saved);
      expect(await restore()).toEqual({ restored: 'missing', unsaved: 0 });
    });

    it('is refused from a save that is not one of this run, or lacks a part', async () => {
      await stopped();
      removeRecord();
      const last = tip();
      changeSave((saved) => ({ ...saved, run_id: 'acme-widgets-8-run-2030-03-07T10-00-00Z' }));
      await refused('save_not_usable');
      for (const part of ['plan', 'state']) {
        git(here, 'update-ref', refName(), last);
        changeSave((saved) => saved, here, [part]);
        await refused('save_not_usable');
      }
      fs.writeFileSync(path.join(here, '.git', refName()), 'ref: refs/heads/main\n');
      expect(await refused('save_not_usable')).toContain('Delete it');
    });

    it.each<[string, () => Parameters<typeof changeSave>]>([
      ['whose state is a link', (): any => [(saved: any): unknown => saved, here, [], { state: `120000 blob ${blob(inSave()[1])}` }]],
      ['whose plan is a link', (): any => [(saved: any): unknown => saved, here, [], { plan: `120000 blob ${blob(inSave()[0])}` }]],
      ['whose log is a link', (): any => [(saved: any): unknown => saved, here, [], { log: `120000 blob ${blob(inSave()[2])}` }]],
      ['whose state is a submodule', (): any => [(saved: any): unknown => saved, here, [], { state: `160000 commit ${tip()}` }]],
      ['whose log folder is a submodule', (): any => [(saved: any): unknown => saved, here, [], { folder: `160000 commit ${tip()}` }]],
      ['whose log folder is a file', (): any => [(saved: any): unknown => saved, here, [], { folder: `100644 blob ${blob('x')}` }]],
      ...(['not json', 'null', '[]', '{}', `{"id":"${PLAN}"}`, `{"id":"${PLAN}","workflow":{"phases":[]}}`, `{"id":"${PLAN}","workflow":{"phases":{"build":{"enabled":true}}}}`,
        JSON.stringify({ id: 'acme-widgets-8', workflow })]).map((plan): [string, () => any] =>
        [`whose plan is ${plan.slice(0, 60)}`, (): any => [(saved: any): unknown => saved, here, [], { plan: `100644 blob ${blob(plan)}` }]]),
      ...([{}, { id: 'four' }, { id: 4, prompt: 'x' }, { id: 'four', prompt: ['x'] }, { id: 'Four', prompt: 'x' }, null]).map((step): [string, () => any] =>
        [`whose plan has the step ${JSON.stringify(step)}`, (): any => {
          const plan = { id: PLAN, workflow: { id: 'default', phases: { ...workflow.phases, build: { enabled: true, steps: [...workflow.phases.build.steps.slice(0, 3), step] } } } };
          return [(saved: any): unknown => saved, here, [], { plan: `100644 blob ${blob(JSON.stringify(plan))}` }];
        }]),
      ['whose plan has free text for the ID of its workflow', (): any =>
        [(saved: any): unknown => saved, here, [], { plan: `100644 blob ${blob(JSON.stringify({ id: PLAN, workflow: { ...workflow, id: 'Some text' } }))}` }]],
      ['whose state has a step with an unknown status', (): any => [(saved: any): unknown => {
        saved.phases.build.steps.one.status = 'done';
        return saved;
      }]],
      ['whose state has a step without a status', (): any => [(saved: any): unknown => {
        delete saved.phases.build.steps.one.status;
        return saved;
      }]],
      ['whose state lacks a phase that the plan runs', (): any => [(saved: any): unknown => {
        delete saved.phases.build;
        return saved;
      }]],
      ['whose state is of another plan', (): any => [(saved: any): unknown => ({ ...saved, plan_id: 'acme-widgets-8' })]],
      ['whose state has a run ID and phases only', (): any => [({ run_id, phases }: any): unknown => ({ run_id, phases })]],
      ['whose state has no list of completed steps', (): any => [(saved: any): unknown => ({ ...saved, steps_completed: undefined })]],
      ['whose state has an unknown status', (): any => [(saved: any): unknown => ({ ...saved, status: 'x' })]],
      ['whose state has a list of phases', (): any => [(saved: any): unknown => ({ ...saved, phases: [] })]],
      ['whose state has a phase without steps', (): any => [(saved: any): unknown => ({ ...saved, phases: { ...saved.phases, build: { status: 'failed', steps: null } } })]],
    ])('is refused before anything is written from a save %s', async (_label, other) => {
      await stopped();
      removeRecord();
      changeSave(...other());
      for (const options of [{}, { replace: true }, { dryRun: true }]) await refused('save_not_usable', options);
    });

    it('is refused when its caller does not want to go on from that state', async () => {
      await stopped();
      removeRecord();
      const before = everything();
      await expect(restore(here, { check: (saved) => { throw new Error(`not ${saved.status}`); } })).rejects.toThrow('not failed');
      expect(everything()).toEqual(before);
    });

    it('is refused while a runner works on the run, and when the remote has a newer save', async () => {
      await stopped(here, { save: 'push' });
      removeRecord();
      const runner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      const alive = path.join(here, '.git', 'faber', 'runs', `${runId}.alive`);
      try {
        fs.writeFileSync(alive, JSON.stringify({ host: os.hostname(), pid: runner.pid }));
        expect(await refused('runner_alive')).toContain(String(runner.pid));
      } finally {
        const gone = new Promise((resolve) => runner.once('exit', resolve));
        runner.kill('SIGKILL');
        await gone;
      }
      const last = tip();
      changeSave((saved) => saved);
      git(here, 'push', '-q', 'origin', `${refName()}:${refName()}`);
      git(here, 'update-ref', refName(), last);
      for (const mode of ['push', 'required'] as const) expect(await refused('remote_ahead', { mode })).toContain('runs fetch');
      expect(await restore()).toMatchObject({ restored: 'missing' });
    });

    it('can be looked at without writing it', async () => {
      await stopped();
      const plan = onDisk()[0];
      removeRecord();
      const before = everything();
      expect(await restore(here, { dryRun: true })).toEqual({ restored: 'missing', unsaved: 0, plan });
      expect(everything()).toEqual(before);
    });

    it('goes through no link, and leaves nothing behind when it cannot be written', async () => {
      await stopped();
      removeRecord();
      fs.mkdirSync(path.join(dir, 'outside'));
      fs.mkdirSync(folder(), { recursive: true });
      fs.symlinkSync(path.join(dir, 'outside'), path.join(folder(), suffix()));
      await refused('not_written');
      expect(fs.readdirSync(path.join(dir, 'outside'))).toEqual([]);
      removeRecord();
      fs.mkdirSync(path.join(here, RUNS), { recursive: true });
      fs.symlinkSync(path.join(dir, 'outside'), folder());
      for (const replace of [false, true]) await refused('not_written', { replace });
      expect(fs.readdirSync(path.join(dir, 'outside'))).toEqual([]);
      removeRecord();
      fs.writeFileSync(path.join(here, '.fractary', 'faber', 'runs'), 'a file');
      await refused('not_written');
    });

    it('is not written beside one that another worktree has, unless the folder was asked for', async () => {
      const linked = path.join(dir, 'linked tree');
      git(here, 'worktree', 'add', '-q', '-b', 'feature/7', linked);
      await stopped(linked);
      for (const options of [{}, { replace: true }, { dryRun: true }]) {
        const message = await refused('record_elsewhere', { checkWorktrees: true, ...options });
        expect(message).toContain(linked);
        for (const root of [linked, here]) expect(message).toContain(path.join(folder(root), 'plan.json'));
      }
      // There, it is the one that is here
      expect(await restore(linked, { checkWorktrees: true })).toEqual({ unsaved: 0 });
      fs.rmSync(path.join(folder(linked), names()[1]));
      expect(await restore(linked, { checkWorktrees: true })).toMatchObject({ restored: 'missing' });
      expect(await restore(here)).toMatchObject({ restored: 'missing' });
    });

    it('is not written over an old copy either, when another worktree has the record too', async () => {
      const linked = path.join(dir, 'linked tree');
      git(here, 'worktree', 'add', '-q', '-b', 'feature/7', linked);
      await stopped(linked);
      fs.cpSync(folder(linked), folder(), { recursive: true });
      const old = [(): void => write(1, older()), (): void => write(2, 'other\n'), (): void => fs.rmSync(path.join(folder(), 'plan.json'))];
      for (const change of old) {
        for (const i of [0, 1, 2]) write(i, onDisk(linked)[i] ?? '');
        change();
        for (const options of [{ replace: true }, { replace: true, dryRun: true }]) {
          const message = await refused('record_elsewhere', { checkWorktrees: true, ...options });
          // Where it ran last is for the person to say
          for (const root of [linked, here]) expect(message).toContain(path.join(folder(root), 'plan.json'));
        }
        expect(await restore(here, { replace: true })).toMatchObject({ restored: expect.any(String) });
      }
    });

    it('is written when another worktree cannot be read', async () => {
      if (process.getuid?.() === 0) return;
      const closed = path.join(dir, 'closed');
      fs.mkdirSync(closed);
      git(here, 'worktree', 'add', '-q', '--detach', path.join(closed, 'linked'));
      await stopped();
      removeRecord();
      fs.chmodSync(closed, 0);
      try {
        expect(await restore(here, { checkWorktrees: true })).toMatchObject({ restored: 'missing' });
      } finally {
        fs.chmodSync(closed, 0o755);
      }
    });

    it('is written when only its plan is not here, and the rest stays', async () => {
      await stopped();
      const plan = path.join(folder(), 'plan.json');
      const [text, , log] = onDisk();
      for (const more of ['', '{"event_id":99}\n']) {
        write(2, `${log}${more}`);
        const before = onDisk().slice(1);
        for (const options of more ? [{}] : [{}, { replace: true }]) {
          fs.rmSync(plan);
          expect(await restore(here, { ...options, dryRun: true })).toEqual({ restored: 'plan', unsaved: 0, plan: text });
          expect(fs.existsSync(plan)).toBe(false);
          expect(await restore(here, options)).toEqual({ restored: 'plan', unsaved: 0 });
          expect(onDisk()).toEqual([text, ...before]);
        }
      }
      // What a record with its plan is refused for, it is refused for now
      fs.rmSync(plan);
      write(2, 'other\n');
      await refused('copy_differs');
      write(2, '');
      write(1, newer());
      expect(await refused('copy_behind')).toContain('build:four');
      write(1, JSON.stringify({ ...stateHere(), error_code: 'other_runner' }));
      await refused('copy_refused');
      git(here, 'update-ref', '-d', refName());
      await refused('no_record');
    });

    it('is as before when a write fails midway', async () => {
      await stopped();
      const [, , log] = onDisk();
      write(2, (log ?? '').split('\n').slice(0, 3).join('\n'));
      fs.rmSync(path.join(folder(), names()[1]));
      fs.rmSync(path.join(folder(), 'plan.json'));
      // A folder that nobody may write to takes no new file, and the log's folder can
      fs.chmodSync(folder(), 0o555);
      try {
        if (process.getuid?.() !== 0) await refused('not_written');
      } finally {
        fs.chmodSync(folder(), 0o755);
      }
    });
  });

  describe('that is here', () => {
    const shorter = (): void => write(2, (onDisk()[2] ?? '').split('\n').slice(0, -2).join('\n'));
    const gone = (): void => fs.rmSync(path.join(folder(), suffix()), { recursive: true });
    const logs: Record<string, () => void> = {
      same: (): void => undefined,
      'one of an earlier save': (): void => write(2, earlier()[1].replace(/\n/g, '\r\n')),
      'cut by hand': shorter,
      gone,
      longer: (): void => write(2, `${onDisk()[2]}${line('step_start', 'four')}{"cut`),
      'longer by a step that ended': (): void => write(2, `${onDisk()[2]}${line('step_complete', 'four')}`),
      other: (): void => write(2, (onDisk()[2] ?? '').replace('"started"', '"stARTed"')),
    };
    const later = '2999-01-01T00:00:00.000Z';
    const states: Record<string, () => void> = {
      'the last one': (): void => undefined,
      'one of an earlier save': (): void => write(1, older().replace(/\n/g, '\r\n')),
      'older, and in no save': (): void => write(1, olderByHand()),
      // The clock alone never decides, and steps alone do not either
      'without a step, and has a later clock': (): void => write(1, JSON.stringify({ ...JSON.parse(older()), updated_at: later })),
      'without a step, and has no clock': (): void => write(1, JSON.stringify({ ...JSON.parse(older()), updated_at: undefined })),
      'as far, and has an older clock': (): void => write(1, JSON.stringify({ ...stateHere(), updated_at: '2020-01-01T00:00:00.000Z' })),
      // A session completed the failed step, and started another one again. It counts no attempts
      "a session's": (): void => write(1, withSteps({ two: { status: 'in_progress' }, four: { status: 'completed' } }, { updated_at: new Date().toISOString(), writer: { name: 'session', version: '1' } })),
    };
    const isOld = (state: string): boolean => state === 'one of an earlier save' || state === 'older, and in no save';
    const isHeld = (state: string): boolean => state === 'one of an earlier save' || state === 'the last one';
    const table = Object.keys(logs).flatMap((log) => Object.keys(states).map((state): [string, string, string] => {
      if (log === 'other') return [log, state, 'copy_differs'];
      if (log === 'cut by hand') return [log, state, 'copy_behind'];
      if (log === 'gone' || log === 'one of an earlier save') return [log, state, isHeld(state) ? 'behind' : 'copy_behind'];
      if (!isOld(state)) return [log, state, 'goes on'];
      return [log, state, isHeld(state) && log !== 'longer by a step that ended' ? 'state' : 'copy_behind'];
    }));

    it.each(table)('with a log that is %s and a state that is %s: %s', async (log, state, what) => {
      await stopped();
      states[state]();
      logs[log]();
      const before = onDisk();
      const inLast = inSave();
      if (what === 'goes on') {
        for (const options of [{}, { replace: true }, { replace: true, dryRun: true }]) {
          expect(await restore(here, options)).toEqual({ unsaved: 0 });
          expect(onDisk()).toEqual(before);
        }
        // The start reads the record as the restore does. A state without a clock is no whole one
        if (state !== 'without a step, and has no clock') expect(await execute()).toMatchObject({ run_status: 'completed' });
        return;
      }
      // A caller that restores nothing is told so
      const reason = what === 'copy_differs' ? what : 'copy_behind';
      await expect(execute()).rejects.toMatchObject({ reason, message: expect.stringContaining('--restore') });
      expect(ran).toEqual([]);
      const isRestored = what === 'behind' || what === 'state';
      for (const dryRun of [true, false]) {
        // What the restore knows, it refuses itself
        if (isRestored) expect(await restore(here, { dryRun })).toMatchObject({ restored: what });
        else expect(await refused(reason, { dryRun })).toContain('--restore');
        expect(onDisk()).toEqual(dryRun || !isRestored ? before : [inLast[0], inLast[1], what === 'state' ? before[2] : inLast[2]]);
      }
      expect(fs.existsSync(path.join(folder(), suffix(), 'detail', 'replaced'))).toBe(false);

      // `--restore` takes the whole save, and keeps what it replaces
      for (const i of [1, 2]) {
        if (before[i] === null) fs.rmSync(path.join(folder(), names()[i]), { force: true });
        else write(i, before[i]);
      }
      expect(await restore(here, { replace: true, dryRun: true })).toMatchObject({ restored: 'replaced' });
      expect(onDisk()).toEqual(before);
      const outcome = await restore(here, { replace: true });
      expect(outcome).toMatchObject({ restored: 'replaced' });
      expect(onDisk()).toEqual(inLast);
      const replaced = [1, 2].filter((i) => before[i] !== null);
      expect(fs.readdirSync(outcome.kept ?? '').sort()).toEqual(replaced.map((i) => path.basename(names()[i])).sort());
      for (const i of replaced) expect(fs.readFileSync(path.join(outcome.kept ?? '', path.basename(names()[i])), 'utf-8')).toBe(before[i]);
      expect(await execute()).toMatchObject({ run_status: 'completed' });
      expect(ran).toEqual(['four']);
    });

    it.each<[string, (state: any) => void]>([
      ['an approval', (state): void => { state.phases.build.steps.four.approved_at = '2030-01-01T00:00:00.000Z'; }],
      ['a phase that completed', (state): void => { state.phases.build.status = 'completed'; }],
      ['one more attempt', (state): void => { state.phases.build.steps.four.attempts = 2; }],
      ['another time and text', (state): void => { Object.assign(state, { updated_at: later, error: 'x' }); }],
    ])('goes on when only the save has %s', async (_label, change) => {
      await stopped();
      changeSave((saved) => {
        change(saved);
        return { ...saved, updated_at: later };
      });
      expect(await restore()).toEqual({ unsaved: 0 });
    });

    it('is restored when git holds the old copy: a commit has the files as they are here', async () => {
      await stopped();
      const last = onDisk();
      for (const i of [1, 2]) write(i, [olderByHand(), `${earlier()[1].trimEnd().split('\n').slice(0, -1).join('\n')}\n`][i - 1]);
      const old = onDisk();
      git(here, 'add', '-A');
      // Staged is not committed
      await refused('copy_behind');
      commit(here, 'the old record');
      fs.appendFileSync(path.join(folder(), names()[1]), ' ');
      git(here, 'update-index', '--assume-unchanged', path.join(folder(), names()[1]));
      await refused('copy_behind');
      write(1, (old[1] ?? '').replace(/\n/g, '\r\n'));
      expect(await restore()).toEqual({ restored: 'behind', unsaved: 0 });
      expect(onDisk()).toEqual(last);
      expect(await execute()).toMatchObject({ run_status: 'completed' });
      expect(ran).toEqual(['four']);
    });

    it('names the steps that only it has as completed, and says them again when it is replaced', async () => {
      await stopped();
      const last = onDisk();
      const at = earlier();
      const all = git(here, 'rev-list', '--first-parent', refName()).split('\n');
      const save = all.find((each) => execFileSync('git', ['show', `${each}:${names()[1]}`], { cwd: here, encoding: 'utf-8' }) === at[0]) ?? '';
      // The saves since then were not written
      git(here, 'update-ref', refName(), save);
      for (const [name, change] of [
        ['older', (): void => write(1, earlier(1)[0])],
        ['gone', (): void => fs.rmSync(path.join(folder(), names()[1]))],
        ['damaged', (): void => write(1, '')],
        ['refused before', (): void => write(1, JSON.stringify({ ...stateHere(), error_code: 'other_runner' }))],
        ['there, and its log cut', shorter],
      ] as const) {
        for (const i of [1, 2]) write(i, last[i] ?? '');
        change();
        if (name === 'there, and its log cut') write(2, (earlier(1)[1].trimEnd().split('\n').slice(0, -1).join('\n')));
        const before = onDisk();
        const error = await restore().then(() => execute()).then(() => undefined, (thrown: unknown) => thrown as Error);
        expect([name, error?.message]).toEqual([name, expect.stringContaining('build:three')]);
        expect(error?.message).not.toMatch(/build:(one|two|four)/);
        expect(error?.message).toContain('--restore');
        expect(onDisk()).toEqual(before);
        expect(await restore(here, { replace: true, dryRun: true })).toMatchObject({ restored: 'replaced', again: ['build:three'] });
        expect(onDisk()).toEqual(before);
        expect(await restore(here, { replace: true })).toMatchObject({ restored: 'replaced', again: ['build:three'] });
        expect(onDisk().slice(1)).toEqual(at);
      }
      await execute();
      expect(ran).toEqual(['three', 'four']);
    });

    it('is not replaced by a save that is not complete when it is complete', async () => {
      await stopped();
      const last = tip();
      await execute();
      expect(stateHere().status).toBe('completed');
      git(here, 'update-ref', refName(), last);
      for (const replace of [false, true]) expect(await restore(here, { replace })).toEqual({ unsaved: 0 });
      for (const change of [shorter, logs.other]) {
        // Shorter than the log in the save, and not only than the one here
        if (change === shorter) write(2, earlier()[1]);
        change();
        for (const options of [{}, { replace: true }, { replace: true, dryRun: true }]) expect(await refused('record_complete', options)).toContain(refName());
      }
    });

    it('is refused before its start when it is complete and the last save went another way', async () => {
      await stopped();
      await execute();
      logs.other();
      expect(await refused('copy_differs')).toContain('--restore');
      expect(await restore(here, { replace: true })).toMatchObject({ restored: 'replaced' });
      expect(onDisk()).toEqual(inSave());
    });

    it('keeps the lines of its log that no save has, when its state alone is not here', async () => {
      await stopped();
      const [, saved, log] = onDisk();
      const longer = `${log}${line('step_start', 'four')}`;
      write(2, longer);
      fs.rmSync(path.join(folder(), names()[1]));
      expect(await restore()).toEqual({ restored: 'missing', unsaved: 0 });
      expect(onDisk().slice(1)).toEqual([saved, longer]);
    });

    it('stays when it is the last one, or goes on from it', async () => {
      await stopped();
      const all = [(): void => undefined, (): void => write(2, `${onDisk()[2]}{"event_id":99}\n`)];
      for (const change of all) {
        change();
        const before = everything();
        expect(await restore()).toEqual({ unsaved: 0 });
        expect(everything()).toEqual(before);
      }
      // Nothing to replace
      write(2, inSave()[2]);
      expect(await restore(here, { replace: true })).toEqual({ unsaved: 0 });
      git(here, 'update-ref', '-d', refName());
      expect(await restore()).toEqual({ unsaved: 0 });
      await refused('no_record', { replace: true });
    });

    it.each<[string, string, () => void]>([
      ['has another log', 'copy_differs', (): void => write(2, (onDisk()[2] ?? '').replace('"started"', '"stARTed"'))],
      ['was refused before', 'copy_refused', (): void => write(1, JSON.stringify({ ...stateHere(), error_code: 'other_runner' }))],
      ['lost its log and has a newer state', 'copy_behind', (): void => {
        fs.rmSync(path.join(folder(), names()[2]));
        write(1, newer());
      }],
    ])('and %s is replaced only when that is asked for, and then kept in the detail', async (_label, reason, change) => {
      await stopped();
      change();
      const before = onDisk();
      expect(await refused(reason)).toContain('--restore');
      await expect(execute()).rejects.toMatchObject({ reason, message: expect.stringContaining('--restore') });

      const replaced = path.join(folder(), suffix(), 'detail', 'replaced');
      const first = await restore(here, { replace: true });
      expect(first).toMatchObject({ restored: 'replaced', unsaved: 0, kept: path.join(replaced, '1') });
      expect(onDisk()).toEqual(inSave());
      const kept = (n: number): Array<string | null> => [`state-${suffix()}.json`, 'events.jsonl']
        .map((name) => path.join(replaced, String(n), name)).map((file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null));
      expect(kept(1)).toEqual(before.slice(1));
      expect(git(here, 'status', '--porcelain', '--untracked-files=all')).not.toContain('detail');

      change();
      expect(await restore(here, { replace: true })).toMatchObject({ kept: path.join(replaced, '2') });
      expect(kept(1)).toEqual(before.slice(1));
      expect(await execute()).toMatchObject({ run_status: 'completed' });
    });

    it('is replaced and kept also when only its log is left', async () => {
      await stopped();
      fs.rmSync(path.join(folder(), names()[1]));
      write(2, 'other\n');
      await refused('copy_differs');
      const outcome = await restore(here, { replace: true });
      expect(outcome).toMatchObject({ restored: 'replaced' });
      expect(onDisk()).toEqual(inSave());
      expect(fs.readdirSync(outcome.kept ?? '')).toEqual(['events.jsonl']);
      expect(fs.readFileSync(path.join(outcome.kept ?? '', 'events.jsonl'), 'utf-8')).toBe('other\n');
    });

    it.each(['{"cut', '', 'null', '[]', '{}'])('is refused when its state is %j, and is replaced and kept when that is asked for', async (state) => {
      await stopped();
      write(1, state);
      expect(await refused('record_not_readable')).toContain(`--resume ${runId} --restore`);
      expect(await restore(here, { replace: true })).toMatchObject({ restored: 'replaced', kept: expect.any(String) });
      expect(onDisk()).toEqual(inSave());
    });

    it.each<[string, (detail: string) => void]>([
      ['the detail folder is a file', (detail): void => {
        fs.rmSync(detail, { recursive: true });
        fs.writeFileSync(detail, 'a file');
      }],
      ['the detail folder is a link', (detail): void => {
        fs.rmSync(detail, { recursive: true });
        fs.symlinkSync(dir, detail);
      }],
      ['there is a file in the place of its folder', (detail): void => fs.writeFileSync(path.join(detail, 'replaced'), 'a file')],
    ])('is not replaced when it cannot be kept, because %s', async (_label, change) => {
      await stopped();
      write(2, 'other\n');
      change(path.join(folder(), suffix(), 'detail'));
      const before = onDisk();
      const error = await restore(here, { replace: true }).then(() => undefined, (thrown: unknown) => thrown as Error);
      expect(error).toMatchObject({ name: 'RunNotStartedError', reason: 'not_written', message: expect.stringContaining('could not be kept') });
      expect(onDisk()).toEqual(before);
      expect(fs.readdirSync(path.join(folder(), suffix())).sort()).toEqual(['detail', 'events.jsonl']);
    });

    /** Have the remote do something before it answers */
    const meanwhile = (command: string): void => void git(here, 'config', 'remote.origin.uploadpack', `${command}; git-upload-pack`);

    it.each<[string, () => string]>([
      ['its state is written', (): string => `echo '{"run_id":"x"}' > '${path.join(folder(), names()[1])}'`],
      ['its log is written', (): string => `echo '{}' >> '${path.join(folder(), names()[2])}'`],
      ['its state is removed', (): string => `rm '${path.join(folder(), names()[1])}'`],
      ['a session finishes a step', (): string => `mkdir '${path.join(folder(), suffix(), 'events')}'; echo '{"type":"step_complete","phase":"build","step":"four"}' > '${path.join(folder(), suffix(), 'events', '001-step_complete.json')}'`],
    ])('is not overwritten when, while the remote is asked, %s', async (_label, change) => {
      await stopped(here, { save: 'push' });
      for (const replace of [false, true]) {
        fs.rmSync(path.join(folder(), suffix(), 'events'), { recursive: true, force: true });
        earlier().forEach((content, i) => write(i + 1, content));
        meanwhile(change());
        const error = await restore(here, { mode: 'push', replace }).then(() => undefined, (thrown: unknown) => thrown);
        expect(error).toMatchObject({ name: 'RunNotStartedError', reason: 'record_changed', message: expect.stringContaining('changed while') });
        // Neither of the two is the one in the save
        expect(onDisk()[1]).not.toBe(inSave()[1]);
        expect(onDisk()[2]).not.toBe(inSave()[2]);
        expect(fs.existsSync(path.join(folder(), suffix(), 'detail', 'replaced', '1'))).toBe(false);
        expect(fs.existsSync(path.join(folder(), suffix(), '.restore'))).toBe(false);
      }
    });

    it.each([0, 1, 2])('is not overwritten when it was not here and file %i appears while the remote is asked', async (i) => {
      await stopped(here, { save: 'push' });
      removeRecord();
      const file = path.join(folder(), names()[i]);
      meanwhile(`mkdir -p '${path.dirname(file)}'; echo mine > '${file}'`);
      const error = await restore(here, { mode: 'push' }).then(() => undefined, (thrown: unknown) => thrown);
      expect(error).toMatchObject({ reason: 'record_changed' });
      expect(onDisk()).toEqual([0, 1, 2].map((each) => (each === i ? 'mine\n' : null)));
    });

    it('is refused over a runner that is alive, and not over its age', async () => {
      await stopped();
      write(1, olderByHand());
      const runner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      try {
        fs.writeFileSync(path.join(aliveFolder(here), `${runId}.alive`), JSON.stringify({ host: os.hostname(), pid: runner.pid }));
        await refused('runner_alive');
      } finally {
        const gone = new Promise((resolve) => runner.once('exit', resolve));
        runner.kill('SIGKILL');
        await gone;
      }
    });

    it('counts a step that a session finished, which is in its own folder of events', async () => {
      await stopped();
      const folderOfEvents = path.join(folder(), suffix(), 'events');
      const event = (name: string, content: unknown): void => {
        fs.rmSync(folderOfEvents, { recursive: true, force: true });
        fs.mkdirSync(folderOfEvents);
        fs.writeFileSync(path.join(folderOfEvents, name), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
      };
      const state = path.join(folder(), names()[1]);
      const done = { event_id: 1, type: 'step_complete', phase: 'build', step: 'four' };
      // What the save has too, what did not finish a step, and what is no event
      for (const [name, content] of [['001-step_complete.json', { ...done, step: 'two' }], ['001-step_start.json', { ...done, type: 'step_start' }], ['.next-id', '2']] as const) {
        fs.rmSync(state);
        event(name, content);
        expect(await restore()).toMatchObject({ restored: 'missing' });
      }
      for (const content of [done, { ...done, status: 'completed' }]) {
        fs.rmSync(state, { force: true });
        event('1204-step_complete.json', content);
        expect(await refused('copy_behind')).toContain('build:four');
      }
      // Of one that cannot be read nothing is known
      fs.writeFileSync(path.join(dir, 'event.json'), JSON.stringify(done));
      for (const make of [
        (): void => event('001-step_complete.json', '{"cut'), (): void => event('001-step_complete.json', JSON.stringify({ ...done, message: 'x'.repeat(2 * 1024 * 1024) })),
        (): void => { event('x', ''); fs.symlinkSync(path.join(dir, 'event.json'), path.join(folderOfEvents, '001-step_complete.json')); },
        (): void => { fs.rmSync(folderOfEvents, { recursive: true }); fs.symlinkSync(dir, folderOfEvents); },
      ]) {
        make();
        expect(await refused('copy_behind')).not.toContain('build:four');
      }
      fs.rmSync(folderOfEvents);
      event('001-step_complete.json', done);
      // An older record too
      earlier().forEach((content, i) => write(i + 1, content));
      expect(await refused('copy_behind')).toContain('build:four');
      await expect(execute()).rejects.toMatchObject({ reason: 'copy_behind', message: expect.stringContaining('build:four') });
      expect(await restore(here, { replace: true })).toMatchObject({ restored: 'replaced', again: ['build:four'] });
      expect(fs.existsSync(path.join(folderOfEvents, '001-step_complete.json'))).toBe(true);
    });

    it('whose state is a link is refused in the same words with and without replacement, and by the start', async () => {
      await stopped();
      const state = path.join(folder(), names()[1]);
      const real = path.join(dir, 'real.json');
      for (const content of [onDisk()[1] ?? '', older()]) {
        fs.writeFileSync(real, content);
        fs.rmSync(state);
        fs.symlinkSync(real, state);
        const messages = [await refused('record_not_readable'), await refused('record_not_readable', { replace: true })];
        expect(messages[0]).toContain('is a link and not a plain file');
        expect(messages[0]).not.toContain('--restore');
        expect(messages[1]).toBe(messages[0]);
        await expect(execute()).rejects.toMatchObject({ reason: 'record_not_readable', message: messages[0] });
        expect(fs.readFileSync(real, 'utf-8')).toBe(content);
      }
      fs.rmSync(state);
      expect(await restore()).toMatchObject({ restored: 'missing' });
    });

    it('does not name a step again that the save has as skipped', async () => {
      await stopped();
      changeSave((saved) => {
        saved.phases.build.steps.two = { status: 'skipped' };
        saved.phases.build.steps.three = { status: 'pending' };
        return saved;
      });
      write(1, JSON.stringify({ ...stateHere(), error_code: 'other_runner' }));
      expect(await refused('copy_refused')).not.toContain('build:two');
      expect(await restore(here, { replace: true })).toMatchObject({ again: ['build:three'] });
    });

    it('is looked for in the last thousand saves, with few calls to git', async () => {
      await stopped();
      const [last, log] = [onDisk()[1] ?? '', onDisk()[2] ?? ''];
      const [state] = earlier();
      const as1 = 'FABER runner <runner@faber.invalid>';
      const one = (i: number): string => state.replace(/"updated_at": "[^"]*"/, `"updated_at": "2020-01-01T00:00:00.${String(i).padStart(4, '0')}Z"`);
      const blobOf = (content: string): string => `data ${Buffer.byteLength(content)}\n${content}\n`;
      const input = Array.from({ length: 1200 }, (_each, i) =>
        `commit refs/heads/made\ncommitter ${as1} ${i + 1} +0000\ndata 1\nx\n${i === 0 ? `from ${tip()}\n` : ''}M 100644 inline ${names()[1]}\n${blobOf(i === 1199 ? last : one(i))}`).join('');
      execFileSync('git', ['fast-import', '--quiet'], { cwd: here, input });
      git(here, 'update-ref', refName(), 'refs/heads/made');
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      const real = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
      fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho x >> '${dir}/calls'\nexec '${real}' "$@"\n`, { mode: 0o755 });
      const before = process.env.PATH;
      const count = async (run: () => Promise<unknown>): Promise<number> => {
        fs.writeFileSync(path.join(dir, 'calls'), '');
        process.env.PATH = `${bin}:${before}`;
        try {
          await run();
        } finally {
          process.env.PATH = before;
        }
        return fs.readFileSync(path.join(dir, 'calls'), 'utf-8').split('\n').length;
      };
      write(1, one(100));
      expect(await count(() => refused('copy_behind'))).toBeLessThan(40);
      write(1, one(300));
      expect(await count(async () => expect(await restore()).toMatchObject({ restored: 'state' }))).toBeLessThan(40);
      expect(onDisk().slice(1)).toEqual([last, log]);
    });

    it('goes on with a notice when its log has steps as completed that its state does not', async () => {
      await stopped();
      const last = onDisk()[2] ?? '';
      const save = git(here, 'rev-list', '--first-parent', refName()).split('\n').find((each) =>
        execFileSync('git', ['show', `${each}:${names()[1]}`], { cwd: here, encoding: 'utf-8' }) === older()) ?? '';
      write(1, older());
      git(here, 'update-ref', refName(), save);
      // The save and the state agree, and the log says more: the third step, and one that the plan does not have
      write(2, `${last}${line('step_complete', 'gone')}`);
      expect(await restore()).toEqual({ unsaved: 0 });
      const told: string[] = [];
      const result = await execute(here, { onWarning: (message) => { told.push(`${ran.length} ${message}`); } });
      expect(result).toMatchObject({ run_status: 'completed' });
      expect(ran).toEqual(['three', 'four']);
      expect(told).toEqual([expect.stringMatching(/^0 .*build:three.*state/)]);
      expect(told[0]).not.toMatch(/two|four|gone/);
      expect(result.warnings).toEqual([told[0].slice(2)]);
      expect(events().filter(({ type }) => type === 'warning')).toEqual([]);
    });

    it('goes on without a notice when its state has all that its log has', async () => {
      await stopped();
      const onWarning = jest.fn();
      expect(await execute(here, { onWarning })).toMatchObject({ run_status: 'completed' });
      expect(onWarning).not.toHaveBeenCalled();
    });

    it('and has refused saves on its own ref goes on once that ref is deleted and fetched', async () => {
      await stopped(here, { save: 'push' });
      const other = clone('other');
      await fetchRuns(other);
      await restore(other);
      // Both go on from the same save, and the other one is first
      failing = ['four'];
      expect(await execute(here, { save: 'local' })).toMatchObject({ run_status: 'failed' });
      await execute(other, { save: 'push' });
      failing = [];
      expect(await fetchRuns(here)).toEqual([{ run_id: runId, status: 'kept_differs' }]);
      await expect(execute(here, { save: 'push' })).rejects.toMatchObject({ reason: 'remote_ahead' });

      git(here, 'update-ref', '--no-deref', '-d', refName());
      await fetchRuns(here, [runId]);
      await refused('copy_differs', { mode: 'push' });
      expect(await restore(here, { replace: true, mode: 'push' })).toMatchObject({ restored: 'replaced' });
      expect(onDisk(here)).toEqual(onDisk(other));
      expect(await execute(here, { save: 'push' })).toMatchObject({ run_status: 'completed' });
      expect(tip(remote)).toBe(tip(here));
    });
  });
});
