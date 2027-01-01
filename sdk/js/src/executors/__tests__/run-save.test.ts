/**
 * @fractary/faber - Run Save Tests
 *
 * At the end of every step attempt and at every stop, the summary of a run is a
 * commit on the run's own git ref, and it is pushed when the caller asks for that.
 * The remote is a bare repository in the test's own folder: no network is used. The
 * CLI's tests (run-save.esm.test.ts) have the setting and the schemas.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { jest } from '@jest/globals';
import { WorkflowExecutor } from '../workflow-executor.js';
import type { WorkflowExecuteOptions, WorkflowExecuteResult } from '../workflow-executor.js';
import { ExecutorRegistry } from '../registry.js';
import type { Executor, ExecutorResult } from '../types.js';
import { RunStateStore } from '../../state/run-state.js';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */

const MARKER = 'purple-walrus';
const PLAN = 'acme-widgets-7';
const RUNNER = 'FABER runner <runner@faber.invalid>';

describe('the saves of a run', () => {
  let savedEnv: NodeJS.ProcessEnv;
  let dir: string;
  let root: string;
  let remote: string;
  let planDir: string;
  let workflow: any;
  /** Status of each session, in order; `success` when there is none left, and `throw` for an executor that throws */
  let statuses: string[];
  /** What a session does while it runs, by its step */
  let during: Record<string, () => unknown>;
  /** The steps that ran, in order */
  let ran: string[];

  const agent: Executor = {
    provider: 'claude-agent',
    validate: () => Promise.resolve({ valid: true }),
    execute: async (_prompt, context): Promise<ExecutorResult> => {
      const step = context.stepId ?? '';
      ran.push(step);
      await during[step]?.();
      const status = statuses.shift() ?? 'success';
      if (status === 'throw') throw new Error(MARKER);
      return { output: JSON.stringify({ status, message: 'm', errors: [MARKER] }), status: 'success', metadata: { provider: 'fake', duration_ms: 5 } };
    },
  };

  const gitIn = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const git = (...args: string[]): string => gitIn(root, ...args);
  const commit = (cwd: string, message: string): string => {
    gitIn(cwd, '-c', 'user.name=Jo Doe', '-c', 'user.email=jo@acme.invalid', 'commit', '-q', '--allow-empty', '-m', message);
    return gitIn(cwd, 'rev-parse', 'HEAD');
  };

  beforeEach(() => {
    // The machine's own config must not decide a test
    savedEnv = { ...process.env };
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-run-save-')));
    root = path.join(dir, 'root');
    remote = path.join(dir, `${MARKER}-remote.git`);
    gitIn(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    gitIn(dir, 'init', '-q', '-b', 'main', root);
    git('remote', 'add', 'origin', remote);
    fs.writeFileSync(path.join(root, 'code.txt'), 'one\n');
    git('add', 'code.txt');
    commit(root, 'first');
    git('push', '-q', 'origin', 'main');
    git('checkout', '-q', '-b', 'feature/7');
    commit(root, 'work that no pushed branch holds');

    planDir = path.join(root, '.fractary', 'faber', 'runs', PLAN);
    fs.mkdirSync(planDir, { recursive: true });
    fs.writeFileSync(path.join(planDir, 'plan.json'), `{"id":"${PLAN}"}\n`);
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
    statuses = [];
    during = {};
    ran = [];
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const newRun = (): RunStateStore =>
    RunStateStore.create(planDir, { planId: PLAN, workId: '7', workflowId: 'default', phases: workflow.phases });
  const resumed = (runState: RunStateStore, folder = planDir): RunStateStore => RunStateStore.load(folder, runState.runId);
  const run = (runState: RunStateStore, options: Partial<WorkflowExecuteOptions> = {}): Promise<WorkflowExecuteResult> => {
    const registry = new ExecutorRegistry();
    registry.register('claude-agent', () => agent);
    return new WorkflowExecutor(registry).execute(workflow, { workId: '7', workingDirectory: root, runState, save: 'local', ...options });
  };
  const refOf = (runState: RunStateStore): string => `refs/faber/runs/${runState.runId}`;
  const suffixOf = (runState: RunStateStore): string => runState.runId.split('-run-')[1];
  const tip = (runState: RunStateStore, repo = root): string | null => {
    const { status, stdout } = spawnSync('git', ['rev-parse', '-q', '--verify', refOf(runState)], { cwd: repo, encoding: 'utf-8' });
    return status === 0 ? stdout.trim() : null;
  };
  /** The commits of a run's ref that the runner made, oldest first */
  const saves = (runState: RunStateStore, repo = root): string[] => {
    const out = gitIn(repo, 'log', '--reverse', '--topo-order', '--author=FABER runner', '--format=%H', refOf(runState));
    return out === '' ? [] : out.split('\n');
  };
  const parents = (save: string, repo = root): string[] => gitIn(repo, 'log', '-1', '--format=%P', save).split(' ').filter(Boolean);
  const inSave = (save: string, file: string, repo = root): string => execFileSync('git', ['show', `${save}:${file}`], { cwd: repo, encoding: 'utf-8' });
  const stateIn = (save: string, runState: RunStateStore, repo = root): any => JSON.parse(inSave(save, `state-${suffixOf(runState)}.json`, repo));
  const eventsIn = (save: string, runState: RunStateStore, repo = root): any[] =>
    inSave(save, `${suffixOf(runState)}/events.jsonl`, repo).trimEnd().split('\n').map((line) => JSON.parse(line));
  const saved = (runState: RunStateStore): any => JSON.parse(fs.readFileSync(runState.statePath, 'utf-8'));
  const events = (runState: RunStateStore): any[] => fs.readFileSync(runState.eventsPath, 'utf-8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const warnings = (runState: RunStateStore): string[] => events(runState)
    .filter((event) => /^save_/.test(event.metadata?.code ?? '')).map((event) => `${event.metadata.code} ${event.metadata.reason}`);
  const aliveFile = (runState: RunStateStore): string => path.join(root, '.git', 'faber', 'runs', `${runState.runId}.alive`);

  describe('on this machine', () => {
    it('touch nothing but the run\'s ref, and hold its summary and nothing else', async () => {
      fs.writeFileSync(path.join(root, 'staged.txt'), 'staged');
      git('add', 'staged.txt');
      fs.writeFileSync(path.join(root, 'code.txt'), 'two\n');
      fs.writeFileSync(path.join(root, 'new.txt'), 'new');
      const work = (): string[] => [
        git('status', '--porcelain', '--', ':/', ':(exclude).fractary'), git('ls-files', '-s'), git('rev-parse', 'HEAD'),
        git('symbolic-ref', 'HEAD'), git('for-each-ref', 'refs/heads', 'refs/tags', 'refs/remotes'), git('stash', 'list'),
      ];
      const before = work();
      const runState = newRun();
      const result = await run(runState);
      expect(result).toMatchObject({ run_status: 'completed' });
      expect(result.warnings).toBeUndefined();
      expect(work()).toEqual(before);
      expect(tip(runState, remote)).toBeNull();

      const last = tip(runState) ?? '';
      const suffix = suffixOf(runState);
      expect(git('ls-tree', '-r', '-t', last).split('\n').map((line) => line.split(/\s/).filter((_part, i) => i !== 2).join(' '))).toEqual([
        `040000 tree ${suffix}`, `100644 blob ${suffix}/events.jsonl`, '100644 blob plan.json', `100644 blob state-${suffix}.json`,
      ]);
      // What is on disk is what was saved
      expect(inSave(last, 'plan.json')).toBe(fs.readFileSync(path.join(planDir, 'plan.json'), 'utf-8'));
      expect(inSave(last, `state-${suffix}.json`)).toBe(fs.readFileSync(runState.statePath, 'utf-8'));
      expect(inSave(last, `${suffix}/events.jsonl`)).toBe(fs.readFileSync(runState.eventsPath, 'utf-8'));
      expect(fs.existsSync(path.join(path.dirname(runState.eventsPath), 'detail'))).toBe(true);

      const head = git('rev-parse', 'HEAD');
      const all = saves(runState);
      expect(all.at(-1)).toBe(last);
      expect(all.map((save) => parents(save))).toEqual(all.map((_save, i) => (i === 0 ? [head] : [all[i - 1], head])));
      for (const save of all) {
        expect(git('log', '-1', '--format=%an <%ae>|%cn <%ce>', save)).toBe(`${RUNNER}|${RUNNER}`);
        expect(git('log', '-1', '--format=%B', save)).toBe(`run ${runState.runId}, event ${eventsIn(save, runState).at(-1).event_id}`);
      }
      // staged.txt, code.txt and new.txt, and not the run's own files
      expect(saved(runState).work).toEqual({ commit: head, unsaved: 3 });
    });

    it('are one for each attempt of a step and one for each stop, each on the one before', async () => {
      workflow.phases.evaluate = { ...workflow.phases.evaluate, max_retries: 1 };
      workflow.phases.evaluate.steps[0].result_handling = { on_failure: 'retry' };
      statuses = ['success', 'failure', 'failure'];
      const runState = newRun();
      await run(runState);
      const ends = (): unknown[] => saves(runState).map((save) => {
        const { type, step, metadata } = eventsIn(save, runState).at(-1);
        return [type, step ?? null, metadata.attempt ?? null, stateIn(save, runState).status];
      });
      const first = [
        ['step_complete', 'code', 1, 'in_progress'], ['step_error', 'test', 1, 'in_progress'], ['step_error', 'test', 2, 'in_progress'],
        ['checkpoint', null, null, 'failed'],
      ];
      expect(ends()).toEqual(first);

      // A resume on this machine goes on from the last save
      await run(resumed(runState));
      expect(ends()).toEqual([...first, ['step_complete', 'test', 3, 'in_progress'], ['checkpoint', null, null, 'completed']]);
      const all = saves(runState);
      expect(all.slice(1).map((save) => parents(save)[0])).toEqual(all.slice(0, -1));
      expect(eventsIn(all[3], runState).slice(-2)).toMatchObject([{ type: 'workflow_error' }, { metadata: { detail_archive: {} } }]);
    });

    it('are made at every kind of stop', async () => {
      const lastSave = (runState: RunStateStore): any => {
        const save = tip(runState) ?? '';
        expect(eventsIn(save, runState).at(-1)).toMatchObject({ type: 'checkpoint', metadata: { detail_archive: {} } });
        expect(stateIn(save, runState)).toEqual(saved(runState));
        return { status: saved(runState).status, count: saves(runState).length };
      };
      workflow.autonomy = { level: 'guarded', require_approval_for: ['test'] };
      const waiting = newRun();
      await run(waiting);
      expect(lastSave(waiting)).toEqual({ status: 'awaiting_approval', count: 2 });
      await run(resumed(waiting), { approvedSteps: ['test'] });
      expect(lastSave(waiting)).toEqual({ status: 'completed', count: 4 });
      delete workflow.autonomy;

      const paused = newRun();
      await run(paused, { phasesToRun: ['build'] });
      expect(lastSave(paused)).toEqual({ status: 'paused', count: 2 });

      statuses = ['throw'];
      const thrown = newRun();
      await expect(run(thrown)).rejects.toThrow(MARKER);
      expect(lastSave(thrown)).toEqual({ status: 'failed', count: 2 });

      workflow.phases.build.steps[0].permission_mode = 'yolo';
      const unknownMode = newRun();
      await expect(run(unknownMode)).rejects.toThrow('yolo');
      expect(lastSave(unknownMode)).toEqual({ status: 'failed', count: 1 });
    });

    it('name the head of the work as it was at each save', async () => {
      const before = git('rev-parse', 'HEAD');
      during.code = () => {
        fs.writeFileSync(path.join(root, 'made.txt'), 'x');
        commit(root, 'made by the step');
      };
      during.test = () => git('add', 'made.txt');
      const runState = newRun();
      await run(runState);
      const after = git('rev-parse', 'HEAD');
      expect(after).not.toBe(before);
      const all = saves(runState);
      expect(all.map((save) => stateIn(save, runState).work.commit)).toEqual([after, after, after]);
      expect(all.map((save) => parents(save).at(-1))).toEqual([after, after, after]);
      expect(all.map((save) => stateIn(save, runState).work.unsaved)).toEqual([1, 1, 1]);
    });

    it('stand alone in a repository without a commit', async () => {
      git('checkout', '-q', '--orphan', 'empty');
      const runState = newRun();
      const result = await run(runState);
      expect(result.warnings).toBeUndefined();
      const all = saves(runState);
      expect(all.map((save) => parents(save))).toEqual([[], [all[0]], [all[1]]]);
      expect(saved(runState).work.commit).toBeNull();
    });

    it('count changed paths with any name, and hold none', async () => {
      const names = ['-rf', 'a b', `${MARKER}\nsecond line`, '"quoted"', '$(touch x)', 'ünï', ':(top)x'];
      for (const name of names) fs.writeFileSync(path.join(root, name), 'x');
      fs.mkdirSync(path.join(root, 'folder'));
      fs.writeFileSync(path.join(root, 'folder', 'one'), 'x');
      fs.writeFileSync(path.join(root, 'folder', 'two'), 'x');
      // The config can hide new files from a status
      git('config', 'status.showUntrackedFiles', 'no');
      const runState = newRun();
      await run(runState);
      expect(saved(runState).work.unsaved).toBe(names.length + 2);
      expect(fs.readFileSync(runState.statePath, 'utf-8') + fs.readFileSync(runState.eventsPath, 'utf-8')).not.toContain(MARKER);
    });

    it('do not run when the caller asks for none, and begin when a later resume asks', async () => {
      statuses = ['success', 'failure'];
      const runState = newRun();
      await run(runState, { save: undefined });
      expect(git('for-each-ref', 'refs/faber')).toBe('');
      expect(saved(runState)).not.toHaveProperty('work');
      expect(fs.existsSync(path.join(root, '.git', 'faber'))).toBe(false);

      await run(resumed(runState));
      expect(saved(runState)).toMatchObject({ status: 'completed', record_version: 1, work: { commit: git('rev-parse', 'HEAD') } });
      expect(saves(runState)).toHaveLength(2);
      expect(events(runState).map((event) => event.event_id)).toEqual(events(runState).map((_event, i) => i + 1));
    });

    it('do not run for a run without run state', async () => {
      const registry = new ExecutorRegistry();
      registry.register('claude-agent', () => agent);
      const result = await new WorkflowExecutor(registry).execute(workflow, { workId: '7', workingDirectory: root, save: 'push' });
      expect(result.status).toBe('completed');
      expect(git('for-each-ref', 'refs/faber')).toBe('');
    });

    it('are of the repository that is there, also when the environment names another', async () => {
      const other = path.join(dir, 'other');
      gitIn(dir, 'init', '-q', other);
      process.env.GIT_DIR = path.join(other, '.git');
      process.env.GIT_INDEX_FILE = path.join(other, 'index');
      const runState = newRun();
      await run(runState);
      delete process.env.GIT_DIR;
      delete process.env.GIT_INDEX_FILE;
      expect(saves(runState)).toHaveLength(3);
      expect(gitIn(other, 'for-each-ref')).toBe('');
    });
  });

  describe('that are pushed', () => {
    it('are on the code host after each save point, never by force, and with nothing else', async () => {
      // The other side writes down every ref it is asked to move
      const log = path.join(dir, 'updates');
      fs.writeFileSync(path.join(remote, 'hooks', 'update'), `#!/bin/sh\necho "$1 $2 $3" >> '${log}'\n`, { mode: 0o755 });
      git('-c', 'user.name=Jo Doe', '-c', 'user.email=jo@acme.invalid', 'tag', '-a', '-m', 'x', 'v1');
      git('config', 'push.followTags', 'true');
      const runState = newRun();
      const seen: Array<string | null> = [];
      const result = await run(runState, { save: 'push', onStepComplete: () => seen.push(tip(runState, remote)) });
      expect(result.warnings).toBeUndefined();
      const all = saves(runState);
      expect(seen).toEqual(all.slice(0, 2));
      expect(tip(runState, remote)).toBe(all[2]);
      const zero = '0'.repeat(40);
      expect(fs.readFileSync(log, 'utf-8').trim().split('\n')).toEqual(all.map((save, i) => `${refOf(runState)} ${i === 0 ? zero : all[i - 1]} ${save}`));
    });

    it('bring the record and the work to a fresh clone, with one fetch', async () => {
      const runState = newRun();
      await run(runState, { save: 'push' });
      const head = git('rev-parse', 'HEAD');
      const clone = path.join(dir, 'clone');
      // Over the transport of a code host, and not by a copy of the folder
      gitIn(dir, 'clone', '-q', `file://${remote}`, clone);
      expect(tip(runState, clone)).toBeNull();
      expect(spawnSync('git', ['cat-file', '-e', head], { cwd: clone }).status).not.toBe(0);
      gitIn(clone, 'fetch', '-q', 'origin', 'refs/faber/runs/*:refs/faber/runs/*');
      expect(gitIn(clone, 'cat-file', '-t', head)).toBe('commit');
      const last = tip(runState, clone) ?? '';
      expect(stateIn(last, runState, clone)).toEqual(saved(runState));
      expect(stateIn(last, runState, clone)).toMatchObject({ status: 'completed', work: { commit: head } });
      expect(eventsIn(last, runState, clone)).toEqual(events(runState));
    });

    it('wait for the next save point when the code host is gone, and then are all there', async () => {
      during.code = () => fs.renameSync(remote, `${remote}.gone`);
      during.test = () => fs.renameSync(`${remote}.gone`, remote);
      const runState = newRun();
      const result = await run(runState, { save: 'push' });
      expect(result.run_status).toBe('completed');
      expect(result.warnings).toHaveLength(1);
      expect(warnings(runState)).toEqual(['save_not_pushed push_failed']);
      expect(saves(runState, remote)).toEqual(saves(runState));
      expect(saves(runState)).toHaveLength(3);
    });

    it('have one warning while the code host stays away, and one more after it was back', async () => {
      const step = (id: string): unknown => ({ id, name: id, prompt: 'x' });
      workflow.phases.build.steps = ['a', 'b', 'c', 'd'].map(step);
      const away = (): void => fs.renameSync(remote, `${remote}.gone`);
      const back = (): void => fs.renameSync(`${remote}.gone`, remote);
      during = { a: away, c: back, d: away };
      const runState = newRun();
      const result = await run(runState, { save: 'push' });
      expect(result.run_status).toBe('completed');
      expect(warnings(runState)).toEqual(['save_not_pushed push_failed', 'save_not_pushed push_failed']);
    });

    it.each<[string, () => void, string]>([
      ['there is no remote', (): void => void git('remote', 'remove', 'origin'), 'no_remote'],
      ['there is no remote, but a folder of its name', (): void => {
        git('remote', 'remove', 'origin');
        gitIn(root, 'init', '-q', '--bare', 'origin');
      }, 'no_remote'],
      ['the code host refuses', (): void => fs.writeFileSync(path.join(remote, 'hooks', 'pre-receive'), `#!/bin/sh\necho ${MARKER} non-fast-forward fetch first >&2\nexit 1\n`, { mode: 0o755 }), 'push_refused'],
      ['a hook of the project stops it', (): void => fs.writeFileSync(path.join(root, '.git', 'hooks', 'pre-push'), `#!/bin/sh\necho ${MARKER}\nexit 1\n`, { mode: 0o755 }), 'push_failed'],
      ['the address is none', (): void => void git('remote', 'set-url', 'origin', `https://user:${MARKER}@localhost:1/x.git`), 'push_failed'],
    ])('are only here, with one warning, when %s', async (_label, prepare, reason) => {
      prepare();
      const runState = newRun();
      const result = await run(runState, { save: 'push' });
      expect(result).toMatchObject({ status: 'completed', run_status: 'completed' });
      expect(result.warnings).toHaveLength(1);
      expect(warnings(runState)).toEqual([`save_not_pushed ${reason}`]);
      expect(saves(runState)).toHaveLength(3);
      if (fs.existsSync(path.join(root, 'origin'))) expect(gitIn(path.join(root, 'origin'), 'for-each-ref')).toBe('');
      const record = fs.readFileSync(runState.statePath, 'utf-8') + fs.readFileSync(runState.eventsPath, 'utf-8');
      for (const text of [MARKER, dir, 'localhost', os.hostname(), 'pre-receive']) expect(record + String(result.warnings)).not.toContain(text);
    });

    it('do not wait longer than the time limit, and leave no process behind', async () => {
      const pids = path.join(dir, 'pids');
      git('config', 'remote.origin.receivepack', `echo $$ >> '${pids}'; exec sleep 60 #`);
      workflow.phases.evaluate.enabled = false;
      const runState = newRun();
      const started = Date.now();
      const result = await run(runState, { save: 'push', savePushTimeoutMs: 400 });
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(result.run_status).toBe('completed');
      expect(warnings(runState)).toEqual(['save_not_pushed push_timeout']);
      const hung = fs.readFileSync(pids, 'utf-8').trim().split('\n').map(Number);
      expect(hung).toHaveLength(2);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const alive = (pid: number): boolean => {
        try {
          // A process that ended and that nobody has waited for yet counts as ended
          return !/^State:\s*Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf-8'));
        } catch {
          return false;
        }
      };
      expect(hung.filter(alive)).toEqual([]);
    });
  });

  describe('that are required', () => {
    it('let a run go on while each one is on the code host, from before its first step', async () => {
      const runState = newRun();
      let atFirstStep: string | null = null;
      during.code = () => {
        atFirstStep = tip(runState, remote);
      };
      const result = await run(runState, { save: 'required' });
      expect(result).toMatchObject({ status: 'completed', run_status: 'completed' });
      const all = saves(runState);
      // One more than without `required`: the one that the first step waits for
      expect(all).toHaveLength(4);
      expect(atFirstStep).toBe(all[0]);
      expect(tip(runState, remote)).toBe(all[3]);
    });

    it('let no step start when the first one cannot be pushed, and the run goes on once it can', async () => {
      fs.renameSync(remote, `${remote}.gone`);
      const runState = newRun();
      const result = await run(runState, { save: 'required' });
      expect(ran).toEqual([]);
      expect(result).toMatchObject({ status: 'failed', run_status: 'failed', error_code: 'save_required', steps_completed: 0 });
      expect(saved(runState)).toMatchObject({ status: 'failed', error_code: 'save_required', phases: { build: { status: 'pending' } } });
      expect(warnings(runState)).toEqual(['save_not_pushed push_failed']);
      expect(events(runState).slice(-2)).toMatchObject([
        { type: 'workflow_error', error: { code: 'save_required', message: 'The last save of the run is not on the code host' } }, { type: 'checkpoint' },
      ]);
      // The stop is saved here
      expect(stateIn(tip(runState) ?? '', runState).status).toBe('failed');

      fs.renameSync(`${remote}.gone`, remote);
      const again = await run(resumed(runState), { save: 'required' });
      expect(again.run_status).toBe('completed');
      expect(saved(runState)).not.toHaveProperty('error_code');
      expect(saves(runState, remote)).toEqual(saves(runState));
    });

    it('stop a run before its next step when the code host goes away', async () => {
      during.code = () => fs.renameSync(remote, `${remote}.gone`);
      const runState = newRun();
      const result = await run(runState, { save: 'required' });
      expect(ran).toEqual(['code']);
      expect(result).toMatchObject({ status: 'failed', error_code: 'save_required' });
      expect(saved(runState)).toMatchObject({
        status: 'failed', error_code: 'save_required', phases: { build: { status: 'completed' }, evaluate: { steps: { test: { status: 'pending' } } } },
      });

      fs.renameSync(`${remote}.gone`, remote);
      await run(resumed(runState), { save: 'required' });
      expect(ran).toEqual(['code', 'test']);
      expect(saved(runState).status).toBe('completed');
      expect(tip(runState, remote)).toBe(tip(runState));
    });

    it('try a push once more before they stop a run', async () => {
      const counter = path.join(dir, 'count');
      // The third push is the one after the first step. It is refused, and so is the same one asked again
      fs.writeFileSync(path.join(remote, 'hooks', 'pre-receive'), `#!/bin/sh\necho x >> '${counter}'\nn=$(wc -l < '${counter}')\n[ "$n" -ne 2 ] && [ "$n" -ne 3 ]\n`, { mode: 0o755 });
      const runState = newRun();
      const result = await run(runState, { save: 'required' });
      expect(result.run_status).toBe('completed');
      expect(warnings(runState)).toEqual(['save_not_pushed push_refused']);
    });

    it('keep a retry and an on_failure command from starting', async () => {
      const handled = (on_failure: string): void => {
        workflow.phases.build = { enabled: true, max_retries: 3, steps: [{ id: 'code', name: 'Code', prompt: 'x', result_handling: { on_failure } }] };
        statuses = ['failure'];
        ran = [];
        during.code = () => fs.renameSync(remote, `${remote}.gone`);
      };
      handled('retry');
      const retried = newRun();
      expect(await run(retried, { save: 'required' })).toMatchObject({ error_code: 'save_required' });
      expect(ran).toEqual(['code']);

      fs.renameSync(`${remote}.gone`, remote);
      handled('/repair');
      const repaired = newRun();
      expect(await run(repaired, { save: 'required' })).toMatchObject({ status: 'failed', run_status: 'failed' });
      expect(ran).toEqual(['code']);
      expect(saved(repaired).failure_recoveries[0]).toMatchObject({ action: 'stop', reason: expect.stringContaining('code host') });
    });

    it('do not use up an approval when the step cannot start', async () => {
      workflow.autonomy = { level: 'guarded', require_approval_for: ['code'] };
      const runState = newRun();
      await run(runState, { save: 'required' });
      expect(saved(runState).status).toBe('awaiting_approval');
      fs.renameSync(remote, `${remote}.gone`);
      await run(resumed(runState), { save: 'required', approvedSteps: ['code'] });
      expect(saved(runState).phases.build.steps.code).not.toHaveProperty('approved_at');
      expect(ran).toEqual([]);
    });

    it.each(['no repository', 'no git'])('let no run start with %s', async (what) => {
      if (what === 'no git') process.env.PATH = path.join(dir, 'empty');
      else fs.rmSync(path.join(root, '.git'), { recursive: true });
      const runState = newRun();
      const result = await run(runState, { save: 'required' });
      expect(ran).toEqual([]);
      expect(result).toMatchObject({ status: 'failed', error_code: 'save_required' });
      expect(warnings(runState)).toEqual(['save_not_written no_repository']);
      expect(saved(runState)).toMatchObject({ status: 'failed', error_code: 'save_required' });
    });
  });

  describe('of two runners', () => {
    /** Another clone that fetched the run, and goes on with it */
    function otherMachine(runState: RunStateStore): { folder: string; go: () => Promise<WorkflowExecuteResult> } {
      const clone = path.join(dir, 'clone');
      gitIn(dir, 'clone', '-q', remote, clone);
      gitIn(clone, 'fetch', '-q', 'origin', 'refs/faber/runs/*:refs/faber/runs/*');
      const folder = path.join(clone, '.fractary', 'faber', 'runs', PLAN);
      const restore = path.join(folder, suffixOf(runState));
      fs.mkdirSync(restore, { recursive: true });
      const last = tip(runState, clone) ?? '';
      for (const file of ['plan.json', `state-${suffixOf(runState)}.json`, `${suffixOf(runState)}/events.jsonl`]) {
        fs.writeFileSync(path.join(folder, file), inSave(last, file, clone));
      }
      return { folder, go: () => run(resumed(runState, folder), { save: 'push', workingDirectory: clone }) };
    }

    it.each(['push', 'required'] as const)('stop the one whose push is refused, and keep the other\'s saves: %s', async (save) => {
      const runState = newRun();
      let other = '';
      during.test = async () => {
        during = {};
        const machine = otherMachine(runState);
        expect(await machine.go()).toMatchObject({ run_status: 'completed' });
        other = tip(runState, remote) ?? '';
      };
      const result = await run(runState, { save });
      expect(result).toMatchObject({ status: 'failed', run_status: 'failed', error_code: 'other_runner' });
      expect(result.warnings).toEqual([expect.stringContaining('Another runner continued this run')]);
      expect(tip(runState, remote)).toBe(other);
      expect(stateIn(other, runState, remote).status).toBe('completed');
      expect(saved(runState)).toMatchObject({ status: 'failed', error: 'Another runner continued this run', error_code: 'other_runner' });
      expect(saved(runState)).not.toHaveProperty('completed_at');
      expect(events(runState).slice(-2)).toMatchObject([
        { type: 'workflow_error', error: { code: 'other_runner', message: 'Another runner continued the run' } }, { type: 'checkpoint' },
      ]);
      expect(warnings(runState)).toEqual([]);
    });

    it('start no later step, no retry and no on_failure command after the refusal', async () => {
      const step = (id: string, on_failure?: string): unknown => ({ id, name: id, prompt: 'x', ...(on_failure && { result_handling: { on_failure } }) });
      workflow.phases.build = { enabled: true, max_retries: 3, steps: [step('a'), step('code', '/repair'), step('b')] };
      const runState = newRun();
      during.code = async () => {
        during = {};
        await otherMachine(runState).go();
        ran = [];
        statuses = ['failure'];
      };
      const result = await run(runState, { save: 'push' });
      expect(result.error_code).toBe('other_runner');
      expect(ran).toEqual([]);
    });

    it('stop the one that finds it out at its last save, whatever it had come to', async () => {
      const refuseAtStop = async (options: Partial<WorkflowExecuteOptions>): Promise<RunStateStore> => {
        const runState = newRun();
        // After the archive of the stop, and before its save
        const onDetailArchive = (): void => {
          if (tip(runState, root) !== tip(runState, remote)) return;
          const clone = fs.mkdtempSync(path.join(dir, 'clone-'));
          gitIn(dir, 'clone', '-q', remote, clone);
          gitIn(clone, 'fetch', '-q', 'origin', `${refOf(runState)}:${refOf(runState)}`);
          gitIn(clone, 'checkout', '-q', refOf(runState));
          commit(clone, 'another save');
          gitIn(clone, 'push', '-q', 'origin', `HEAD:${refOf(runState)}`);
        };
        const result = await run(runState, { save: 'push', onDetailArchive, ...options });
        expect(result).toMatchObject({ status: 'failed', run_status: 'failed', error_code: 'other_runner' });
        expect(result).not.toHaveProperty('awaiting_approval');
        expect(events(runState).slice(-2).map((event) => event.type)).toEqual(['workflow_error', 'checkpoint']);
        return runState;
      };
      const completed = saved(await refuseAtStop({}));
      expect(completed).toMatchObject({ status: 'failed', error_code: 'other_runner' });
      expect(completed).not.toHaveProperty('completed_at');
      workflow.autonomy = { level: 'guarded', require_approval_for: ['test'] };
      const waiting = saved(await refuseAtStop({}));
      expect(waiting).toMatchObject({ status: 'failed', error_code: 'other_runner' });
      expect(waiting).not.toHaveProperty('awaiting_approval');
    });

    it.each(['local', 'push', 'required'] as const)('on one repository stop the one whose ref moved: %s', async (save) => {
      const runState = newRun();
      const linked = path.join(dir, 'linked');
      let other = '';
      during.test = async () => {
        during = {};
        git('worktree', 'add', '-q', '--detach', linked);
        const folder = path.join(linked, '.fractary', 'faber', 'runs', PLAN);
        fs.cpSync(planDir, folder, { recursive: true });
        expect(await run(resumed(runState, folder), { save, workingDirectory: linked })).toMatchObject({ run_status: 'completed' });
        other = tip(runState) ?? '';
      };
      const result = await run(runState, { save });
      expect(result.error_code).toBe('other_runner');
      expect(tip(runState)).toBe(other);
      expect(stateIn(other, runState).status).toBe('completed');
      expect(saved(runState)).toMatchObject({ status: 'failed', error_code: 'other_runner' });
      if (save !== 'local') expect(tip(runState, remote)).toBe(other);
    });
  });

  describe('and the liveness file', () => {
    it('is there while the runner works, and gone after every stop', async () => {
      workflow.autonomy = { level: 'guarded', require_approval_for: ['test'] };
      const seen: any[] = [];
      const started = Date.now();
      const runState = newRun();
      during.code = () => seen.push(JSON.parse(fs.readFileSync(aliveFile(runState), 'utf-8')));
      during.test = during.code;
      await run(runState);
      expect(seen).toEqual([{ host: os.hostname(), pid: process.pid, updated_at: expect.any(String) }]);
      expect(Date.parse(seen[0].updated_at)).toBeGreaterThanOrEqual(started);
      expect(fs.readdirSync(path.dirname(aliveFile(runState)))).toEqual([]);

      await run(resumed(runState), { approvedSteps: ['test'] });
      expect(seen).toHaveLength(2);
      expect(fs.existsSync(aliveFile(runState))).toBe(false);

      statuses = ['throw'];
      delete workflow.autonomy;
      const thrown = newRun();
      during = {};
      await expect(run(thrown)).rejects.toThrow(MARKER);
      expect(fs.existsSync(aliveFile(thrown))).toBe(false);
    });

    it('is in the folder that all worktrees share, and is not in a save or a commit', async () => {
      const linked = path.join(dir, 'linked');
      git('worktree', 'add', '-q', '--detach', linked);
      const folder = path.join(linked, '.fractary', 'faber', 'runs', PLAN);
      fs.cpSync(planDir, folder, { recursive: true });
      const runState = RunStateStore.create(folder, { planId: PLAN, workId: '7', workflowId: 'default', phases: workflow.phases });
      let there = false;
      during.code = () => {
        there = fs.existsSync(aliveFile(runState));
        gitIn(linked, 'add', '-A');
      };
      await run(runState, { workingDirectory: linked });
      expect(there).toBe(true);
      expect(gitIn(linked, 'diff', '--cached', '--name-only')).not.toContain('.alive');
      expect(git('ls-tree', '-r', '--name-only', tip(runState) ?? '')).not.toContain('.alive');
      expect(saves(runState)).toHaveLength(3);
    });

    it('is written again while a step runs, and the timer does not outlive the run', async () => {
      const set = jest.spyOn(globalThis, 'setInterval');
      const clear = jest.spyOn(globalThis, 'clearInterval');
      try {
        const runState = newRun();
        during.code = () => {
          const [refresh, interval] = set.mock.calls.at(-1) as unknown as [() => void, number];
          expect(interval).toBe(30_000);
          fs.rmSync(aliveFile(runState));
          refresh();
          expect(fs.existsSync(aliveFile(runState))).toBe(true);
        };
        await run(runState);
        const timer = set.mock.results.at(-1)?.value as NodeJS.Timeout;
        expect(timer.hasRef()).toBe(false);
        expect(clear).toHaveBeenCalledWith(timer);
      } finally {
        set.mockRestore();
        clear.mockRestore();
      }
    });

    it('of another runner stays', async () => {
      const theirs = JSON.stringify({ host: 'elsewhere', pid: 1, updated_at: '2030-01-01T00:00:00.000Z' });
      const runState = newRun();
      // Written after this runner's last one: between its last save and its end
      const save = jest.spyOn(RunStateStore.prototype, 'recordWork').mockImplementation(() => fs.writeFileSync(aliveFile(runState), theirs));
      try {
        await run(runState);
      } finally {
        save.mockRestore();
      }
      expect(fs.readFileSync(aliveFile(runState), 'utf-8')).toBe(theirs);
    });

    it('that cannot be written changes nothing', async () => {
      fs.writeFileSync(path.join(root, '.git', 'faber'), 'a file');
      const runState = newRun();
      const result = await run(runState);
      expect(result.run_status).toBe('completed');
      expect(result.warnings).toBeUndefined();
      expect(saves(runState)).toHaveLength(3);
    });
  });

  describe('that cannot be written', () => {
    it.each<[string, (runState: RunStateStore) => void, string]>([
      ['there is no git', (): void => { process.env.PATH = path.join(dir, 'empty'); }, 'no_repository'],
      ['there is no repository', (): void => fs.rmSync(path.join(root, '.git'), { recursive: true }), 'no_repository'],
      ['the ref is a link to a branch', (runState): void => void git('symbolic-ref', refOf(runState), 'refs/heads/main'), 'ref_not_usable'],
      ['the ref names a file', (runState): void => void git('update-ref', refOf(runState), git('rev-parse', 'HEAD:code.txt')), 'ref_not_usable'],
      ['the ref names an object that is gone', (runState): void => {
        fs.mkdirSync(path.join(root, '.git', 'refs', 'faber', 'runs'), { recursive: true });
        fs.writeFileSync(path.join(root, '.git', refOf(runState)), `${'1'.repeat(40)}\n`);
      }, 'ref_not_usable'],
      ['the ref is no ref', (runState): void => {
        fs.mkdirSync(path.join(root, '.git', 'refs', 'faber', 'runs'), { recursive: true });
        fs.writeFileSync(path.join(root, '.git', refOf(runState)), MARKER);
      }, 'git_failed'],
      ['the plan is a pipe', (): void => {
        fs.rmSync(path.join(planDir, 'plan.json'));
        execFileSync('mkfifo', [path.join(planDir, 'plan.json')]);
      }, 'summary_not_readable'],
      ['the plan is a link', (): void => {
        fs.rmSync(path.join(planDir, 'plan.json'));
        fs.symlinkSync(path.join(root, 'code.txt'), path.join(planDir, 'plan.json'));
      }, 'summary_not_readable'],
      ['the plan is a folder', (): void => {
        fs.rmSync(path.join(planDir, 'plan.json'));
        fs.mkdirSync(path.join(planDir, 'plan.json'));
      }, 'summary_not_readable'],
      ['the plan is huge', (): void => fs.truncateSync(path.join(planDir, 'plan.json'), 17 * 1024 * 1024), 'summary_not_readable'],
    ])('leave the run as it is, with one warning, because %s', async (_label, prepare, reason) => {
      const runState = newRun();
      const main = git('rev-parse', 'main');
      prepare(runState);
      const result = await run(runState);
      expect(result).toMatchObject({ status: 'completed', run_status: 'completed' });
      const ours = (result.warnings ?? []).filter((warning) => warning.startsWith('A save'));
      expect(ours).toHaveLength(1);
      expect(warnings(runState)).toEqual([`save_not_written ${reason}`]);
      const record = fs.readFileSync(runState.statePath, 'utf-8') + fs.readFileSync(runState.eventsPath, 'utf-8');
      for (const text of [MARKER, dir, os.hostname()]) expect(record + ours.join()).not.toContain(text);
      process.env.PATH = savedEnv.PATH;
      if (fs.existsSync(path.join(root, '.git'))) expect(git('rev-parse', 'main')).toBe(main);
    });

    it('do not when the run\'s ID, from before IDs were checked, can be no ref', async () => {
      const runState = newRun();
      const oldId = runState.runId.replace(PLAN, 'Acme_Widgets.7');
      const state = { ...saved(runState), run_id: oldId, plan_id: 'Acme_Widgets.7' };
      fs.writeFileSync(runState.statePath, JSON.stringify(state));
      const old = RunStateStore.load(planDir, oldId);
      expect((await run(old)).run_status).toBe('completed');
      expect(warnings(old)).toEqual(['save_not_written run_id_form']);
      expect(git('for-each-ref', 'refs/faber')).toBe('');
    });

    it('are still written without a plan or after the ref was deleted', async () => {
      fs.rmSync(path.join(planDir, 'plan.json'));
      during.test = () => git('update-ref', '-d', refOf(runState));
      const runState = newRun();
      const result = await run(runState);
      expect(result.warnings).toBeUndefined();
      expect(saves(runState)).toHaveLength(3);
      expect(git('ls-tree', '--name-only', tip(runState) ?? '').split('\n')).toEqual([suffixOf(runState), `state-${suffixOf(runState)}.json`]);
    });

    it('start as soon as there is a repository', async () => {
      fs.rmSync(path.join(root, '.git'), { recursive: true });
      during.test = () => gitIn(root, 'init', '-q');
      const runState = newRun();
      expect((await run(runState)).run_status).toBe('completed');
      expect(warnings(runState)).toEqual(['save_not_written no_repository']);
      expect(saves(runState)).toHaveLength(2);
    });

    it('do not stop the run when its caller throws at the warning', async () => {
      git('remote', 'remove', 'origin');
      const runState = newRun();
      const onWarning = (): void => { throw new Error(MARKER); };
      expect(await run(runState, { save: 'push', onWarning })).toMatchObject({ run_status: 'completed' });
      expect(warnings(runState)).toEqual(['save_not_pushed no_remote']);
      expect(saves(runState)).toHaveLength(3);
    });
  });

  it('hold no name of the machine', async () => {
    const runState = newRun();
    await run(runState, { save: 'push' });
    for (const save of saves(runState)) {
      const raw = git('cat-file', '-p', save) + git('ls-tree', '-r', save);
      for (const text of [os.hostname(), dir]) expect(raw).not.toContain(text);
      expect(JSON.stringify(stateIn(save, runState)) + JSON.stringify(eventsIn(save, runState))).not.toContain(os.hostname());
    }
  });
});
