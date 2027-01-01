/**
 * The real workflow-execute command saves the record of a run to the run's own git
 * ref, and pushes it as the project or the machine asks for. What it saves matches
 * the schemas.
 *
 * The steps are shell commands. The remote is a bare repository in a local folder.
 */

import { execFileSync, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { jest } from '@jest/globals';
import Ajv from 'ajv';
import { getPlanPath, loadEvalSuite, runEvalSuite } from '@fractary/faber';
import { AnthropicClient } from '../../../lib/anthropic-client.js';
import { createWorkflowExecuteCommand } from '../index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const MARKER = 'purple-walrus';

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'));
const ajv = new Ajv({ strict: true, allowUnionTypes: true, validateFormats: false });
const validateState = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'state.schema.json')));
const validateEvent = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'event.schema.json')));

/** Parse a run's two files, and check both against their schemas */
function parseRecord(stateText: string, eventsText: string) {
  const state = JSON.parse(stateText);
  validateState(state);
  expect(validateState.errors ?? null).toBeNull();
  const events = eventsText.trimEnd().split('\n').map((line) => JSON.parse(line));
  for (const event of events) {
    validateEvent(event);
    expect({ event, errors: validateEvent.errors ?? null }).toEqual({ event, errors: null });
  }
  return { state, events };
}

