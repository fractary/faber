/**
 * The real commands carry a run from one machine to another: `runs fetch` brings its
 * ref, and `workflow-execute --resume` writes its record from there and goes on.
 *
 * Each clone of one bare repository in the test's own folder stands for a machine. The
 * steps are shell commands. No network is used.
 */

import { execFileSync, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { jest } from '@jest/globals';
import Ajv from 'ajv';
import { createRunsCommand } from '../../runs.js';
import { createWorkflowExecuteCommand } from '../index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const MARKER = 'purple-walrus';
const PLAN = 'acme-widgets-7';
const RUNS = path.join('.fractary', 'faber', 'runs');

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'));
const ajv = new Ajv({ strict: true, allowUnionTypes: true, validateFormats: false });
const validateState = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'state.schema.json')));
const validateEvent = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'event.schema.json')));

describe('a run on another machine', () => {
  const originalCwd = process.cwd();
  let savedEnv: NodeJS.ProcessEnv;
  let dir: string;
  let remote: string;
  /** The first machine */
  let first: string;

  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (cwd: string, message: string) => git(cwd, '-c', 'user.name=Jo', '-c', 'user.email=jo@acme.invalid', 'commit', '-q', '--allow-empty', '-m', message);

  /** A command as if it was typed in a folder, with the first exit code it asks for and what it printed */
  async function inFolder(cwd: string, run: () => Promise<unknown>) {
    process.chdir(cwd);
    for (const mock of [process.exit, console.log, console.error]) jest.mocked(mock).mockClear();
    await run();
    const lines = (stream: 'log' | 'error') => jest.mocked(console[stream]).mock.calls.map((call) => call.join(' '));
    return { code: jest.mocked(process.exit).mock.calls[0]?.[0] ?? 0, out: lines('log').join('\n'), err: lines('error') };
  }
  const execute = (cwd: string, ...args: string[]) => inFolder(cwd, () => createWorkflowExecuteCommand().parseAsync(args, { from: 'user' }));
  const runs = (cwd: string, ...args: string[]) => inFolder(cwd, () => createRunsCommand().parseAsync(args, { from: 'user' }));

  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.FABER_RUNS_SAVE = 'push';
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-cli-restore-')));
    remote = path.join(dir, `${MARKER}-remote.git`);
    first = path.join(dir, 'first');
    git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    git(dir, 'init', '-q', '-b', 'main', first);
    git(first, 'remote', 'add', 'origin', remote);
    commit(first, 'first');
    git(first, 'push', '-q', 'origin', 'main');
    jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.chdir(originalCwd);
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const clone = (name: string) => {
    const root = path.join(dir, name);
    git(dir, 'clone', '-q', `file://${remote}`, root);
    return root;
  };
  const folder = (root: string) => path.join(root, RUNS, PLAN);

  /** A plan of four steps, each of which writes its name beside the clones */
  function writePlan(root: string, last = `test -e ${path.join(dir, 'fixed')}`, autonomy?: unknown): string {
    const off = { enabled: false, steps: [] };
    const step = (id: string, command = 'true') => ({ id, name: id, prompt: `!echo ${id} >> ${path.join(dir, 'ran')} && ${command}` });
    const plan = {
      id: PLAN,
      source: { work_id: '7' },
      items: [{ work_id: '7', issue: { number: 7, title: 'Add an export button' }, branch: { name: 'feature/7', status: 'new' } }],
      workflow: {
        id: 'carried',
        phases: { frame: off, architect: off, build: { enabled: true, steps: [step('one'), step('two'), step('three')] }, evaluate: { enabled: true, steps: [step('four', last)] }, release: off },
        ...(autonomy !== undefined && { autonomy }),
      },
    };
    fs.mkdirSync(folder(root), { recursive: true });
    fs.writeFileSync(path.join(folder(root), 'plan.json'), JSON.stringify(plan, null, 2));
    return path.join(folder(root), 'plan.json');
  }
  const ran = () => fs.readFileSync(path.join(dir, 'ran'), 'utf-8').trim().split('\n');
  const runIdOf = (root: string): string => {
    const [name, ...others] = fs.readdirSync(folder(root)).filter((each) => each.startsWith('state-'));
    expect(others).toEqual([]);
    return `${PLAN}-run-${name.slice('state-'.length, -'.json'.length)}`;
  };
  /** The record in a working tree, and the one in the newest save, both checked */
  function record(root: string, runId: string) {
    const suffix = runId.split('-run-')[1];
    const parse = (read: (name: string) => string) => {
      const state = JSON.parse(read(`state-${suffix}.json`));
      validateState(state);
      expect(validateState.errors ?? null).toBeNull();
      const events = read(`${suffix}/events.jsonl`).trimEnd().split('\n').map((line) => JSON.parse(line));
      for (const event of events) {
        validateEvent(event);
        expect({ event, errors: validateEvent.errors ?? null }).toEqual({ event, errors: null });
      }
      expect(events.map((event) => event.event_id)).toEqual(events.map((_event, i) => i + 1));
      return { state, events };
    };
    const onDisk = fs.existsSync(path.join(folder(root), `state-${suffix}.json`)) ? parse((name) => fs.readFileSync(path.join(folder(root), name), 'utf-8')) : undefined;
    return { onDisk, saved: parse((name) => execFileSync('git', ['show', `refs/faber/runs/${runId}:${name}`], { cwd: root, encoding: 'utf-8' })) };
  }
  /** The state and the log of the save that was made once so many steps were completed */
  const earlier = (root: string, runId: string, completed: number): string[] => {
    const suffix = runId.split('-run-')[1];
    return git(root, 'rev-list', '--first-parent', `refs/faber/runs/${runId}`).split('\n')
      .map((save) => [`state-${suffix}.json`, `${suffix}/events.jsonl`].map((name) => spawnSync('git', ['show', `${save}:${name}`], { cwd: root, encoding: 'utf-8' }).stdout))
      .find(([state]) => state !== '' && JSON.parse(state).steps_completed.length === completed) ?? [];
  };
  /** A run that stopped in its fourth step, and whose machine is gone */
  async function stoppedElsewhere(): Promise<string> {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    expect(record(first, runId).onDisk?.state.status).toBe('failed');
    fs.rmSync(first, { recursive: true });
    return runId;
  }
  /** What a working tree, its refs and the remote are */
  const snapshot = (root: string) => [
    execFileSync('find', ['.', '-path', './.git', '-prune', '-o', '-type', 'f', '-print'], { cwd: root, encoding: 'utf-8' }).split('\n').filter(Boolean).sort()
      .map((file) => [file, fs.readFileSync(path.join(root, file), 'utf-8')]),
    git(root, 'for-each-ref'), git(remote, 'for-each-ref'),
  ];

  it('that ended, and whose clone is deleted, has its final status in the ref after `runs fetch`', async () => {
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    fs.rmSync(first, { recursive: true });
    const second = clone('second');
    expect(await runs(second, 'fetch')).toMatchObject({ code: 0, out: `${runId}: new here` });
    expect(record(second, runId)).toMatchObject({ onDisk: undefined, saved: { state: { status: 'completed' } } });
    expect(fs.existsSync(path.join(second, '.fractary'))).toBe(false);

    // It is complete, so there is nothing to go on with, and nothing is written
    const before = snapshot(second);
    expect(await execute(second, '--resume', runId)).toMatchObject({ code: 1, err: [expect.stringContaining('already completed')] });
    expect(snapshot(second)).toEqual(before);
  });

  it('that stopped after its third step goes on at the fourth, without a plan path, and ends completed', async () => {
    const runId = await stoppedElsewhere();
    const second = clone('second');
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    await runs(second, 'fetch', runId);
    fs.rmSync(path.join(dir, 'ran'));
    const { code, out } = await execute(second, '--resume', runId);
    expect(code).toBe(0);
    expect(out.split('\n').filter((line) => line.includes('restored from its last save'))).toHaveLength(1);
    expect(ran()).toEqual(['four']);
    const { onDisk, saved } = record(second, runId);
    expect(onDisk).toEqual(saved);
    expect(onDisk?.state).toMatchObject({ status: 'completed', run_id: runId });
    expect(onDisk?.events.map((event) => event.type)).toContain('workflow_resumed');
    expect(git(remote, 'rev-parse', `refs/faber/runs/${runId}`)).toBe(git(second, 'rev-parse', `refs/faber/runs/${runId}`));
  });

  it('prints the result only with --json', async () => {
    const runId = await stoppedElsewhere();
    const second = clone('second');
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    await runs(second, 'fetch');
    const { out, err } = await execute(second, '--resume', runId, '--json');
    expect(JSON.parse(out)).toMatchObject({ status: 'success', data: { run_status: 'completed', run_id: runId } });
    expect(err).toEqual([expect.stringContaining('restored from its last save')]);
  });

  it('is refused for a second runner, here and on the other machine', async () => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const second = clone('second');
    await runs(second, 'fetch');
    await execute(second, '--resume', runId);
    expect(record(second, runId).onDisk?.state.status).toBe('failed');
    // The other machine has a newer save now
    let before = snapshot(first);
    const behind = await execute(first, '--resume', runId);
    expect(behind).toMatchObject({ code: 1, err: [expect.stringContaining(`fractary-faber runs fetch ${runId}`)] });
    expect(snapshot(first)).toEqual(before);

    const runner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      fs.rmSync(path.join(second, RUNS), { recursive: true });
      fs.writeFileSync(path.join(second, '.git', 'faber', 'runs', `${runId}.alive`), JSON.stringify({ host: os.hostname(), pid: runner.pid }));
      before = snapshot(second);
      for (const options of [[], ['--restore'], ['--json']]) {
        const refused = await execute(second, '--resume', runId, ...options);
        expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining(`process ${runner.pid}`)] });
        if (options[0] === '--json') expect(JSON.parse(refused.err[0])).toMatchObject({ status: 'error' });
      }
      expect(snapshot(second)).toEqual(before);
    } finally {
      const gone = new Promise((resolve) => runner.once('exit', resolve));
      runner.kill('SIGKILL');
      await gone;
    }
  });

  it('is taken from its last save when the record here is older, or when `--restore` asks for it', async () => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const suffix = runId.split('-run-')[1];
    const log = path.join(folder(first), suffix, 'events.jsonl');
    const whole = fs.readFileSync(log, 'utf-8');
    fs.writeFileSync(log, earlier(first, runId, 1)[1]);
    const { code, out } = await execute(first, '--resume', runId);
    expect(code).toBe(1);
    expect(out).toContain('restored from its last save');
    expect(out).toContain('Workflow failed');
    record(first, runId);

    fs.writeFileSync(log, whole.replace('"started"', '"stARTed"'));
    const before = snapshot(first);
    expect(await execute(first, '--resume', runId)).toMatchObject({ code: 1, err: [expect.stringContaining(`--resume ${runId} --restore`)] });
    expect(snapshot(first)).toEqual(before);
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    const replaced = await execute(first, '--resume', runId, '--restore');
    expect(replaced.out).toContain(path.join(RUNS, PLAN, suffix, 'detail', 'replaced', '1'));
    expect(fs.readFileSync(path.join(folder(first), suffix, 'detail', 'replaced', '1', 'events.jsonl'), 'utf-8')).toContain('stARTed');
    expect(record(first, runId).onDisk?.state.status).toBe('completed');
  });

  it('waits for an approval there too, and the hints have no plan path', async () => {
    const waiting = await execute(first, writePlan(first, 'true', { level: 'guarded', require_approval_for: ['four'] }));
    const runId = runIdOf(first);
    expect(waiting).toMatchObject({ code: 3 });
    expect(waiting.out).toContain(`To approve and continue: fractary-faber workflow-execute --resume ${runId} --approve four`);
    const second = clone('second');
    await runs(second, 'fetch');
    const before = snapshot(second);
    expect(await execute(second, '--resume', runId, '--approve', 'three')).toMatchObject({ code: 1, err: [expect.stringContaining('waiting for approval of four, not three')] });
    expect(snapshot(second)).toEqual(before);
    expect(await execute(second, '--resume', runId, '--approve', 'four')).toMatchObject({ code: 0 });
    expect(record(second, runId).onDisk?.state.status).toBe('completed');
  });

  it('has a hint that finds the plan: short for one in this project, and with the path for another', async () => {
    const planPath = writePlan(first);
    expect((await execute(first, planPath)).out).toContain(`To resume: fractary-faber workflow-execute --resume ${runIdOf(first)}`);
    const second = clone('second');
    expect((await execute(second, planPath, '--resume', runIdOf(first))).out).toContain(`To resume: fractary-faber workflow-execute ${planPath} --resume ${runIdOf(first)}`);
  });

  /** What a printed hint does when it is typed in the folder where it was printed */
  async function follow(cwd: string, text: string, option = '') {
    const hint = text.split(/[`\n]/).find((part) => /workflow-execute .*--resume/.test(part) && part.includes(option)) ?? '';
    const words = [...hint.slice(hint.indexOf('workflow-execute') + 'workflow-execute'.length).matchAll(/'([^']*)'|(\S+)/g)].map(([, quoted, word]) => quoted ?? word);
    return execute(cwd, ...words);
  }
  const statesIn = (planDir: string) => (fs.existsSync(planDir) ? fs.readdirSync(planDir).filter((name) => name.startsWith('state-')) : []);

  describe('is written only where it is, or where a person asked for it:', () => {
    /** A run that stopped in a linked worktree, and was started from the main checkout */
    async function inWorktree() {
      const linked = path.join(dir, 'linked tree');
      git(first, 'worktree', 'add', '-q', '-b', 'feature/7', linked);
      const planPath = writePlan(linked);
      await execute(first, planPath);
      return { linked, planPath, runId: runIdOf(linked), log: path.join(folder(linked), runIdOf(linked).split('-run-')[1], 'events.jsonl') };
    }

    it('not in this checkout when another worktree has it', async () => {
      const { linked, planPath, runId } = await inWorktree();
      fs.writeFileSync(path.join(dir, 'fixed'), '');
      const before = snapshot(first);
      for (const options of [[], ['--restore'], ['--dry-run'], ['--json']]) {
        const refused = await execute(first, '--resume', runId, ...options);
        expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining(linked)] });
      }
      expect(snapshot(first)).toEqual(before);
      const { err } = await execute(first, '--resume', runId);
      expect(err[0]).toContain(planPath);
      expect(await execute(first, planPath, '--resume', runId)).toMatchObject({ code: 0 });
      expect(snapshot(first)[0]).toEqual(before[0]);
      expect(record(linked, runId).onDisk?.state.status).toBe('completed');
      expect(path.dirname(planPath)).toBe(folder(linked));
    });

    it('in the worktree when its hint is typed in the main checkout', async () => {
      const { linked, planPath, runId, log } = await inWorktree();
      fs.writeFileSync(log, fs.readFileSync(log, 'utf-8').replace('"started"', '"stARTed"'));
      fs.writeFileSync(path.join(dir, 'fixed'), '');
      const refused = await execute(first, planPath, '--resume', runId);
      const { code, out } = await follow(first, refused.err[0], '--restore');
      expect(code).toBe(0);
      // The line says where the run is now
      expect(out).toContain(folder(linked));
      expect(record(linked, runId).onDisk?.state.status).toBe('completed');
      expect(statesIn(folder(first))).toEqual([]);
    });

    it('in a folder outside the runs folder, when its hint is typed', async () => {
      const own = path.join(first, 'plans', 'one');
      fs.mkdirSync(path.dirname(own), { recursive: true });
      fs.renameSync(path.dirname(writePlan(first)), own);
      const { out } = await execute(first, 'plans/one/plan.json');
      const [name] = statesIn(own);
      const runId = `${PLAN}-run-${name.slice('state-'.length, -'.json'.length)}`;
      fs.writeFileSync(path.join(own, name), JSON.stringify({ ...readJson(path.join(own, name)), error_code: 'other_runner' }));
      const refused = await follow(first, out);
      expect(refused).toMatchObject({ code: 1, err: [expect.stringContaining('--restore')] });
      fs.writeFileSync(path.join(dir, 'fixed'), '');
      expect(await follow(first, refused.err[0], '--restore')).toMatchObject({ code: 0 });
      expect(readJson(path.join(own, name)).status).toBe('completed');
      expect(statesIn(folder(first))).toEqual([]);

      // The state is there, so the folder is the run's also without its plan
      fs.rmSync(path.join(own, 'plan.json'));
      expect(await execute(first, 'plans/one/plan.json', '--resume', runId, '--restore')).toMatchObject({ code: 0, out: expect.stringContaining(own) });
      expect(fs.existsSync(path.join(own, 'plan.json'))).toBe(true);
      expect(statesIn(folder(first))).toEqual([]);
    });

    it('in the worktree when the path there is given and nothing is left of it', async () => {
      const { linked, planPath, runId } = await inWorktree();
      fs.rmSync(path.join(linked, '.fractary'), { recursive: true });
      const before = [snapshot(first)[0], snapshot(linked)];
      expect(await execute(first, planPath, '--resume', runId, '--dry-run')).toMatchObject({ code: 0, out: expect.stringContaining(folder(linked)) });
      expect([snapshot(first)[0], snapshot(linked)]).toEqual(before);
      fs.writeFileSync(path.join(dir, 'fixed'), '');
      expect(await execute(first, path.relative(first, planPath), '--resume', runId)).toMatchObject({ code: 0, out: expect.stringContaining(folder(linked)) });
      expect(record(linked, runId).onDisk?.state.status).toBe('completed');
      expect(snapshot(first)[0]).toEqual(before[0]);
    });

    it('in this checkout when its path is given, as the refusal says, also when another worktree has it', async () => {
      const { linked, runId } = await inWorktree();
      const own = path.join(folder(first), 'plan.json');
      const refused = await execute(first, '--resume', runId);
      expect(refused.err[0]).toContain(own);
      fs.writeFileSync(path.join(dir, 'fixed'), '');
      expect(await execute(first, own, '--resume', runId)).toMatchObject({ code: 0, out: expect.stringContaining(folder(first)) });
      expect(record(first, runId).onDisk?.state.status).toBe('completed');
      expect(readJson(path.join(folder(linked), statesIn(folder(linked))[0])).status).toBe('failed');
    });

    it('not over an old copy in this checkout when a worktree went on with it', async () => {
      await execute(first, writePlan(first));
      const runId = runIdOf(first);
      git(first, 'add', '-A');
      commit(first, 'with the record');
      const linked = path.join(dir, 'linked');
      git(first, 'worktree', 'add', '-q', '-b', 'feature/7', linked);
      const third = path.join(dir, 'third');
      git(first, 'worktree', 'add', '-q', '-b', 'feature/8', third);
      await execute(linked, '--resume', runId);
      fs.writeFileSync(path.join(dir, 'fixed'), '');
      const before = snapshot(first);
      for (const options of [[], ['--restore'], ['--restore', '--dry-run'], ['--phase', 'evaluate', '--json']]) {
        const refused = await execute(first, '--resume', runId, ...options);
        expect(refused).toMatchObject({ code: 1, out: '' });
        // Each place that has it, and this one. What else was typed is not repeated, and not dropped
        for (const root of [linked, third, first]) expect(refused.err[0]).toContain(path.join(folder(root), 'plan.json'));
        expect(refused.err[0]).not.toContain('fractary-faber workflow-execute');
      }
      expect(snapshot(first)).toEqual(before);
      // There it goes on without a question, old copies elsewhere or not
      expect(await execute(linked, '--resume', runId)).toMatchObject({ code: 0 });
    });

    it('nowhere when nothing is at a path that is no place of the run', async () => {
      const { linked, runId } = await inWorktree();
      fs.rmSync(folder(linked), { recursive: true });
      const second = clone('second');
      const before = [first, linked, second].map(snapshot);
      const suffix = ['.fractary', 'faber', 'runs'];
      for (const given of [
        path.join(first, 'plans', 'one', 'plan.json'), path.join(linked, ...suffix, 'acme-widgets-8', 'plan.json'), path.join(linked, ...suffix, PLAN, 'other.json'),
        path.join(linked, 'none', ...suffix, PLAN, 'plan.json'), path.join(second, ...suffix, PLAN, 'plan.json'), path.join(dir, 'none', ...suffix, PLAN, 'plan.json'),
      ]) {
        for (const options of [[], ['--restore'], ['--dry-run'], ['--json']]) {
          const refused = await execute(first, given, '--resume', runId, ...options);
          expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining('No plan is at')] });
          expect(refused.err[0]).toContain('in the checkout where the run is to live');
        }
      }
      expect([first, linked, second].map(snapshot)).toEqual(before);
    });

    it('nowhere when the path is a folder, and one sentence says so', async () => {
      const planPath = writePlan(first);
      await execute(first, planPath);
      const before = snapshot(first);
      for (const args of [[folder(first)], [folder(first), '--resume', runIdOf(first)]]) {
        const refused = await execute(first, ...args);
        expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining(planPath)] });
        expect(refused.err[0]).toContain('is a folder');
      }
      expect(snapshot(first)).toEqual(before);
    });

    it('in another clone only with the ref that is there: the hint says where to fetch it', async () => {
      await execute(first, writePlan(first));
      const runId = runIdOf(first);
      const second = clone('second');
      const planPath = writePlan(second);
      const refused = await execute(first, planPath, '--resume', runId);
      expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining(`\`fractary-faber runs fetch ${runId}\` in the folder ${second}`)] });
      expect((await execute(second, '--resume', runId)).err[0]).not.toContain('in the folder');
      await runs(second, 'fetch', runId);
      fs.writeFileSync(path.join(dir, 'fixed'), '');
      expect(await execute(first, planPath, '--resume', runId)).toMatchObject({ code: 0 });
    });

    it('in a folder with a backtick in its name, when its hint is typed', async () => {
      const linked = path.join(dir, 'back`tick');
      git(first, 'worktree', 'add', '-q', '--detach', linked);
      const planPath = writePlan(linked);
      await execute(first, planPath);
      const runId = runIdOf(linked);
      const log = path.join(folder(linked), runId.split('-run-')[1], 'events.jsonl');
      fs.writeFileSync(log, fs.readFileSync(log, 'utf-8').replace('"started"', '"stARTed"'));
      const { err } = await execute(first, planPath, '--resume', runId);
      // It has no backticks around it, where the one in the name would end it
      expect(err[0]).toContain(`with fractary-faber workflow-execute '${planPath}' --resume ${runId} --restore`);
    });
  });

  it('gets back a plan that alone is missing', async () => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const plan = path.join(folder(first), 'plan.json');
    const text = fs.readFileSync(plan, 'utf-8');
    fs.rmSync(plan);
    const before = snapshot(first);
    expect(await execute(first, '--resume', runId, '--dry-run')).toMatchObject({ code: 0, out: expect.stringContaining('four') });
    expect(snapshot(first)).toEqual(before);
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    expect(await execute(first, '--resume', runId)).toMatchObject({ code: 0, out: expect.stringContaining('plan') });
    expect(fs.readFileSync(plan, 'utf-8')).toBe(text);
    expect(record(first, runId).onDisk?.state.status).toBe('completed');
  });

  it.each(['{"cut', '', 'null'])('whose state is %j is refused with one sentence that names --restore', async (content) => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    fs.writeFileSync(path.join(folder(first), `state-${runId.split('-run-')[1]}.json`), content);
    const before = snapshot(first);
    expect(await execute(first, '--resume', runId)).toMatchObject({ code: 1, out: '', err: [expect.stringContaining(`--resume ${runId} --restore`)] });
    expect(snapshot(first)).toEqual(before);
  });

  it('is not restored when another argument is wrong', async () => {
    const runId = await stoppedElsewhere();
    const second = clone('second');
    await runs(second, 'fetch');
    const before = snapshot(second);
    for (const [args, sentence] of [[['--harness', 'nonsense'], 'harness'], [['--phase', 'build,nonsense'], 'phase'], [['--step', 'nonsense'], 'step']] as const) {
      for (const restore of [[], ['--restore']]) {
        const refused = await execute(second, '--resume', runId, ...args, ...restore);
        expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining(sentence)] });
      }
    }
    expect(snapshot(second)).toEqual(before);
    // Nor does a new run start
    const planPath = writePlan(second);
    for (const args of [['--harness', 'nonsense'], ['--phase', 'nonsense'], ['--step', 'nonsense'], ['--approve', 'four']]) {
      expect(await execute(second, planPath, ...args)).toMatchObject({ code: 1, out: '' });
    }
    expect(statesIn(folder(second))).toEqual([]);
  });

  it.each([['--phase', 'build,'], ['--phase', ' build , evaluate,'], ['--harness', 'Claude-Code'], ['--harness', ' claude-code '], ['--harness', '']])(
    'goes on with %s %j, as it always did', async (option, value) => {
      const planPath = writePlan(first, 'true');
      const { out, err } = await execute(first, planPath, option, value);
      expect(err).toEqual([]);
      expect(out).toContain(value === 'build,' ? 'Workflow completed' : 'Steps: 4/4');
      expect(record(first, runIdOf(first)).onDisk?.state.phases.build.status).toBe('completed');
    });

  it.each<[string, (step: any) => void]>([
    ['no prompt', (step) => { delete step.prompt; }], ['a list for its prompt', (step) => { step.prompt = ['x']; }], ['no ID', (step) => { delete step.id; }],
  ])('does not start with a plan that has a step with %s', async (_label, change) => {
    const planPath = writePlan(first);
    const plan = readJson(planPath);
    change(plan.workflow.phases.build.steps[1]);
    fs.writeFileSync(planPath, JSON.stringify(plan));
    const refused = await execute(first, planPath);
    expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining('step 2 of phase build')] });
    expect(refused.err[0]).toContain('workflow-plan --force-new');
    expect(statesIn(folder(first))).toEqual([]);
  });

  it('whose state an old copy took the place of, beside a log that is longer than the saved one, runs no finished step again', async () => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const [state, log] = [path.join(folder(first), `state-${runId.split('-run-')[1]}.json`), path.join(folder(first), runId.split('-run-')[1], 'events.jsonl')];
    fs.writeFileSync(state, earlier(first, runId, 1)[0]);
    const longer = `${fs.readFileSync(log, 'utf-8')}{"cut`;
    fs.writeFileSync(log, longer);
    fs.rmSync(path.join(dir, 'ran'));
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    const { code, out } = await execute(first, '--resume', runId);
    expect(code).toBe(0);
    expect(out.split('\n').filter((line) => line.startsWith('Record:'))).toEqual([expect.stringContaining('state')]);
    expect(ran()).toEqual(['four']);
    expect(fs.readFileSync(log, 'utf-8').startsWith(longer)).toBe(true);
  });

  it('of which an old copy was committed is brought up to date in a fresh clone, and when git puts it back', async () => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const [state, log] = [path.join(folder(first), `state-${runId.split('-run-')[1]}.json`), path.join(folder(first), runId.split('-run-')[1], 'events.jsonl')];
    const last = [state, log].map((file) => fs.readFileSync(file, 'utf-8'));
    earlier(first, runId, 2).forEach((content, i) => fs.writeFileSync([state, log][i], content));
    git(first, 'add', '-A');
    commit(first, 'the record after two steps');
    git(first, 'push', '-q', 'origin', 'main');
    last.forEach((content, i) => fs.writeFileSync([state, log][i], content));
    git(first, 'checkout', '--', '.');
    const second = clone('second');
    await runs(second, 'fetch');
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    process.env.FABER_RUNS_SAVE = 'local';
    for (const root of [first, second]) {
      fs.rmSync(path.join(dir, 'ran'));
      const { code, out } = await execute(root, '--resume', runId);
      expect(code).toBe(0);
      expect(out.split('\n').filter((each) => each.startsWith('Record:'))).toHaveLength(1);
      expect(ran()).toEqual(['four']);
      expect(fs.existsSync(path.join(folder(root), runId.split('-run-')[1], 'detail', 'replaced'))).toBe(false);
    }
  });

  it('whose log alone knows of finished steps is restored only with `--restore`, which names them before they run again', async () => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const suffix = runId.split('-run-')[1];
    // The saves after the second step were not written, and the state was put back to an older one
    const at = earlier(first, runId, 2)[0];
    const save = git(first, 'rev-list', '--first-parent', `refs/faber/runs/${runId}`).split('\n')
      .find((each) => git(first, 'show', `${each}:state-${suffix}.json`) === at.trim()) ?? '';
    fs.writeFileSync(path.join(folder(first), `state-${suffix}.json`), earlier(first, runId, 1)[0]);
    git(first, 'update-ref', `refs/faber/runs/${runId}`, save);
    process.env.FABER_RUNS_SAVE = 'local';
    fs.rmSync(path.join(dir, 'ran'));
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    const before = snapshot(first);
    const refused = await execute(first, '--resume', runId);
    expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining('build:three')] });
    expect(refused.err[0]).toContain(`--resume ${runId} --restore`);
    const dry = await execute(first, '--resume', runId, '--restore', '--dry-run');
    expect(dry).toMatchObject({ code: 0, out: expect.stringMatching(/build:three.*runs? again/) });
    expect(snapshot(first)).toEqual(before);
    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false);
    const { code, out } = await execute(first, '--resume', runId, '--restore');
    expect(code).toBe(0);
    expect(out).toMatch(/build:three.*not in that save.*runs? again when the run gets to it/);
    expect(out.indexOf('build:three')).toBeLessThan(out.indexOf('Phase build'));
    expect(ran()).toEqual(['three', 'four']);
    expect(fs.readdirSync(path.join(folder(first), suffix, 'detail', 'replaced', '1')).sort()).toEqual(['events.jsonl', `state-${suffix}.json`]);
  });

  it('whose log knows more than its state and its save goes on with one warning line, and runs the steps again', async () => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const state = path.join(folder(first), `state-${runId.split('-run-')[1]}.json`);
    const log = path.join(folder(first), runId.split('-run-')[1], 'events.jsonl');
    const whole = fs.readFileSync(log, 'utf-8');
    const at = earlier(first, runId, 2)[0];
    const save = git(first, 'rev-list', '--first-parent', `refs/faber/runs/${runId}`).split('\n')
      .find((each) => git(first, 'show', `${each}:${path.basename(state)}`) === at.trim()) ?? '';
    process.env.FABER_RUNS_SAVE = 'local';
    for (const options of [[], ['--json']]) {
      fs.writeFileSync(state, at);
      fs.writeFileSync(log, whole);
      git(first, 'update-ref', `refs/faber/runs/${runId}`, save);
      fs.rmSync(path.join(dir, 'ran'));
      const { code, out } = await execute(first, '--resume', runId, ...options);
      // The exit code is that of the last step, as without it
      expect(code).toBe(1);
      expect(ran()).toEqual(['three', 'four']);
      if (options.length > 0) {
        expect(JSON.parse(out).data.warnings).toEqual([expect.stringContaining('build:three')]);
        continue;
      }
      const lines = out.split('\n').filter((each) => each.startsWith('⚠'));
      expect(lines).toEqual([expect.stringMatching(/build:three.*run again|build:three.*runs again/)]);
      expect(out.indexOf('⚠')).toBeLessThan(out.indexOf('Phase: BUILD'));
    }
  });

  it('is not replaced by `--restore` when it goes on from its last save: nothing is to restore', async () => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const log = path.join(folder(first), runId.split('-run-')[1], 'events.jsonl');
    const last = git(first, 'rev-parse', `refs/faber/runs/${runId}`);
    for (const more of ['', '{"cut']) {
      fs.appendFileSync(log, more);
      const before = snapshot(first);
      for (const options of [[], ['--dry-run'], ['--json']]) {
        const refused = await execute(first, '--resume', runId, '--restore', ...options);
        expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining('nothing is to restore')] });
        expect(refused.err[0]).toContain(`fractary-faber workflow-execute --resume ${runId}`);
      }
      expect(snapshot(first)).toEqual(before);
    }

    // Complete here, and its last saves were not written
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    await execute(first, '--resume', runId);
    git(first, 'update-ref', `refs/faber/runs/${runId}`, last);
    fs.rmSync(path.join(dir, 'ran'));
    const before = snapshot(first);
    for (const options of [[], ['--dry-run']]) {
      expect(await execute(first, '--resume', runId, '--restore', ...options)).toMatchObject({ code: 0, out: expect.stringContaining('nothing is to restore') });
    }
    expect(JSON.parse((await execute(first, '--resume', runId, '--restore', '--json')).out)).toMatchObject({ data: { run_status: 'completed' } });
    expect(snapshot(first)).toEqual(before);
    fs.writeFileSync(log, fs.readFileSync(log, 'utf-8').replace('"started"', '"stARTed"'));
    const other = snapshot(first);
    for (const options of [[], ['--dry-run']]) {
      expect(await execute(first, '--resume', runId, '--restore', ...options)).toMatchObject({ code: 1, out: '', err: [expect.stringContaining('is complete')] });
    }
    expect(snapshot(first)).toEqual(other);
    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false);
  });

  it('is said to be replaced by `--restore --dry-run`, and is not', async () => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const log = path.join(folder(first), runId.split('-run-')[1], 'events.jsonl');
    fs.writeFileSync(log, fs.readFileSync(log, 'utf-8').replace('"started"', '"stARTed"'));
    const before = snapshot(first);
    const { code, out } = await execute(first, '--resume', runId, '--restore', '--dry-run');
    expect(code).toBe(0);
    expect(out).toContain('would be replaced');
    expect(out).toContain('four');
    expect(snapshot(first)).toEqual(before);
  });

  it('that another machine overtook and completed is brought up to date with `--restore`, and runs no step', async () => {
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const second = clone('second');
    await runs(second, 'fetch');
    process.env.FABER_RUNS_SAVE = 'local';
    await execute(first, '--resume', runId);
    process.env.FABER_RUNS_SAVE = 'push';
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    expect(await execute(second, '--resume', runId)).toMatchObject({ code: 0 });
    expect((await runs(first, 'fetch')).out).toContain('do not continue');
    git(first, 'update-ref', '--no-deref', '-d', `refs/faber/runs/${runId}`);
    await runs(first, 'fetch', runId);
    fs.rmSync(path.join(dir, 'ran'));

    const before = snapshot(first);
    const plain = await execute(first, '--resume', runId);
    expect(plain.code).toBe(1);
    expect(plain.err).toHaveLength(1);
    expect(snapshot(first)).toEqual(before);

    const { code, out } = await execute(first, '--resume', runId, '--restore');
    expect(code).toBe(0);
    expect(out).toContain('is complete');
    expect(out).toContain(path.join('detail', 'replaced', '1'));
    expect(record(first, runId).onDisk).toEqual(record(second, runId).onDisk);
    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false);

    // Again, there is nothing to replace
    const after = snapshot(first);
    const json = await execute(first, '--resume', runId, '--restore', '--json');
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ status: 'success', data: { status: 'completed', run_id: runId, run_status: 'completed', steps_completed: 4, steps_total: 4, steps_already_completed: 4 } });
    expect(await execute(first, '--resume', runId, '--restore', '--approve', 'four')).toMatchObject({ code: 1, err: [expect.stringContaining('not waiting')] });
    expect(await execute(first, '--resume', runId)).toMatchObject({ code: 1, err: [expect.stringContaining('complete')] });
    expect(snapshot(first)).toEqual(after);
  });

  describe('whose restore is killed', () => {
    const SDK = path.join(REPO_ROOT, 'sdk', 'js', 'dist', 'index.js');
    /** Restore in a process of its own, which is killed just before it puts file number `at` in its place */
    function killedRestore(root: string, runId: string, replace: boolean, at: number) {
      const hook = path.join(dir, 'kill.cjs');
      fs.writeFileSync(hook, `const fs = require('fs'); const rename = fs.renameSync; let n = 0;
        fs.renameSync = (from, to) => { if (/(plan|state-[^/]*)\\.json$|events\\.jsonl$/.test(to) && ++n === ${at}) process.kill(process.pid, 'SIGKILL'); return rename(from, to); };`);
      const script = `import { restoreRun } from ${JSON.stringify(pathToFileURL(SDK).href)};
        await restoreRun(${JSON.stringify({ runId, planDir: folder(root), workingDirectory: root, mode: 'local', replace })});`;
      return spawnSync(process.execPath, ['--require', hook, '--input-type=module', '-e', script], { encoding: 'utf-8' }).signal;
    }
    const cases = [['missing', 1], ['missing', 2], ['missing', 3], ['behind', 1], ['behind', 2], ['replaced', 1], ['replaced', 2]] as const;

    it.each(cases)('when it is %s, before file %i, is restored by the next resume or refused, and leaves nothing that git would stage', async (kind, at) => {
      await execute(first, writePlan(first));
      const runId = runIdOf(first);
      const suffix = runId.split('-run-')[1];
      const second = clone('second');
      await runs(second, 'fetch');
      process.env.FABER_RUNS_SAVE = 'local';
      const [state, log] = [path.join(folder(second), `state-${suffix}.json`), path.join(folder(second), suffix, 'events.jsonl')];
      if (kind !== 'missing') {
        // This machine did the last step by itself, and the ref is the other's again
        const tip = git(second, 'rev-parse', `refs/faber/runs/${runId}`);
        fs.writeFileSync(path.join(dir, 'fixed'), '');
        await execute(second, '--resume', runId);
        git(second, 'update-ref', `refs/faber/runs/${runId}`, tip);
        fs.rmSync(path.join(dir, 'fixed'));
        if (kind === 'behind') {
          earlier(second, runId, 1).forEach((content, i) => fs.writeFileSync([state, log][i], content));
        } else {
          fs.writeFileSync(log, fs.readFileSync(log, 'utf-8').replace('"started"', '"stARTed"'));
          // All of its steps are done, and only its end is not written
          fs.writeFileSync(state, JSON.stringify({ ...readJson(state), status: 'in_progress' }));
        }
      }
      expect(killedRestore(second, runId, kind === 'replaced', at)).toBe('SIGKILL');
      const untracked = git(second, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean).map((line) => path.basename(line));
      expect(untracked.filter((name) => !['plan.json', `state-${suffix}.json`, 'events.jsonl'].includes(name))).toEqual([]);

      fs.rmSync(path.join(dir, 'ran'));
      const next = await execute(second, '--resume', runId);
      expect(next.code).toBe(1);
      if (kind === 'replaced') {
        expect(next.err[0]).toContain('went on in different ways');
        await execute(second, '--resume', runId, '--restore');
      }
      // The fourth step is the one that fails: what the run goes on from is the save
      expect(ran()).toEqual(['four']);
      record(second, runId);
      expect(fs.readdirSync(path.join(folder(second), suffix)).sort()).toEqual(['detail', 'events.jsonl']);
    });
  });

  it('has nothing for git to stage at any moment of a restore, and a cut one of a complete run names the way on', async () => {
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    await execute(first, writePlan(first));
    const runId = runIdOf(first);
    const suffix = runId.split('-run-')[1];
    const log = path.join(folder(first), suffix, 'events.jsonl');
    fs.writeFileSync(log, fs.readFileSync(log, 'utf-8').replace('"started"', '"stARTed"'));
    fs.rmSync(path.join(folder(first), suffix, 'detail'), { recursive: true });
    const whole = path.join(dir, 'whole');
    fs.cpSync(path.join(first, RUNS), whole, { recursive: true });
    const hook = path.join(dir, 'kill-any.cjs');
    fs.writeFileSync(hook, `const fs = require('fs'); let n = 0;
      for (const name of ['renameSync', 'writeFileSync', 'mkdirSync', 'rmSync', 'ftruncateSync']) {
        const real = fs[name];
        fs[name] = (...args) => {
          const file = typeof args[0] === 'number' ? fs.readlinkSync('/proc/self/fd/' + args[0]) : String(args[0]);
          if (file.includes('faber/runs/${PLAN}') && ++n === Number(process.env.KILL_AT)) process.kill(process.pid, 'SIGKILL');
          return real(...args);
        };
      }`);
    const script = `import { restoreRun } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'sdk', 'js', 'dist', 'index.js')).href)};
      await restoreRun(${JSON.stringify({ runId, planDir: folder(first), workingDirectory: first, mode: 'local', replace: true })});`;
    const names = ['plan.json', `state-${suffix}.json`, 'events.jsonl'];
    let killed = 0;
    for (; killed < 60; killed++) {
      const { signal } = spawnSync(process.execPath, ['--require', hook, '--input-type=module', '-e', script], { encoding: 'utf-8', env: { ...process.env, KILL_AT: String(killed + 1) } });
      if (signal !== 'SIGKILL') break;
      const untracked = git(first, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean).map((line) => path.basename(line));
      expect([killed, untracked.filter((name) => !names.includes(name))]).toEqual([killed, []]);
      const { code, err } = await execute(first, '--resume', runId);
      expect([killed, code]).toEqual([killed, 1]);
      if (fs.readFileSync(log, 'utf-8').includes('stARTed')) expect(err[0]).toContain('--restore');
      fs.rmSync(path.join(first, RUNS), { recursive: true });
      fs.cpSync(whole, path.join(first, RUNS), { recursive: true });
    }
    expect(killed).toBeGreaterThan(8);
  }, 120_000);

  it('says what of the work is not here, and refuses a checkout without the work', async () => {
    git(first, 'checkout', '-q', '-b', 'feature/7');
    commit(first, 'only in the save');
    const work = git(first, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(first, 'loose.txt'), 'x');
    const runId = await stoppedElsewhere();
    const second = clone('second');
    await runs(second, 'fetch');
    const before = snapshot(second);
    expect(await execute(second, '--resume', runId)).toMatchObject({ code: 1, err: [expect.stringContaining(work)] });
    expect(snapshot(second)).toEqual(before);
    git(second, 'checkout', '-q', '-b', 'feature/7', work);
    fs.writeFileSync(path.join(dir, 'fixed'), '');
    const { code, out } = await execute(second, '--resume', runId);
    expect(code).toBe(0);
    expect(out).toMatch(/1 changed path .*in no commit/);
  });

  it('shows what would run without writing anything', async () => {
    const runId = await stoppedElsewhere();
    const second = clone('second');
    await runs(second, 'fetch');
    const before = snapshot(second);
    const { code, out } = await execute(second, '--resume', runId, '--dry-run');
    expect(code).toBe(0);
    expect(out).toContain('four');
    expect(snapshot(second)).toEqual(before);
  });

  it.each<[string, string[], string]>([
    ['no plan path and no run', [], 'plan path'],
    ['a run whose record and ref are not here', ['--resume', `${PLAN}-run-2030-03-07T10-00-00Z`], `fractary-faber runs fetch ${PLAN}-run-2030-03-07T10-00-00Z`],
    ['something that is no run ID', ['--resume', '7'], 'Invalid run ID: 7'],
    ['a run ID that leaves the runs folder', ['--resume', '../x-run-2030-03-07T10-00-00Z'], 'Invalid run ID'],
    ['--restore without a run', ['plan.json', '--restore'], '--restore needs --resume'],
  ])('is refused with one sentence for %s', async (_label, args, sentence) => {
    const before = snapshot(first);
    for (const json of [[], ['--json']]) {
      const refused = await execute(first, ...args, ...json);
      expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining(sentence)] });
    }
    expect(snapshot(first)).toEqual(before);
  });

  it('does not get the plan folder of another plan', async () => {
    const runId = await stoppedElsewhere();
    const second = clone('second');
    await runs(second, 'fetch');
    const other = path.join(second, RUNS, 'acme-widgets-8', 'plan.json');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, JSON.stringify({ id: 'acme-widgets-8', workflow: { id: 'x', phases: {} } }));
    const before = snapshot(second);
    expect(await execute(second, other, '--resume', runId)).toMatchObject({ code: 1, err: [expect.stringContaining('belongs to plan')] });
    expect(snapshot(second)).toEqual(before);
  });

  describe('`runs fetch`', () => {
    it('names what the remote has with --list, and as one document with --json', async () => {
      const runId = await stoppedElsewhere();
      const second = clone('second');
      expect(await runs(second, 'fetch', '--list')).toMatchObject({ code: 0, out: `${runId}: not here` });
      expect(git(second, 'for-each-ref', 'refs/faber')).toBe('');
      const json = async (...args: string[]) => JSON.parse((await runs(second, 'fetch', ...args, '--json')).out);
      expect(await json('--list')).toEqual({ runs: [{ run_id: runId, status: 'not_here' }] });
      expect(await json()).toEqual({ runs: [{ run_id: runId, status: 'new' }] });
      expect(await json(runId)).toEqual({ runs: [{ run_id: runId, status: 'same' }] });
      expect(await json('--list', runId)).toEqual({ runs: [{ run_id: runId, status: 'same' }] });
    });

    it('ends well when it keeps a ref, and says why', async () => {
      const runId = await stoppedElsewhere();
      const second = clone('second');
      await runs(second, 'fetch');
      const own = git(second, '-c', 'user.name=x', '-c', 'user.email=x@y.invalid', 'commit-tree', `refs/faber/runs/${runId}^{tree}`, '-p', `refs/faber/runs/${runId}`, '-m', 'own');
      git(second, 'update-ref', `refs/faber/runs/${runId}`, own);
      expect(await runs(second, 'fetch')).toMatchObject({ code: 0, out: expect.stringContaining('this machine has saves that the code host lacks') });
    });

    it('fails when one of them cannot be fetched, and brings the others', async () => {
      const runId = await stoppedElsewhere();
      const second = clone('second');
      // A save whose tree the remote does not have
      const bad = `${PLAN}-run-2030-03-07T10-00-00Z`;
      const commit = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
        cwd: remote, encoding: 'utf-8', input: `tree ${'1'.repeat(40)}\nauthor x <x@y.invalid> 0 +0000\ncommitter x <x@y.invalid> 0 +0000\n\nx\n`,
      }).trim();
      fs.writeFileSync(path.join(remote, 'refs', 'faber', 'runs', bad), `${commit}\n`);
      const { code, out } = await runs(second, 'fetch', '--json');
      expect(code).toBe(1);
      expect(JSON.parse(out).runs).toEqual(expect.arrayContaining([{ run_id: bad, status: 'not_fetched' }, { run_id: runId, status: 'new' }]));
      const plain = await runs(second, 'fetch');
      expect(plain).toMatchObject({ code: 1, err: [] });
      expect(plain.out).toContain(`${bad}: not fetched`);
      expect(plain.out).not.toContain('did not answer');
    });

    it('says how to give it more time when a download did not end in time', async () => {
      const runId = await stoppedElsewhere();
      const second = clone('second');
      git(second, 'config', 'remote.origin.uploadpack', `echo x >> '${dir}/calls'; [ $(wc -l < '${dir}/calls') -gt 1 ] && exec sleep 60; git-upload-pack`);
      const plain = await runs(second, 'fetch', '--timeout', '3');
      expect(plain).toMatchObject({ code: 1, err: [] });
      for (const part of [`${runId}: not fetched`, '--timeout <seconds>', '3 seconds', 'whole']) expect(plain.out).toContain(part);
      fs.rmSync(path.join(dir, 'calls'));
      expect(JSON.parse((await runs(second, 'fetch', '--timeout', '3', '--json')).out)).toEqual({ runs: [{ run_id: runId, status: 'not_fetched', timed_out: true }] });
      git(second, 'config', 'remote.origin.uploadpack', 'exec sleep 60; git-upload-pack');
      for (const list of [[], ['--list']]) {
        const refused = await runs(second, 'fetch', '--timeout', '1', ...list);
        expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining('--timeout <seconds>')] });
      }
      git(second, 'config', '--unset', 'remote.origin.uploadpack');
      expect(await runs(second, 'fetch', '--timeout', '600')).toMatchObject({ code: 0, out: `${runId}: new here` });
    }, 30_000);

    it.each(['0', '-1', '1.5', '10s', '', '99999999'])('is refused with the time limit %j', async (value) => {
      const refused = await runs(first, 'fetch', `--timeout=${value}`);
      expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining('--timeout')] });
      const json = await runs(first, 'fetch', `--timeout=${value}`, '--json');
      expect(JSON.parse(json.err[0])).toMatchObject({ status: 'error' });
    });

    it('fails with one sentence when the remote does not answer', async () => {
      fs.renameSync(remote, `${remote}.gone`);
      for (const list of [[], ['--list']]) {
        const plain = await runs(first, 'fetch', ...list);
        expect(plain).toMatchObject({ code: 1, out: '', err: [expect.stringContaining('origin')] });
        expect(plain.err[0]).not.toContain(MARKER);
        const json = await runs(first, 'fetch', ...list, '--json');
        expect(json).toMatchObject({ code: 1, out: '' });
        expect(JSON.parse(json.err[0])).toMatchObject({ status: 'error', error: { code: 'remote_failed' } });
      }
    });
  });
});
