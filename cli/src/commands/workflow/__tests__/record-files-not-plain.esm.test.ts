/**
 * A step of a run can put a named pipe in the place of the run's plan, state file or event
 * log. No command waits on it, and none writes through a link.
 *
 * To open a pipe can block the whole process, and no time limit of jest ends that. So each
 * command runs in a process of its own, which is killed when it waits. It loads the build of
 * the SDK. The steps are shell commands. No network is used.
 */

import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PLAN = 'acme-widgets-7';
const LIMIT_MS = 15_000;

/** Windows has no named pipes in its file system */
const describeWithPipes = process.platform === 'win32' ? describe.skip : describe;

describeWithPipes('a file of the record that is not a plain file', () => {
  /** This package as JavaScript, which a process without jest can load. The build may not be there */
  let built: string;
  let root: string;
  let planDir: string;
  let planPath: string;

  beforeAll(() => {
    built = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-not-plain-cli-')));
    const home = path.join(built, 'cli');
    const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    execFileSync(process.execPath, [compiler, '-p', PACKAGE, '--outDir', path.join(home, 'dist'), '--declaration', 'false', '--declarationMap', 'false']);
    fs.copyFileSync(path.join(PACKAGE, 'package.json'), path.join(home, 'package.json'));
    // The dependencies can be in the package's own folder and in that of the workspace
    for (const [modules, link] of [[path.join(PACKAGE, 'node_modules'), home], [path.resolve(PACKAGE, '../node_modules'), built]]) {
      if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(link, 'node_modules'));
    }
  }, 120_000);

  afterAll(() => {
    fs.rmSync(built, { recursive: true, force: true });
  });

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-not-plain-')));
    planDir = path.join(root, '.fractary', 'faber', 'runs', PLAN);
    planPath = path.join(planDir, 'plan.json');
    fs.mkdirSync(planDir, { recursive: true });
    for (const args of [['init', '-q'], ['-c', 'user.name=Jo', '-c', 'user.email=jo@acme.invalid', 'commit', '-q', '--allow-empty', '-m', 'first']]) {
      execFileSync('git', args, { cwd: root });
    }
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** What a process says, which is killed when it waits */
  function inChild(...args: string[]) {
    const { signal, status, stdout, stderr } = spawnSync(process.execPath, args, {
      cwd: root, encoding: 'utf-8', timeout: LIMIT_MS, killSignal: 'SIGKILL',
      env: { ...process.env, FABER_RUNS_SAVE: 'local', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' },
    });
    // A signal here says that it waited
    expect({ signal, out: signal && stdout }).toEqual({ signal: null, out: null });
    return { status, stdout, stderr };
  }
  const faber = (...args: string[]) => inChild(path.join(built, 'cli', 'dist', 'index.js'), ...args);

  /** A plan whose build phase runs these commands, each in a step of its own */
  function writePlan(...commands: string[]): void {
    const off = { enabled: false, steps: [] };
    const steps = commands.map((command, i) => ({ id: `step-${i + 1}`, name: `Step ${i + 1}`, prompt: `!${command}` }));
    fs.writeFileSync(planPath, JSON.stringify({
      id: PLAN,
      source: { work_id: '7' },
      items: [{ work_id: '7' }],
      workflow: { id: 'quick', phases: { frame: off, architect: off, build: { enabled: true, steps }, evaluate: off, release: off } },
    }));
  }
  /** As a step's shell finds the log: the run's folder has its start time as its name */
  const LOGS = `.fractary/faber/runs/${PLAN}/*/events.jsonl`;
  const pipe = (file: string) => {
    fs.rmSync(file, { force: true });
    execFileSync('mkfifo', [file]);
  };
  const isPipe = (file: string) => fs.lstatSync(file).isFIFO();
  /** The one run of the plan */
  function run() {
    const [name, ...others] = fs.readdirSync(planDir).filter((each) => each.startsWith('state-'));
    expect(others).toEqual([]);
    const suffix = name.slice('state-'.length, -'.json'.length);
    const [statePath, log] = [path.join(planDir, name), path.join(planDir, suffix, 'events.jsonl')];
    return { runId: `${PLAN}-run-${suffix}`, statePath, log, state: () => JSON.parse(fs.readFileSync(statePath, 'utf-8')) };
  }
  /** A run that stopped in its second step, and would complete now */
  function stopped() {
    writePlan('true', 'test -e fixed');
    expect(faber('workflow-execute', planPath).status).toBe(1);
    fs.writeFileSync(path.join(root, 'fixed'), '');
    return run();
  }

  describe('the event log', () => {
    it('that a step replaced with a pipe does not hold the run up', () => {
      writePlan(`log=$(echo ${LOGS}) && rm "$log" && mkfifo "$log"`, 'true');
      const { status, stdout } = faber('workflow-execute', planPath, '--json');
      expect(status).toBe(0);
      const { data: result } = JSON.parse(stdout);
      expect(result.run_status).toBe('completed');
      expect(result.warnings.filter((warning: string) => warning.includes('(events.jsonl)'))).toHaveLength(1);
      expect(run().state()).toMatchObject({ status: 'completed', steps_completed: ['build:step-1', 'build:step-2'] });
      expect(isPipe(run().log)).toBe(true);
    });

    it('that a step replaced with a link gets no line, nor does what the link leads to', () => {
      fs.writeFileSync(path.join(root, 'notes.txt'), 'mine\n');
      writePlan(`ln -sf ${path.join(root, 'notes.txt')} ${LOGS}`, 'true');
      expect(faber('workflow-execute', planPath).status).toBe(0);
      expect(run().state().status).toBe('completed');
      expect(fs.readFileSync(path.join(root, 'notes.txt'), 'utf-8')).toBe('mine\n');
      expect(fs.lstatSync(run().log).isSymbolicLink()).toBe(true);
    });

    it('that lacks lines says so once a step has taken the pipe away', () => {
      writePlan(`log=$(echo ${LOGS}) && mv "$log" kept && mkfifo "$log"`, `mv -f kept "$(echo ${LOGS})"`, 'true');
      expect(faber('workflow-execute', planPath).status).toBe(0);
      const events = fs.readFileSync(run().log, 'utf-8').trimEnd().split('\n').map((line) => JSON.parse(line));
      const at = events.findIndex((event) => event.metadata?.code === 'events_not_written');
      expect(events.slice(at - 1, at + 2).map(({ type, step }) => [type, step])).toEqual([['step_start', 'step-1'], ['warning', undefined], ['step_complete', 'step-2']]);
      expect(events.map((event) => event.event_id)).toEqual(events.map((_event, i) => i + 1));
    });

    it('that is a pipe does not hold up a run that is resumed', () => {
      const { runId, log, state } = stopped();
      pipe(log);
      expect(faber('workflow-execute', '--resume', runId).status).toBe(0);
      expect(state().status).toBe('completed');
      expect(isPipe(log)).toBe(true);
    });
  });

  describe('the plan', () => {
    const refusal = () => `Error: ${planPath} is not a plain file`;

    it('that is a pipe is refused before the run has a record', () => {
      pipe(planPath);
      const { status, stderr } = faber('workflow-execute', planPath);
      expect(status).toBe(1);
      expect(stderr.trim()).toBe(refusal());
      expect(fs.readdirSync(planDir)).toEqual(['plan.json']);
    });

    it('that is a pipe is refused when the run is resumed, and the record stays', () => {
      const { runId, statePath, log } = stopped();
      const record = () => [statePath, log].map((file) => fs.readFileSync(file, 'utf-8'));
      const before = record();
      pipe(planPath);
      for (const args of [[], ['--restore'], ['--dry-run']]) {
        const { status, stderr } = faber('workflow-execute', '--resume', runId, ...args);
        expect(status).toBe(1);
        expect(stderr.trim()).toBe(refusal());
      }
      expect(record()).toEqual(before);
    });

    it('that is a link to a pipe is refused', () => {
      const other = path.join(root, 'other');
      pipe(other);
      fs.symlinkSync(other, planPath);
      const { status, stderr } = faber('workflow-execute', planPath);
      expect([status, stderr.trim()]).toEqual([1, refusal()]);
    });

    it('that is a link to a plain file is followed', () => {
      writePlan('true');
      fs.renameSync(planPath, path.join(root, 'plan-7.json'));
      fs.symlinkSync(path.join(root, 'plan-7.json'), planPath);
      expect(faber('workflow-execute', planPath).status).toBe(0);
      expect(run().state().status).toBe('completed');
    });

    it('that is a pipe is not taken for an existing plan', () => {
      pipe(planPath);
      const module = pathToFileURL(path.join(built, 'cli', 'dist', 'commands', 'plan', 'existing-plan.js')).href;
      const { stdout } = inChild('--input-type=module', '-e', `
        import { hasExistingPlan } from ${JSON.stringify(module)};
        await hasExistingPlan(${JSON.stringify(planPath)}, '7').then(console.log, (error) => console.log(error.message));`);
      expect(stdout.trim()).toBe(`Could not read the existing plan at ${planPath}: ${planPath} is not a plain file`);
    });
  });

  describe('the state file that is a pipe', () => {
    it('is refused when the run is resumed', () => {
      const { runId, statePath } = stopped();
      pipe(statePath);
      const { status, stderr } = faber('workflow-execute', '--resume', runId);
      expect(status).toBe(1);
      expect(stderr).toContain(statePath);
    });

    it.each([
      ['run-inspect --run-id', 1, (file: string) => `Run state not found: ${file}`],
      ['runs verify-complete', 2, (file: string) => `Error: ${file} is not a plain file`],
    ] as const)('is no state that %s can read', (command, code, says) => {
      const { runId, statePath } = stopped();
      pipe(statePath);
      expect(faber(...command.split(' '), runId)).toMatchObject({ status: code, stderr: expect.stringContaining(says(statePath)) });
    });

    it.each([
      ['run-inspect', 'No workflows found'],
      ['run-inspect --work-id 7', 'No active workflow for work item #7'],
      [`workflow-execute .fractary/faber/runs/${PLAN}/plan.json`, 'Run: '],
    ])('is passed over by %s', (command, says) => {
      const { statePath } = stopped();
      pipe(statePath);
      expect(faber(...command.split(' '))).toMatchObject({ status: 0, stdout: expect.stringContaining(says) });
    });
  });

  it('does not hold up runs fetch, whichever it is', () => {
    const { runId, statePath, log } = stopped();
    const remote = path.join(root, 'remote.git');
    const ref = `refs/faber/runs/${runId}`;
    execFileSync('git', ['init', '-q', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: root });
    execFileSync('git', ['push', '-q', 'origin', ref], { cwd: root, stdio: 'ignore' });
    for (const file of [planPath, statePath, log]) pipe(file);
    expect(faber('runs', 'fetch', '--list')).toMatchObject({ status: 0, stdout: `${runId}: here, and the same\n` });
    execFileSync('git', ['update-ref', '-d', ref], { cwd: root });
    expect(faber('runs', 'fetch')).toMatchObject({ status: 0, stdout: `${runId}: new here\n` });
  });
});
