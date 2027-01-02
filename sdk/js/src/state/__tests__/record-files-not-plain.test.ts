/**
 * @fractary/faber - Record Files That Are Not Plain Tests
 *
 * A step of a run can put a named pipe in the place of the run's plan, state file or
 * event log. No reader of the record waits on it.
 *
 * To open a pipe can block the whole process, and no time limit of jest ends that. So
 * the code runs in a process of its own, which is killed when it waits.
 */

import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FIXTURES = path.resolve(PACKAGE, '../../evals/fixtures');
const PLAN = 'acme-widgets-7';
const SUFFIX = '2030-03-04T10-00-00Z';
const RUN_ID = `${PLAN}-run-${SUFFIX}`;
const AT = '2030-03-04T10:00:00.000Z';
const LIMIT_MS = 10_000;

/** Windows has no named pipes in its file system */
const describeWithPipes = process.platform === 'win32' ? describe.skip : describe;

describeWithPipes('a named pipe in the place of a file of the record', () => {
  /** This package as JavaScript, which a process without jest can load. The build may not be there */
  let built: string;
  let dir: string;
  let planDir: string;
  let statePath: string;
  let log: string;

  beforeAll(() => {
    built = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-not-plain-sdk-')));
    const home = path.join(built, 'sdk', 'js');
    const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    execFileSync(process.execPath, [compiler, '-p', PACKAGE, '--outDir', path.join(home, 'dist'), '--declaration', 'false', '--declarationMap', 'false', '--sourceMap', 'false']);
    fs.copyFileSync(path.join(PACKAGE, 'package.json'), path.join(home, 'package.json'));
    // The dependencies can be in the package's own folder and in that of the workspace
    for (const [modules, link] of [[path.join(PACKAGE, 'node_modules'), home], [path.resolve(PACKAGE, '../../node_modules'), built]]) {
      if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(link, 'node_modules'));
    }
  }, 120_000);

  afterAll(() => {
    fs.rmSync(built, { recursive: true, force: true });
  });

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-not-plain-')));
    planDir = path.join(dir, '.fractary', 'faber', 'runs', PLAN);
    statePath = path.join(planDir, `state-${SUFFIX}.json`);
    log = path.join(planDir, SUFFIX, 'events.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** What the code gives to `say`. The names of a module's exports come from `from` */
  function inChild(module: string, names: string, code: string): unknown {
    const url = JSON.stringify(`file://${path.join(built, 'sdk', 'js', 'dist', module)}`);
    const script = `
      import fs from 'fs';
      import { execFileSync } from 'child_process';
      import { ${names} } from ${url};
      const say = (value) => process.stdout.write(JSON.stringify(value));
      const pipe = (file) => { fs.rmSync(file, { force: true }); execFileSync('mkfifo', [file]); };
      const thrown = async (run) => { try { await run(); } catch (error) { return error.reason ?? error.message; } };
      const [planDir, statePath, log] = ${JSON.stringify([planDir, statePath, log])};
      ${code}`;
    const { signal, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: dir, encoding: 'utf-8', timeout: LIMIT_MS, killSignal: 'SIGKILL', env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' },
    });
    // A signal here says that it waited
    expect({ signal, stderr }).toEqual({ signal: null, stderr: '' });
    return JSON.parse(stdout);
  }

  const isPipe = (file: string): boolean => fs.lstatSync(file).isFIFO();
  const line = (id: number, type: string, metadata?: unknown): string =>
    JSON.stringify({ event_id: id, type, timestamp: AT, run_id: RUN_ID, source: 'runner', metadata });
  const writeState = (suffix = SUFFIX): void => fs.writeFileSync(path.join(planDir, `state-${suffix}.json`), JSON.stringify({
    run_id: `${PLAN}-run-${suffix}`, plan_id: PLAN, work_id: '7', status: 'paused', phases: {}, steps_completed: [], started_at: AT, updated_at: AT,
  }));

  describe('of the event log', () => {
    const LOG = `
      const failures = [];
      const open = () => { const log_ = new RunEventLog(log, ${JSON.stringify(RUN_ID)}); log_.onWriteFailure = (error) => failures.push(String(error)); return log_; };
      const append = (to, ...types) => types.forEach((type) => to.append({ type }, ${JSON.stringify(AT)}));`;

    it('loses the lines that came meanwhile, with one warning, and the next log says so', () => {
      const failures = inChild('state/run-events.js', 'RunEventLog', `${LOG}
        const events = open();
        append(events, 'workflow_start');
        pipe(log);
        append(events, 'phase_start', 'phase_complete');
        if (!fs.lstatSync(log).isFIFO()) throw new Error('The pipe is gone');
        fs.rmSync(log);
        append(events, 'checkpoint');
        say(failures);`);
      expect(failures).toHaveLength(1);
      expect(fs.readFileSync(log, 'utf-8').split('\n')).toEqual([
        line(1, 'workflow_start'), line(2, 'warning', { code: 'events_not_written' }), line(3, 'checkpoint'), '',
      ]);
    });

    it.each<[string, () => void]>([
      ['the pipe', (): void => void execFileSync('mkfifo', [log])],
      ['a link to one', (): void => {
        execFileSync('mkfifo', [path.join(dir, 'pipe')]);
        fs.symlinkSync(path.join(dir, 'pipe'), log);
      }],
    ])('does not hold up a run that is resumed, and %s stays', (_label, prepare) => {
      prepare();
      const before = fs.lstatSync(log).ino;
      expect(inChild('state/run-events.js', 'RunEventLog', `${LOG}
        append(open(), 'workflow_resumed', 'checkpoint');
        say(failures);`)).toHaveLength(1);
      expect(fs.lstatSync(log).ino).toBe(before);
    });
  });

  describe('of the state file', () => {
    it('is no state that can be loaded', () => {
      execFileSync('mkfifo', [statePath]);
      expect(inChild('state/run-state.js', 'RunStateStore', `say(await thrown(() => RunStateStore.load(planDir, ${JSON.stringify(RUN_ID)})));`))
        .toBe(`${statePath} is not a plain file`);
      expect(isPipe(statePath)).toBe(true);
    });

    it('is passed over in a list of runs', () => {
      execFileSync('mkfifo', [statePath]);
      writeState('2030-03-05T10-00-00Z');
      expect(inChild('state/run-state.js', 'RunStateStore', `
        const ids = (states) => states.map((state) => state.run_id);
        say([ids(RunStateStore.listForPlan(planDir)), ids(RunStateStore.listAll(planDir + '/..'))]);`))
        .toEqual([[`${PLAN}-run-2030-03-05T10-00-00Z`], [`${PLAN}-run-2030-03-05T10-00-00Z`]]);
    });

    it('counts as what the store holds, like one that cannot be read', () => {
      writeState();
      expect(inChild('state/run-state.js', 'RunStateStore', `
        const store = RunStateStore.load(planDir, ${JSON.stringify(RUN_ID)});
        pipe(statePath);
        say(store.isOnDisk());`)).toBe(true);
    });
  });

  it.each<[string, string | null, string | null]>([
    // Beside a state that goes on, the plan is the start's to refuse
    ['plan.json', null, null],
    ['plan.json, without a state', 'plan_differs', 'plan_differs'],
    [`state-${SUFFIX}.json`, 'record_not_readable', 'record_not_readable'],
    [`${SUFFIX}/events.jsonl`, null, 'not_written'],
  ])('does not hold up a restore: %s', (label, resumed, replaced) => {
    const [name, without] = label.split(', without a ');
    const answers = inChild('index.js', 'ExecutorRegistry, RunStateStore, WorkflowExecutor, restoreRun', `
      for (const args of [['init', '-q'], ['-c', 'user.name=Jo', '-c', 'user.email=jo@acme.invalid', 'commit', '-q', '--allow-empty', '-m', 'first']]) execFileSync('git', args);
      const off = { enabled: false, steps: [] };
      const phases = { frame: off, architect: off, build: { enabled: true, steps: [{ id: 'one', name: 'One', prompt: '!true' }, { id: 'two', name: 'Two', prompt: '!false' }] }, evaluate: off, release: off };
      fs.writeFileSync(planDir + '/plan.json', JSON.stringify({ id: ${JSON.stringify(PLAN)}, workflow: { id: 'made', phases } }));
      const runState = RunStateStore.create(planDir, { planId: ${JSON.stringify(PLAN)}, phases, workflowId: 'made' }, { now: () => new Date(${JSON.stringify(AT)}) });
      await new WorkflowExecutor(ExecutorRegistry.createDefault()).execute({ phases }, { workId: '7', workingDirectory: process.cwd(), runState, save: 'local' });
      pipe(planDir + '/' + ${JSON.stringify(name)});
      if (${without !== undefined}) fs.rmSync(statePath);
      const restore = (replace) => thrown(() => restoreRun({ runId: runState.runId, planDir, workingDirectory: process.cwd(), mode: 'local', replace }));
      say([await restore(false) ?? null, await restore(true) ?? null]);`);
    expect(answers).toEqual([resumed, replaced]);
    expect(isPipe(path.join(planDir, name))).toBe(true);
  }, 30_000);

  it.each([['events.jsonl', '*/*/events.jsonl'], ['state file', '*/state-*.json']])('ends an eval whose trial left one: %s', (_label, files) => {
    const suite = path.join(dir, 'suite');
    fs.cpSync(path.join(FIXTURES, 'repos', 'greet'), path.join(suite, 'repos', 'greet'), { recursive: true });
    const off = { enabled: false, steps: [] };
    fs.writeFileSync(path.join(suite, 'repos', 'greet', '.fractary', 'faber', 'workflows', 'quick.json'), JSON.stringify({
      id: 'quick', phases: { frame: off, architect: off, build: { enabled: true, steps: [{ id: 'one', name: 'One', prompt: '!true' }] }, evaluate: off, release: off },
    }));
    fs.mkdirSync(path.join(suite, 'task'));
    fs.writeFileSync(path.join(suite, 'suite.yaml'), 'trials: 1\n');
    // The answer key runs when the run has ended, and before its files are read
    fs.writeFileSync(path.join(suite, 'task', 'check.sh'), `for file in .fractary/faber/runs/${files}; do rm "$file" && mkfifo "$file"; done\n`);
    fs.writeFileSync(path.join(suite, 'task', 'task.yaml'), [
      'repo: { dir: ../repos/greet }',
      'work_item: { number: 1, title: Add a greet command }',
      'workflow: quick',
      'answer_key:',
      '  files: { tests/check.sh: check.sh }',
      '  commands: [sh tests/check.sh]',
    ].join('\n'));
    expect(inChild('index.js', 'loadEvalSuite, runEvalSuite', `
      say(await thrown(() => runEvalSuite(loadEvalSuite(${JSON.stringify(suite)}), { outputDir: ${JSON.stringify(path.join(dir, 'results'))} })) ?? null);`))
      .toMatch(/ is not a plain file$/);
  }, 30_000);
});