describe('the saves of workflow-execute', () => {
  const originalCwd = process.cwd();
  let savedEnv: NodeJS.ProcessEnv;
  let dir: string;
  let root: string;
  let remote: string;

  const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const git = (...args: string[]) => gitIn(root, ...args);

  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    delete process.env.FABER_RUNS_SAVE;
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-cli-save-')));
    root = path.join(dir, 'root');
    remote = path.join(dir, `${MARKER}-remote.git`);
    gitIn(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    gitIn(dir, 'init', '-q', '-b', 'main', root);
    git('-c', 'user.name=Jo', '-c', 'user.email=jo@acme.invalid', 'commit', '-q', '--allow-empty', '-m', 'first');
    // The planner reads the project's name from the address, and saves go to the same remote
    git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
    process.chdir(root);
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
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function writePlan(first = '!true', last = '!true', autonomy?: unknown): Promise<string> {
    const workflow = {
      id: 'saves',
      phases: {
        build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: first }] },
        release: { enabled: true, steps: [{ id: 'ship', name: 'Ship', prompt: last }] },
      },
      ...(autonomy !== undefined && { autonomy }),
    };
    const workflows = path.join(root, '.fractary', 'faber', 'workflows');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, 'saves.json'), JSON.stringify(workflow));
    const plan = await new AnthropicClient({}).generatePlan({
      workflow: 'saves', issueTitle: 'Add an export button', issueDescription: '', issueNumber: 7, branch: { name: 'feature/7', status: 'new' },
    });
    const planPath = getPlanPath(plan.id, root);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
    git('remote', 'set-url', 'origin', remote);
    return planPath;
  }

  const configure = (save: string) => fs.writeFileSync(path.join(root, '.fractary', 'config.yaml'), `faber:\n  runs:\n    save: ${save}\n`);
  const execute = (planPath: string, ...options: string[]) =>
    createWorkflowExecuteCommand().parseAsync([planPath, ...options], { from: 'user' });
  const lines = (stream: 'log' | 'error') => jest.mocked(console[stream]).mock.calls.map((call) => call.join(' '));
  const notices = () => [...lines('log'), ...lines('error')].filter((line) => line.includes('stays on this machine'));
  const refs = (repo = root) => gitIn(repo, 'for-each-ref', '--format=%(refname)', 'refs/faber').split('\n').filter(Boolean);
  const runFiles = (planPath: string) => fs.readdirSync(path.dirname(planPath)).filter((name) => name.startsWith('state-'));

  /** The record of the plan's one run, on disk, and as its last save has it, both checked */
  function record(planPath: string, repo = root) {
    const folder = path.dirname(planPath);
    const [file, ...others] = runFiles(planPath);
    expect(others).toEqual([]);
    const suffix = file.slice('state-'.length, -'.json'.length);
    const texts = [fs.readFileSync(path.join(folder, file), 'utf-8'), fs.readFileSync(path.join(folder, suffix, 'events.jsonl'), 'utf-8')];
    const [ref] = refs(repo);
    const show = (name: string) => execFileSync('git', ['show', `${ref}:${name}`], { cwd: repo, encoding: 'utf-8' });
    return { ...parseRecord(texts[0], texts[1]), text: texts.join(''), ref, saved: ref ? parseRecord(show(file), show(`${suffix}/events.jsonl`)) : undefined };
  }

  it('stay on the machine when nothing is set, and the command says so once', async () => {
    const planPath = await writePlan();
    await execute(planPath);
    expect(notices()).toHaveLength(1);
    const { state, saved, ref } = record(planPath);
    expect(ref).toBe(`refs/faber/runs/${state.run_id}`);
    expect(saved?.state).toEqual(state);
    expect(state).toMatchObject({ status: 'completed', work: { commit: git('rev-parse', 'HEAD') } });
    expect(refs(remote)).toEqual([]);
  });

  it('say so beside the result with --json', async () => {
    const planPath = await writePlan();
    await execute(planPath, '--json');
    expect(JSON.parse(lines('log').join('\n'))).toMatchObject({ status: 'success', data: { run_status: 'completed' } });
    expect(lines('error')).toEqual([expect.stringContaining('stays on this machine')]);
  });

  it.each<[string, string | undefined, string | undefined, boolean]>([
    ['local in the config', 'local', undefined, false],
    ['push in the config', 'push', undefined, true],
    ['required in the config', 'required', undefined, true],
    ['push in the environment', undefined, 'push', true],
    ['local in the environment, before push in the config', 'push', 'local', false],
    ['required in the environment, before local in the config', 'local', 'required', true],
  ])('follow the setting: %s', async (_label, config, variable, pushed) => {
    const planPath = await writePlan();
    if (config) configure(config);
    if (variable) process.env.FABER_RUNS_SAVE = variable;
    await execute(planPath);
    expect(notices()).toEqual([]);
    const { state, events, ref } = record(planPath);
    expect(state.status).toBe('completed');
    expect(events.filter((event) => event.type === 'warning')).toEqual([]);
    expect(refs(remote)).toEqual(pushed ? [ref] : []);
    if (pushed) expect(record(planPath, remote).saved?.state).toEqual(state);
  });

  it.each([['the config', 'always', undefined], ['the environment', 'push', 'always']])('refuse a wrong value of %s before there is a run', async (_label, config, variable) => {
    const planPath = await writePlan();
    configure(config);
    if (variable) process.env.FABER_RUNS_SAVE = variable;
    await execute(planPath);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(lines('error').join('\n')).toContain('must be one of local, push, required, and not "always"');
    expect(runFiles(planPath)).toEqual([]);
    expect(refs()).toEqual([]);
  });

  it('that are required stop the run with a code, and a resume goes on', async () => {
    const planPath = await writePlan(`!echo x >> ${path.join(dir, 'compiled')}`);
    configure('required');
    fs.renameSync(remote, `${remote}.gone`);
    await execute(planPath);
    expect(process.exit).toHaveBeenCalledWith(1);
    const stopped = record(planPath);
    expect(stopped.state).toMatchObject({ status: 'failed', error_code: 'save_required' });
    expect(stopped.text).not.toContain(MARKER);
    expect(stopped.text).not.toContain(dir);
    expect(fs.existsSync(path.join(dir, 'compiled'))).toBe(false);
    expect(lines('log').join('\n')).toContain('The last save is not on the code host');

    fs.renameSync(`${remote}.gone`, remote);
    await execute(planPath, '--resume', stopped.state.run_id);
    expect(record(planPath, remote).saved?.state.status).toBe('completed');
  });

  it('that another runner made stop this one, without a word about a resume', async () => {
    // The step is the other runner: it puts a save on top of the one that is there
    const ahead = 'r=$(git for-each-ref --format="%(refname)" refs/faber); '
      + 'c=$(git -c user.name=x -c user.email=x@y.invalid commit-tree "$r^{tree}" -p "$r" -m other); git push -q origin "$c:$r"';
    const planPath = await writePlan('!true', `!${ahead}`);
    configure('push');
    await execute(planPath);
    expect(process.exit).toHaveBeenCalledWith(1);
    const { state, events, text } = record(planPath);
    expect(state).toMatchObject({ status: 'failed', error_code: 'other_runner' });
    expect(events.at(-2)).toMatchObject({ type: 'workflow_error', error: { code: 'other_runner' } });
    expect(text).not.toContain(MARKER);
    expect(gitIn(remote, 'log', '-1', '--format=%s', refs(remote)[0])).toBe('other');
    const printed = lines('log').join('\n');
    expect(printed).toContain('Another runner continued this run');
    expect(printed).not.toContain('To resume');
  });

  it('of a config that cannot be read stay on the machine, and the command and the log say so', async () => {
    const planPath = await writePlan();
    fs.writeFileSync(path.join(root, '.fractary', 'config.yaml'), 'faber:\n  runs:\n    save: required\n  x: [\n');
    await execute(planPath);
    expect(notices()).toEqual([expect.stringContaining('The setting faber.runs.save could not be read')]);
    const { state, events } = record(planPath);
    expect(state.status).toBe('completed');
    expect(events.filter((event) => event.metadata?.code === 'save_setting_not_read').map((event) => event.metadata)).toEqual([{ code: 'save_setting_not_read' }]);
    expect(refs(remote)).toEqual([]);

    jest.mocked(console.log).mockClear();
    fs.rmSync(path.dirname(planPath), { recursive: true });
    await execute(await writePlan(), '--json');
    expect(JSON.parse(lines('log').join('\n'))).toMatchObject({ status: 'success' });
    expect(lines('error')).toEqual([expect.stringContaining('faber.runs.save could not be read')]);
  });

  it('of a runner that works on the run keep a second one from starting, which says one sentence', async () => {
    const planPath = await writePlan('!true', '!test -e fixed');
    await execute(planPath);
    const before = record(planPath);
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const folder = path.join(root, '.git', 'faber', 'runs');
      fs.writeFileSync(path.join(folder, `${before.state.run_id}.alive`), JSON.stringify({ host: os.hostname(), pid: other.pid }));
      jest.mocked(console.error).mockClear();
      await execute(planPath, '--resume', before.state.run_id);
      expect(process.exit).toHaveBeenLastCalledWith(1);
      expect(lines('error')).toEqual([expect.stringContaining(`was not started, and its record here is unchanged: another runner on this machine works on it, process ${other.pid}`)]);
      expect(record(planPath)).toEqual(before);
    } finally {
      const gone = new Promise((resolve) => other.once('exit', resolve));
      other.kill('SIGKILL');
      await gone;
    }
  });

  it.each<[string, (pid: number) => string | undefined]>([
    ['no file', () => undefined],
    ['the file of a dead process', (pid) => JSON.stringify({ host: os.hostname(), pid })],
    ['a file that cannot be read', () => '{"ho'],
  ])('have one runner when many start at the same moment over %s', async (_label, content) => {
    const planPath = await writePlan('!true', '!false');
    await execute(planPath);
    const { state } = record(planPath);
    const file = path.join(root, '.git', 'faber', 'runs', `${state.run_id}.alive`);
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const sdk = pathToFileURL(path.join(REPO_ROOT, 'sdk', 'js', 'dist', 'index.js')).href;
    // Each waits for the word to start, and the one that wins for the end of its input
    const script = `
      import { RunSaver, RunStateStore } from ${JSON.stringify(sdk)};
      const runState = RunStateStore.load(${JSON.stringify(path.dirname(planPath))}, ${JSON.stringify(state.run_id)});
      const saver = new RunSaver(runState, { mode: 'local', workingDirectory: ${JSON.stringify(root)} });
      process.stdin.once('data', async () => {
        const refused = await saver.claim();
        process.stdout.write(refused ? refused.reason : 'won');
        if (refused) process.exit();
      });
      process.stdin.on('end', () => { saver.end(); process.exit(); });
      process.stdout.write('ready ');`;
    for (let round = 0; round < 4; round++) {
      const text = content(dead);
      if (text !== undefined) fs.writeFileSync(file, text);
      const starts = Array.from({ length: 8 }, () => spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'ignore'] }));
      const said = starts.map(() => '');
      const ends = starts.map((start) => new Promise((resolve) => start.once('close', resolve)));
      const until = async (word: RegExp) => {
        for (let i = 0; i < 400 && !said.every((each) => word.test(each)); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      };
      starts.forEach((start, i) => start.stdout.on('data', (part) => { said[i] += String(part); }));
      await until(/ready /);
      for (const start of starts) start.stdin.write('go');
      await until(/ready \w+/);
      for (const start of starts) start.stdin.end();
      await Promise.all(ends);
      expect(said.sort()).toEqual([...Array(7).fill('ready runner_alive'), 'ready won']);
      expect(fs.readdirSync(path.dirname(file))).toEqual([]);
    }
  }, 60_000);

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('do not go on with a push when the runner ends by %s', async (signal) => {
    const planPath = await writePlan();
    const pids = path.join(dir, 'pids');
    git('config', 'remote.origin.receivepack', `echo $$ >> '${pids}'; exec sleep 60 #`);
    const planDir = path.dirname(planPath);
    const sdk = pathToFileURL(path.join(REPO_ROOT, 'sdk', 'js', 'dist', 'index.js')).href;
    const script = `
      import { ExecutorRegistry, RunStateStore, WorkflowExecutor } from ${JSON.stringify(sdk)};
      const off = { enabled: false, steps: [] };
      const phases = { frame: off, architect: off, build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!true' }] }, evaluate: off, release: off };
      const runState = RunStateStore.create(${JSON.stringify(planDir)}, { planId: ${JSON.stringify(path.basename(planDir))}, phases });
      await new WorkflowExecutor(ExecutorRegistry.createDefault()).execute({ phases }, { workId: '7', workingDirectory: ${JSON.stringify(root)}, runState, save: 'push' });`;
    const runner = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: root, stdio: 'ignore' });
    const ended = new Promise((resolve) => runner.once('exit', (_code, by) => resolve(by)));
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(done()).toBe(true);
    };
    await until(() => fs.existsSync(pids) && fs.readFileSync(pids, 'utf-8').endsWith('\n'));
    runner.kill(signal);
    expect(await ended).toBe(signal);
    const pid = Number(fs.readFileSync(pids, 'utf-8'));
    await until(() => {
      const { status, stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8' });
      return status !== 0 || stdout.trim().startsWith('Z');
    });
  }, 30_000);

  it('are missing outside a git repository, with one warning', async () => {
    const planPath = await writePlan();
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    await execute(planPath);
    const folder = path.dirname(planPath);
    const suffix = runFiles(planPath)[0].slice('state-'.length, -'.json'.length);
    const { state, events } = parseRecord(
      fs.readFileSync(path.join(folder, `state-${suffix}.json`), 'utf-8'), fs.readFileSync(path.join(folder, suffix, 'events.jsonl'), 'utf-8'));
    expect(state.status).toBe('completed');
    expect(events.filter((event) => /^save_/.test(event.metadata?.code)).map((event) => event.metadata)).toEqual([{ code: 'save_not_written', reason: 'no_repository' }]);
  });

  it('go on for a run from before saves, also one without a version', async () => {
    const planPath = await writePlan('!true', '!test -e fixed');
    await execute(planPath);
    const { state } = record(planPath);
    const file = path.join(path.dirname(planPath), runFiles(planPath)[0]);
    const { work: _work, record_version: _version, writer: _writer, ...old } = state;
    fs.writeFileSync(file, JSON.stringify(old));
    git('update-ref', '-d', refs()[0]);
    fs.writeFileSync(path.join(root, 'fixed'), '');
    configure('push');
    await execute(planPath, '--resume', state.run_id);
    const after = readJson(file);
    expect(after).toMatchObject({ status: 'completed', work: { commit: git('rev-parse', 'HEAD') } });
    expect(after).not.toHaveProperty('record_version');
    expect(refs(remote)).toEqual([`refs/faber/runs/${state.run_id}`]);
  });

  it('come with a liveness file that a step sees, and that stays when the runner is killed', async () => {
    const seen = path.join(dir, 'seen.json');
    const planPath = await writePlan(`!cat .git/faber/runs/*.alive > ${seen}`);
    await execute(planPath);
    expect(readJson(seen)).toEqual({ host: os.hostname(), pid: process.pid, updated_at: expect.any(String) });
    const folder = path.join(root, '.git', 'faber', 'runs');
    expect(fs.readdirSync(folder)).toEqual([]);

    // A runner in a process of its own, which its second step kills
    const planDir = path.dirname(planPath);
    const sdk = pathToFileURL(path.join(REPO_ROOT, 'sdk', 'js', 'dist', 'index.js')).href;
    const script = `
      import { ExecutorRegistry, RunStateStore, WorkflowExecutor } from ${JSON.stringify(sdk)};
      const off = { enabled: false, steps: [] };
      const step = (id, prompt) => ({ enabled: true, steps: [{ id, name: id, prompt }] });
      const phases = { frame: off, architect: off, build: step('compile', '!true'), evaluate: off, release: step('ship', '!kill -9 $PPID') };
      const runState = RunStateStore.create(${JSON.stringify(planDir)}, { planId: ${JSON.stringify(path.basename(planDir))}, phases });
      await new WorkflowExecutor(ExecutorRegistry.createDefault()).execute({ phases }, { workId: '7', workingDirectory: ${JSON.stringify(root)}, runState, save: 'local' });`;
    const killed = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf-8' });
    expect({ signal: killed.signal, stderr: killed.stderr }).toEqual({ signal: 'SIGKILL', stderr: '' });
    const [left, ...others] = fs.readdirSync(folder);
    expect(others).toEqual([]);
    expect(readJson(path.join(folder, left)).pid).toBe(killed.pid);
    const runId = left.slice(0, -'.alive'.length);
    expect(readJson(path.join(planDir, `state-${runId.split('-run-')[1]}.json`)).status).toBe('in_progress');
    // The step that had ended is saved
    expect(git('log', '--author=FABER runner', '--format=%H', `refs/faber/runs/${runId}`).split('\n')).toHaveLength(1);
  });

  it('are not made for eval trials, whatever the environment says', async () => {
    process.env.FABER_RUNS_SAVE = 'push';
    const suite = loadEvalSuite(path.join(REPO_ROOT, 'evals', 'fixtures'), ['greet']);
    const workDir = path.join(dir, 'work');
    await runEvalSuite(suite, { trials: 1, outputDir: path.join(dir, 'results'), workDir, keepWorkspaces: true });
    const trial = path.join(workDir, 'greet', 'trial-1');
    expect(refs(path.join(trial, 'repo'))).toEqual([]);
    expect(refs(path.join(trial, 'remote.git'))).toEqual([]);
    expect(fs.existsSync(path.join(trial, 'repo', '.git', 'faber'))).toBe(false);
  }, 60_000);
});
