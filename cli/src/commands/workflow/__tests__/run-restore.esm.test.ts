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
    fs.writeFileSync(log, whole.split('\n').slice(0, 2).join('\n'));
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
      expect(await follow(first, err[0])).toMatchObject({ code: 0 });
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
      fs.writeFileSync(path.join(own, name), JSON.stringify({ ...readJson(path.join(own, name)), status: 'failed' }));
      expect(await execute(first, 'plans/one/plan.json', '--resume', runId)).toMatchObject({ out: expect.stringContaining(own) });
      expect(fs.existsSync(path.join(own, 'plan.json'))).toBe(true);
      expect(statesIn(folder(first))).toEqual([]);
    });

    it('nowhere when no plan is at the path that is given', async () => {
      const { linked, planPath, runId } = await inWorktree();
      fs.rmSync(folder(linked), { recursive: true });
      const before = [snapshot(first), snapshot(linked)];
      for (const options of [[], ['--restore'], ['--dry-run'], ['--json']]) {
        const refused = await execute(first, planPath, '--resume', runId, ...options);
        expect(refused).toMatchObject({ code: 1, out: '', err: [expect.stringContaining('No plan is at')] });
        expect(refused.err[0]).toContain('Leave the path out');
      }
      expect([snapshot(first), snapshot(linked)]).toEqual(before);
      // Typed in the worktree, without the path, it is for that one
      expect((await execute(linked, '--resume', runId)).out).toContain(folder(linked));
      expect(statesIn(folder(first))).toEqual([]);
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
    for (const [args, sentence] of [[['--harness', 'nonsense'], 'harness'], [['--phase', 'build,nonsense'], 'phase'], [['--phase', ''], 'phase'], [['--step', 'nonsense'], 'step']] as const) {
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
        const inSave = (name: string) => execFileSync('git', ['show', `${tip}:${name}`], { cwd: second, encoding: 'utf-8' });
        if (kind === 'behind') {
          fs.writeFileSync(log, inSave(`${suffix}/events.jsonl`).split('\n').slice(0, 3).join('\n'));
          fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(inSave(`state-${suffix}.json`)), updated_at: '2020-01-01T00:00:00.000Z' }));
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
