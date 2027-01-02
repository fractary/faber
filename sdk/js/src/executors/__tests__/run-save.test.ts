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
import * as http from 'http';
import type { AddressInfo } from 'net';
import { execFileSync, spawn, spawnSync } from 'child_process';
import type { ChildProcess } from 'child_process';
import { jest } from '@jest/globals';
import { WorkflowExecutor } from '../workflow-executor.js';
import type { WorkflowExecuteOptions, WorkflowExecuteResult } from '../workflow-executor.js';
import { ExecutorRegistry } from '../registry.js';
import type { Executor, ExecutorResult } from '../types.js';
import { RunStateStore } from '../../state/run-state.js';
import { fetchRuns } from '../../state/run-fetch.js';
import { restoreRun } from '../../state/run-restore.js';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */

const MARKER = 'purple-walrus';
const PLAN = 'acme-widgets-7';
/** The server that comes with git is not in every package of it */
const HTTP_BACKEND = path.join(spawnSync('git', ['--exec-path'], { encoding: 'utf-8' }).stdout.trim(), 'git-http-backend');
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
  /** Every run that the test started */
  let running: Array<Promise<unknown>>;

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
    fs.writeFileSync(path.join(planDir, 'plan.json'), planText());
    statuses = [];
    during = {};
    ran = [];
    running = [];
  });

  afterEach(async () => {
    // A run that a failed test left would make its folder again
    await Promise.allSettled(running);
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }, 60_000);

  const newRun = (): RunStateStore =>
    RunStateStore.create(planDir, { planId: PLAN, workId: '7', workflowId: 'default', phases: workflow.phases });
  const planText = (): string => `${JSON.stringify({ id: PLAN, workflow: { phases: workflow.phases } })}\n`;
  const resumed = (runState: RunStateStore, folder = planDir): RunStateStore => RunStateStore.load(folder, runState.runId);
  const run = (runState: RunStateStore, options: Partial<WorkflowExecuteOptions> = {}): Promise<WorkflowExecuteResult> => {
    const registry = new ExecutorRegistry();
    registry.register('claude-agent', () => agent);
    const result = new WorkflowExecutor(registry).execute(workflow, { workId: '7', workingDirectory: root, runState, save: 'local', ...options });
    running.push(result);
    return result;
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
      ['a hook of the project stops it', (): void => fs.writeFileSync(path.join(root, '.git', 'hooks', 'pre-push'), `#!/bin/sh\necho ${MARKER}\nexit 1\n`, { mode: 0o755 }), 'push_refused'],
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
      // The second push is the one after the first step
      fs.writeFileSync(path.join(remote, 'hooks', 'pre-receive'), `#!/bin/sh\necho x >> '${counter}'\nn=$(wc -l < '${counter}')\n[ "$n" -ne 2 ]\n`, { mode: 0o755 });
      const runState = newRun();
      const result = await run(runState, { save: 'required' });
      expect(result.run_status).toBe('completed');
      expect(warnings(runState)).toEqual(['save_not_pushed push_refused']);
    });

    it('keep a retry and an on_failure command from starting, and use up no retry', async () => {
      const handled = (on_failure: string): void => {
        workflow.phases.build = { enabled: true, max_retries: 3, steps: [{ id: 'code', name: 'Code', prompt: 'x', result_handling: { on_failure } }] };
        statuses = ['failure'];
        ran = [];
        during.code = () => fs.renameSync(remote, `${remote}.gone`);
      };
      handled('retry');
      const retried = newRun();
      const notHandled = async (runState: RunStateStore): Promise<void> => {
        expect(await run(runState, { save: 'required' })).toMatchObject({ status: 'failed', run_status: 'failed', error_code: 'save_required' });
        expect(ran).toEqual(['code']);
        expect(saved(runState)).toMatchObject({ error_code: 'save_required', phases: { build: { retry_count: 0 } } });
        expect(saved(runState)).not.toHaveProperty('failure_recoveries');
        expect(events(runState).map((event) => event.type)).not.toContain('step_retry');
        expect(events(runState).at(-2)).toMatchObject({ type: 'workflow_error', error: { code: 'save_required' } });
      };
      await notHandled(retried);

      fs.renameSync(`${remote}.gone`, remote);
      handled('/repair');
      const repaired = newRun();
      await notHandled(repaired);

      // The retry is still there for a resume
      fs.renameSync(`${remote}.gone`, remote);
      handled('retry');
      during = {};
      expect(await run(resumed(retried), { save: 'required' })).toMatchObject({ run_status: 'completed' });
      expect(ran).toEqual(['code', 'code', 'test']);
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

  describe('that another runner made', () => {
    /** The record on disk, byte for byte */
    const files = (runState: RunStateStore): string[] => [runState.statePath, runState.eventsPath].map((file) => fs.readFileSync(file, 'utf-8'));
    /** A start that is refused: no step ran, and neither the record nor a ref changed */
    async function refused(runState: RunStateStore, reason: string, options: Partial<WorkflowExecuteOptions> = {}): Promise<void> {
      const repo = options.workingDirectory ?? root;
      const state = (): unknown[] => [...files(runState), tip(runState, repo), fs.existsSync(remote) && tip(runState, remote)];
      const before = state();
      ran = [];
      const error: unknown = await run(runState, options).then(() => undefined, (thrown: unknown) => thrown);
      expect(error).toMatchObject({ name: 'RunNotStartedError', reason, message: expect.stringContaining(`Run ${runState.runId} was not started, and its record here is unchanged: `) });
      expect(ran).toEqual([]);
      expect(state()).toEqual(before);
    }
    const copyTo = (folder: string): string => {
      const copy = path.join(folder, '.fractary', 'faber', 'runs', PLAN);
      fs.cpSync(planDir, copy, { recursive: true });
      return copy;
    };
    const stopped = async (save: 'local' | 'push' | 'required'): Promise<RunStateStore> => {
      statuses = ['success', 'failure'];
      const runState = newRun();
      await run(runState, { save });
      expect(saved(runState).status).toBe('failed');
      return runState;
    };

    it.each(['local', 'push', 'required'] as const)('keep a copy from before them from starting: %s', async (save) => {
      const runState = await stopped(save);
      const linked = path.join(dir, 'linked');
      git('worktree', 'add', '-q', '--detach', linked);
      const copy = copyTo(linked);
      expect(await run(resumed(runState), { save })).toMatchObject({ run_status: 'completed' });
      await refused(resumed(runState, copy), 'copy_behind', { save, workingDirectory: linked });
      // A log that says something else is no better, and the error says what it is
      fs.copyFileSync(runState.statePath, path.join(copy, path.basename(runState.statePath)));
      fs.writeFileSync(path.join(copy, suffixOf(runState), 'events.jsonl'), fs.readFileSync(runState.eventsPath, 'utf-8').replace('"started"', '"stARTed"'));
      await refused(resumed(runState, copy), 'copy_differs', { save, workingDirectory: linked });
      // The whole log is one to go on from, also with more lines
      fs.copyFileSync(runState.eventsPath, path.join(copy, suffixOf(runState), 'events.jsonl'));
      fs.appendFileSync(path.join(copy, suffixOf(runState), 'events.jsonl'), '{"event_id":99}\n');
      expect(await run(resumed(runState, copy), { save, workingDirectory: linked })).toMatchObject({ run_status: 'completed' });
    });

    it.each<[string, (log: string) => string, string?]>([
      ['has the line breaks of another system', (log): string => log.replace(/\n/g, '\r\n')],
      ['lost the line break at its end', (log): string => log.trimEnd()],
      ['has both', (log): string => log.trimEnd().replace(/\n/g, '\r\n')],
      ['has more lines', (log): string => `${log}{"event_id":99}\n{"cut`],
      // The clock of this machine can be behind, and no clock says what was done
      ['has more lines and a state with an old clock beside it', (log): string => `${log}{"event_id":99}\n{"cut`, '2020-01-01T00:00:00.000Z'],
      ['is the same and has a state with an old clock beside it', (log): string => log, '2020-01-01T00:00:00.000Z'],
      ['is the same and has a state without a clock beside it', (log): string => log, 'none'],
    ])('do not keep a log from going on that %s', async (_label, change, clock = '') => {
      const runState = await stopped('push');
      fs.writeFileSync(runState.eventsPath, change(fs.readFileSync(runState.eventsPath, 'utf-8')));
      // Written again with other spaces and another order, the state is still the same
      const { updated_at: time, ...rest } = saved(runState);
      fs.writeFileSync(runState.statePath, JSON.stringify({ updated_at: clock || time, ...rest }));
      expect(await run(resumed(runState), { save: 'push' })).toMatchObject({ run_status: 'completed' });
      expect(inSave(tip(runState, remote) ?? '', `${suffixOf(runState)}/events.jsonl`)).toBe(fs.readFileSync(runState.eventsPath, 'utf-8'));
    });

    /** The state as it was before the first step completed */
    const before = (runState: RunStateStore): void => {
      const state = saved(runState);
      for (const phase of Object.values<any>(state.phases)) {
        for (const id of Object.keys(phase.steps)) phase.steps[id] = { status: 'pending' };
      }
      fs.writeFileSync(runState.statePath, JSON.stringify({ ...state, steps_completed: [], updated_at: '2020-01-01T00:00:00.000Z' }));
    };

    it.each<[string, (state: any) => void]>([
      ['completed the failed step and started the one before again', (state): void => {
        const [first, failed] = Object.values<any>(state.phases).flatMap((phase) => Object.values<any>(phase.steps));
        first.status = 'in_progress';
        failed.status = 'completed';
      }],
      ['set a phase back', (state): void => { Object.values<any>(state.phases).filter((phase) => phase.enabled !== false)[0].status = 'in_progress'; }],
    ])('do not keep a record from going on in which a session %s', async (_label, change) => {
      const runState = await stopped('local');
      const state = { ...saved(runState), updated_at: new Date().toISOString(), writer: { name: 'session', version: '1' } };
      change(state);
      fs.writeFileSync(runState.statePath, JSON.stringify(state));
      expect(await run(resumed(runState))).toMatchObject({ run_status: 'completed' });
    });

    it.each<[string, (runState: RunStateStore) => void]>([
      ['lost its last line', (runState): void => fs.writeFileSync(runState.eventsPath, fs.readFileSync(runState.eventsPath, 'utf-8').split('\n').slice(0, -2).join('\n'))],
      ['is gone', (runState): void => fs.rmSync(path.dirname(runState.eventsPath), { recursive: true })],
      ['has an older state beside it', before],
    ])('hold the whole record when the log here %s, and the error says how to get it', async (_label, change) => {
      const runState = await stopped('local');
      const whole = [runState.statePath, runState.eventsPath].map((file) => fs.readFileSync(file, 'utf-8'));
      change(runState);
      const error = await run(resumed(runState)).then(() => undefined, (thrown: Error) => thrown);
      expect(error).toMatchObject({ reason: 'copy_behind' });
      expect(error?.message).toContain(`older than the last save`);
      expect(error?.message).not.toContain('another runner');
      // The ID alone does not lead to this folder from where the test runs
      expect(error?.message).toContain(`\`fractary-faber workflow-execute ${path.join(planDir, 'plan.json')} --resume ${runState.runId} --restore\``);
      expect(ran).toEqual(['code', 'test']);
      await restoreRun({ runId: runState.runId, planDir, workingDirectory: root, mode: 'local', replace: true });
      expect([runState.statePath, runState.eventsPath].map((file) => fs.readFileSync(file, 'utf-8'))).toEqual(whole);
      expect(await run(resumed(runState))).toMatchObject({ run_status: 'completed' });
    });

    it('hold the state when the one here is older and the log here has more lines, which stay', async () => {
      const runState = await stopped('local');
      const state = fs.readFileSync(runState.statePath, 'utf-8');
      before(runState);
      fs.appendFileSync(runState.eventsPath, '{"event_id":99}\n');
      const log = fs.readFileSync(runState.eventsPath, 'utf-8');
      await refused(resumed(runState), 'copy_behind');
      // Git holds the older one, so nothing is lost
      git('add', '-f', runState.statePath);
      git('-c', 'user.name=x', '-c', 'user.email=x@acme.invalid', 'commit', '-q', '-m', 'an old state');
      await restoreRun({ runId: runState.runId, planDir, workingDirectory: root, mode: 'local' });
      expect(files(runState)).toEqual([state, log]);
      expect(await run(resumed(runState))).toMatchObject({ run_status: 'completed' });
      expect(ran).toEqual(['test']);
    });

    it.each<[string, (ref: string) => void]>([
      ['lost', (ref): void => void git('update-ref', '-d', ref)],
      ['broken', (ref): void => fs.writeFileSync(path.join(root, '.git', ref), 'garbage\n')],
    ])('are fetched when the ref here is %s, as the error says', async (what, change) => {
      const runState = await stopped('push');
      change(refOf(runState));
      const error = await run(resumed(runState), { save: 'push' }).then(() => undefined, (thrown: Error) => thrown);
      expect(error).toMatchObject({ reason: 'remote_ahead' });
      expect(error?.message).toContain(`\`fractary-faber runs fetch ${runState.runId}\``);
      if (what === 'broken') {
        expect(error?.message).toContain('Delete it');
        fs.rmSync(path.join(root, '.git', refOf(runState)));
      }
      expect(await fetchRuns(root, [runState.runId])).toEqual([{ run_id: runState.runId, status: 'new' }]);
      expect(await run(resumed(runState), { save: 'push' })).toMatchObject({ run_status: 'completed' });
    });

    it('are not taken for another runner\'s when git does not say how two saves stand to each other', async () => {
      const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
      fs.mkdirSync(path.join(dir, 'bin'));
      const fail = (what: string): void => fs.writeFileSync(path.join(dir, 'bin', 'git'), `#!/bin/bash\ncase "$*" in ${what}) exit 128;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
      for (const what of ['*merge-base*', '*cat-file\\ -e*']) {
        statuses = ['success', 'failure'];
        const runState = newRun();
        await run(runState, { save: 'push' });
        statuses = ['failure'];
        // The remote stays behind
        await run(resumed(runState), { save: 'local' });
        const before = process.env.PATH;
        fail(what);
        process.env.PATH = `${path.join(dir, 'bin')}:${before}`;
        statuses = ['failure'];
        const from = events(runState).length;
        expect(await run(resumed(runState), { save: 'push' })).toMatchObject({ run_status: 'failed' });
        expect(saved(runState)).not.toHaveProperty('error_code');
        expect(events(runState)[from + 1].metadata).toEqual({ code: 'save_not_pushed', reason: 'push_failed' });
        // A hook stops the push, and then the same question has no answer
        fs.writeFileSync(path.join(root, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        statuses = ['failure'];
        expect(await run(resumed(runState), { save: 'push' })).toMatchObject({ run_status: 'failed' });
        expect(saved(runState)).not.toHaveProperty('error_code');
        expect(await run(resumed(runState), { save: 'required' })).toMatchObject({ error_code: 'save_required' });
        fs.rmSync(path.join(root, '.git', 'hooks', 'pre-push'));
        process.env.PATH = before;
      }
    });

    it.each(['push', 'required'] as const)('keep a clone that lacks them from starting, however often it is asked: %s', async (save) => {
      const runState = await stopped('push');
      const clone = path.join(dir, 'clone');
      gitIn(dir, 'clone', '-q', `file://${remote}`, clone);
      const copy = copyTo(clone);
      for (let i = 0; i < 3; i++) await refused(resumed(runState, copy), 'remote_ahead', { save, workingDirectory: clone });
      // With the saves, the same copy goes on
      gitIn(clone, 'fetch', '-q', 'origin', 'refs/faber/runs/*:refs/faber/runs/*');
      expect(await run(resumed(runState, copy), { save, workingDirectory: clone })).toMatchObject({ run_status: 'completed' });
      // And now the first repository is behind, with a save of its own that the other's continues
      await refused(resumed(runState), 'remote_ahead', { save });
    });

    it('keep a runner that they stopped from starting again, in every mode and without one', async () => {
      const runState = newRun();
      during.test = () => {
        const last = tip(runState) ?? '';
        const other = gitIn(root, '-c', 'user.name=x', '-c', 'user.email=x@y.invalid', 'commit-tree', `${last}^{tree}`, '-p', last, '-m', 'other');
        git('update-ref', refOf(runState), other);
      };
      expect(await run(runState)).toMatchObject({ error_code: 'other_runner' });
      during = {};
      for (const save of ['local', 'push', 'required', undefined] as const) await refused(resumed(runState), 'copy_refused', { save });
    });

    it('count also when a push goes to another address than a fetch', async () => {
      const runState = await stopped('push');
      git('config', 'remote.origin.pushurl', remote);
      git('config', 'remote.origin.url', path.join(dir, 'nowhere.git'));
      const last = tip(runState) ?? '';
      const other = gitIn(root, '-c', 'user.name=x', '-c', 'user.email=x@y.invalid', 'commit-tree', `${last}^{tree}`, '-p', last, '-m', 'other');
      git('push', '-q', 'origin', `${other}:${refOf(runState)}`);
      await refused(resumed(runState), 'remote_ahead', { save: 'push' });
    });

    it('are not known when the remote cannot be asked: `push` warns and goes on, `required` stops', async () => {
      const runState = await stopped('push');
      fs.renameSync(remote, `${remote}.gone`);
      const before = events(runState).length;
      expect(await run(resumed(runState), { save: 'required' })).toMatchObject({ error_code: 'save_required' });
      expect(await run(resumed(runState), { save: 'push' })).toMatchObject({ run_status: 'completed' });
      const added = events(runState).slice(before);
      expect(added.slice(0, 2)).toMatchObject([{ type: 'workflow_resumed' }, { metadata: { code: 'save_not_pushed', reason: 'push_failed' } }]);
      expect(added.filter((event) => event.type === 'warning')).toHaveLength(2);
    });

    it('can be written between the load of a record and the start', async () => {
      const runState = await stopped('local');
      const loaded = resumed(runState);
      await run(resumed(runState));
      await refused(loaded, 'record_changed');
    });

    describe('while it is alive on this machine', () => {
      let other: ChildProcess;
      beforeEach(() => {
        other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      });
      afterEach(async () => {
        if (other.exitCode !== null || other.signalCode !== null) return;
        const gone = new Promise((resolve) => other.once('exit', resolve));
        other.kill('SIGKILL');
        await gone;
      });
      const write = (runState: RunStateStore, text: string): void => {
        fs.mkdirSync(path.dirname(aliveFile(runState)), { recursive: true });
        fs.writeFileSync(aliveFile(runState), text);
      };
      const of = (host: string, pid: unknown): string => JSON.stringify({ host, pid, updated_at: '2030-01-01T00:00:00.000Z' });

      it.each(['local', 'push', 'required'] as const)('keep a second one from starting, in the same tree and in another: %s', async (save) => {
        const runState = await stopped(save);
        const text = of(os.hostname(), other.pid);
        write(runState, text);
        const linked = path.join(dir, 'linked');
        git('worktree', 'add', '-q', '--detach', linked);
        await refused(resumed(runState), 'runner_alive', { save });
        await refused(resumed(runState, copyTo(linked)), 'runner_alive', { save, workingDirectory: linked });
        expect(fs.readFileSync(aliveFile(runState), 'utf-8')).toBe(text);

        const gone = new Promise((resolve) => other.once('exit', resolve));
        other.kill('SIGKILL');
        await gone;
        expect(await run(resumed(runState), { save })).toMatchObject({ run_status: 'completed' });
        expect(fs.readdirSync(path.dirname(aliveFile(runState)))).toEqual([]);
        const ids = events(runState).map((event) => event.event_id);
        expect(ids).toEqual(ids.map((_id, i) => i + 1));
      });

      it('take over a file that names no such process', async () => {
        for (const text of ['', 'x', 'null', '[]', of('elsewhere', other.pid), of(os.hostname(), -1), of(os.hostname(), 0), of(os.hostname(), String(other.pid)), of(os.hostname(), process.pid)]) {
          const runState = newRun();
          write(runState, text);
          let seen: any;
          during.code = () => {
            seen = JSON.parse(fs.readFileSync(aliveFile(runState), 'utf-8'));
          };
          expect(await run(runState)).toMatchObject({ run_status: 'completed' });
          expect(seen).toMatchObject({ host: os.hostname(), pid: process.pid });
          expect(fs.readdirSync(path.dirname(aliveFile(runState)))).toEqual([]);
        }
      });
    });
  });

  describe('when a step removes the worktree it works in', () => {
    it.each(['local', 'push'] as const)('go on to the end of the run, with the whole log: %s', async (save) => {
      // Inside the main checkout, so that the folder is in another worktree once its own is gone
      const linked = path.join(root, 'trees', 'linked');
      git('worktree', 'add', '-q', '--detach', linked);
      const work = commit(linked, 'work');
      const folder = path.join(linked, '.fractary', 'faber', 'runs', PLAN);
      fs.cpSync(planDir, folder, { recursive: true });
      const runState = RunStateStore.create(folder, { planId: PLAN, workId: '7', workflowId: 'default', phases: workflow.phases });
      during.code = () => git('worktree', 'remove', '--force', linked);
      const result = await run(runState, { save, workingDirectory: linked });
      expect(result).toMatchObject({ run_status: 'completed' });
      expect(warnings(runState)).toEqual([]);
      const all = saves(runState);
      expect(all).toHaveLength(3);
      for (const save of all) expect(parents(save).at(-1)).toBe(work);
      expect(stateIn(all[2], runState)).toMatchObject({ status: 'completed', work: { commit: work, unsaved: null } });
      const log = eventsIn(all[2], runState);
      expect(log.map((event) => event.event_id)).toEqual(log.map((_event, i) => i + 1));
      expect(log[0].type).toBe('workflow_start');
      expect(log.at(-1).type).toBe('checkpoint');
      expect(inSave(all[2], 'plan.json')).toBe(planText());
      if (save === 'push') expect(tip(runState, remote)).toBe(all[2]);
      expect(fs.existsSync(aliveFile(runState))).toBe(false);
    });
  });

  describe('and a pre-push hook', () => {
    const hook = (text: string): void => fs.writeFileSync(path.join(root, '.git', 'hooks', 'pre-push'), `#!/bin/sh\n${text}`, { mode: 0o755 });
    /** Puts a save of another runner on the code host, past the hook */
    const ahead = (runState: RunStateStore): string => {
      const last = tip(runState) ?? '';
      const other = gitIn(root, '-c', 'user.name=x', '-c', 'user.email=x@y.invalid', 'commit-tree', `${last}^{tree}`, '-p', last, '-m', 'other');
      git('push', '-q', '--no-verify', 'origin', `${other}:${refOf(runState)}`);
      return other;
    };

    it('that leaves a program behind do not wait for it', async () => {
      hook(`sleep 30 &\necho $! >> '${path.join(dir, 'left')}'\n`);
      const runState = newRun();
      const started = Date.now();
      expect(await run(runState, { save: 'required' })).toMatchObject({ run_status: 'completed' });
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(warnings(runState)).toEqual([]);
      for (const pid of fs.readFileSync(path.join(dir, 'left'), 'utf-8').trim().split('\n')) process.kill(Number(pid), 'SIGKILL');
    });

    it('that prints a refusal take no word from it', async () => {
      hook('while read l s r x; do printf "!\\t$s:$r\\t[rejected] (non-fast-forward)\\n"; done; exit 1\n');
      const runState = newRun();
      expect(await run(runState, { save: 'push' })).toMatchObject({ run_status: 'completed' });
      expect(warnings(runState)).toEqual(['save_not_pushed push_refused']);
    });

    it.each(['exit 1\n', 'head -c 2000000 /dev/zero | tr "\\0" "x"; echo\n'])('that hides another runner still see it: %j', async (text) => {
      hook(text);
      const runState = newRun();
      let other = '';
      // Without a first push there is no ref to be ahead of
      during.test = () => {
        other = ahead(runState);
      };
      expect(await run(runState, { save: 'push' })).toMatchObject({ error_code: 'other_runner' });
      expect(tip(runState, remote)).toBe(other);
    });
  });

  it.each([['remote.origin.mirror', 'true'], ['push.gpgSign', 'true'], ['push.pushOption', 'ci.skip']])('are pushed with %s=%s in the config', async (key, value) => {
    git('config', key, value);
    const runState = newRun();
    await run(runState, { save: 'push' });
    expect(warnings(runState)).toEqual([]);
    expect(tip(runState, remote)).toBe(tip(runState));
    expect(gitIn(remote, 'for-each-ref', '--format=%(refname)').split('\n')).toEqual([refOf(runState), 'refs/heads/main']);
  });

  (fs.existsSync(HTTP_BACKEND) ? describe : describe.skip)('to a code host that wants a password', () => {
    let server: http.Server;
    /** An askpass program, set in one of the ways that git knows */
    const askpass = (how: string, answer: string): void => {
      const ask = path.join(dir, 'ask');
      fs.writeFileSync(ask, `#!/bin/sh\necho "$1" >> '${dir}/asked'\n${answer}\n`, { mode: 0o755 });
      if (how === 'core.askPass') git('config', how, ask);
      else process.env[how] = ask;
    };

    beforeEach(async () => {
      for (const name of ['GIT_ASKPASS', 'SSH_ASKPASS']) delete process.env[name];
      process.env.no_proxy = '127.0.0.1';
      gitIn(remote, 'config', 'http.receivepack', 'true');
      const password = `Basic ${Buffer.from(`jo:${MARKER}`).toString('base64')}`;
      server = http.createServer((request, response) => {
        if (request.headers.authorization !== password) {
          response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end();
          return;
        }
        // The server that comes with git is a CGI program
        const url = new URL(request.url ?? '/', 'http://localhost');
        const cgi = spawn(HTTP_BACKEND, [], {
          stdio: ['pipe', 'pipe', 'ignore'],
          env: {
            ...process.env, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'jo', REQUEST_METHOD: request.method, PATH_INFO: url.pathname,
            QUERY_STRING: url.search.slice(1), CONTENT_TYPE: request.headers['content-type'] ?? '', GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
            HTTP_CONTENT_ENCODING: String(request.headers['content-encoding'] ?? ''),
          },
        });
        cgi.on('error', () => response.writeHead(500).end());
        request.pipe(cgi.stdin);
        const parts: Buffer[] = [];
        cgi.stdout.on('data', (part: Buffer) => parts.push(part));
        cgi.on('close', () => {
          const all = Buffer.concat(parts);
          const end = all.indexOf('\r\n\r\n');
          const headers = all.subarray(0, end).toString().split('\r\n').map((line) => line.split(/: (.*)/));
          const status = headers.find(([name]) => name === 'Status')?.[1] ?? '200';
          response.writeHead(parseInt(status, 10), Object.fromEntries(headers.filter(([name]) => name !== 'Status').map(([name, value]) => [name, value])));
          response.end(all.subarray(end + 4));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      git('remote', 'set-url', 'origin', `http://jo@127.0.0.1:${(server.address() as AddressInfo).port}/${path.basename(remote)}`);
    });

    afterEach(async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    });

    it.each(['GIT_ASKPASS', 'SSH_ASKPASS', 'core.askPass'])('sign in with the program of %s', async (how) => {
      askpass(how, `echo ${MARKER}`);
      const runState = newRun();
      expect(await run(runState, { save: 'required' })).toMatchObject({ run_status: 'completed' });
      expect(warnings(runState)).toEqual([]);
      expect(tip(runState, remote)).toBe(tip(runState));
      expect(fs.readFileSync(path.join(dir, 'asked'), 'utf-8')).toContain('Password');
      expect(fs.readFileSync(runState.statePath, 'utf-8') + fs.readFileSync(runState.eventsPath, 'utf-8')).not.toContain(MARKER);
    });

    it('end a program that never answers at the time limit, and the run goes on', async () => {
      const pids = path.join(dir, 'pids');
      askpass('GIT_ASKPASS', `echo $$ >> '${pids}'\nexec sleep 60`);
      const runState = newRun();
      const started = Date.now();
      expect(await run(runState, { save: 'push', savePushTimeoutMs: 1000 })).toMatchObject({ run_status: 'completed' });
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(ran).toEqual(['code', 'test']);
      expect(warnings(runState)).toEqual(['save_not_pushed push_timeout']);
      // At the start, after each step and at the stop, and none of them is left
      const asked = fs.readFileSync(pids, 'utf-8').trim().split('\n');
      expect(asked).toHaveLength(4);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const left = spawnSync('ps', ['-o', 'stat=', '-p', asked.join(',')], { encoding: 'utf-8' }).stdout.split('\n');
      expect(left.filter((stat) => stat.trim() !== '' && !stat.trim().startsWith('Z'))).toEqual([]);
    }, 30_000);

    it('ask nobody at the terminal without such a program', async () => {
      const runState = newRun();
      expect(await run(runState, { save: 'push' })).toMatchObject({ run_status: 'completed' });
      expect(warnings(runState)).toEqual(['save_not_pushed push_failed']);
    });
  });

  it('wait once in each save point for a code host that never answers', async () => {
    const pids = path.join(dir, 'pids');
    during.code = () => git('config', 'remote.origin.receivepack', `echo $$ >> '${pids}'; exec sleep 60 #`);
    const runState = newRun();
    expect(await run(runState, { save: 'required', savePushTimeoutMs: 3000 })).toMatchObject({ error_code: 'save_required' });
    expect(ran).toEqual(['code']);
    // After the step, and at the stop
    expect(fs.readFileSync(pids, 'utf-8').trim().split('\n')).toHaveLength(2);
    expect(warnings(runState)).toEqual(['save_not_pushed push_timeout']);
  }, 30_000);

  it.each(['prepared', 'committed'])('leave no lock when git is stopped at its limit in a hook, and are written again: %s', async (state) => {
    fs.writeFileSync(path.join(root, '.git', 'hooks', 'reference-transaction'),
      `#!/bin/sh\ngrep -q ' refs/faber/runs/' || exit 0\nif [ "$1" = ${state} ] && mkdir '${dir}/once' 2>/dev/null; then sleep 30; fi\n`, { mode: 0o755 });
    const runState = newRun();
    expect(await run(runState)).toMatchObject({ run_status: 'completed' });
    expect(fs.readdirSync(path.join(root, '.git', 'refs', 'faber', 'runs'))).toEqual([runState.runId]);
    // Once the ref has moved, the save is there
    expect(warnings(runState)).toEqual(state === 'prepared' ? ['save_not_written git_failed'] : []);
    expect(saves(runState)).toHaveLength(state === 'prepared' ? 2 : 3);
    expect(stateIn(tip(runState) ?? '', runState).status).toBe('completed');
  }, 40_000);

  it('are pushed to a remote that only the worktree\'s own config has', async () => {
    git('remote', 'remove', 'origin');
    git('config', 'extensions.worktreeConfig', 'true');
    const linked = path.join(dir, 'linked');
    git('worktree', 'add', '-q', '--detach', linked);
    gitIn(linked, 'config', '--worktree', 'remote.origin.url', remote);
    const folder = path.join(linked, '.fractary', 'faber', 'runs', PLAN);
    fs.cpSync(planDir, folder, { recursive: true });
    const runState = RunStateStore.create(folder, { planId: PLAN, workId: '7', workflowId: 'default', phases: workflow.phases });
    expect(await run(runState, { save: 'push', workingDirectory: linked })).toMatchObject({ run_status: 'completed' });
    expect(warnings(runState)).toEqual([]);
    expect(tip(runState, remote)).toBe(tip(runState));
  });

  it('end a git that does not stop when it is asked to', async () => {
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
    fs.mkdirSync(path.join(dir, 'bin'));
    // It hangs once, at a question whose answer a save can do without
    fs.writeFileSync(path.join(dir, 'bin', 'git'), `#!/bin/bash\nif [[ "$*" == *status* && ! -e '${dir}/hung' ]]; then touch '${dir}/hung'; trap '' TERM; for i in $(seq 1 40); do sleep 1; done; fi\nexec '${real}' "$@"\n`, { mode: 0o755 });
    process.env.PATH = `${path.join(dir, 'bin')}:${process.env.PATH}`;
    const runState = newRun();
    const started = Date.now();
    expect(await run(runState)).toMatchObject({ run_status: 'completed' });
    expect(Date.now() - started).toBeLessThan(25_000);
    expect(stateIn(saves(runState)[0], runState).work.unsaved).toBeNull();
    expect(saved(runState).work.unsaved).toEqual(expect.any(Number));
  }, 60_000);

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

    it('can be taken although another start was killed while it took it', async () => {
      const runState = newRun();
      fs.mkdirSync(`${aliveFile(runState)}.lock`, { recursive: true });
      let there = false;
      during.code = () => {
        there = fs.existsSync(aliveFile(runState));
      };
      expect(await run(runState)).toMatchObject({ run_status: 'completed' });
      expect(there).toBe(true);
      expect(fs.readdirSync(path.dirname(aliveFile(runState)))).toEqual([]);
    }, 20_000);

    it('that is a folder stays one, and nothing is left beside it', async () => {
      const runState = newRun();
      fs.mkdirSync(aliveFile(runState), { recursive: true });
      expect(await run(runState)).toMatchObject({ run_status: 'completed' });
      expect(fs.readdirSync(path.dirname(aliveFile(runState)))).toEqual([path.basename(aliveFile(runState))]);
      expect(fs.statSync(aliveFile(runState)).isDirectory()).toBe(true);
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
