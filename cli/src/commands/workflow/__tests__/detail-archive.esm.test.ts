/**
 * The detail of a run that the real workflow-execute command made can be read
 * from the storage that the project names, after the run's root is gone. None of
 * it can be staged, and what the record says of it matches the schemas.
 *
 * The steps are shell commands, and sessions of a fake Agent SDK: no model is
 * called. Storage is core's, in a local folder.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { jest } from '@jest/globals';
import Ajv from 'ajv';
import { createStorage } from '@fractary/core/file';
import { getPlanPath, loadEvalSuite, runEvalSuite, setAgentSdkLoader } from '@fractary/faber';
import { AnthropicClient } from '../../../lib/anthropic-client.js';
import { createWorkflowExecuteCommand } from '../index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const MARKER = 'purple-walrus';

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'));
const ajv = new Ajv({ strict: true, allowUnionTypes: true, validateFormats: false });
const validateState = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'state.schema.json')));
const validateEvent = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'event.schema.json')));

/** Read a run's two files, and check both against their schemas */
function readRecord(statePath: string, eventsPath: string) {
  const state = readJson(statePath);
  validateState(state);
  expect(validateState.errors ?? null).toBeNull();
  const events = fs.readFileSync(eventsPath, 'utf-8').trimEnd().split('\n').map((line) => JSON.parse(line));
  for (const event of events) {
    validateEvent(event);
    expect({ event, errors: validateEvent.errors ?? null }).toEqual({ event, errors: null });
  }
  return { state, events, text: fs.readFileSync(statePath, 'utf-8') + fs.readFileSync(eventsPath, 'utf-8') };
}

describe('the detail of a run', () => {
  const originalCwd = process.cwd();
  let savedEnv: NodeJS.ProcessEnv;
  let dir: string;
  let root: string;
  let store: string;

  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf-8' });

  beforeEach(() => {
    // The machine's own ignore rules must not decide a test
    savedEnv = { ...process.env };
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-cli-archive-')));
    root = path.join(dir, 'root');
    store = path.join(dir, 'store');
    fs.mkdirSync(root);
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
    process.chdir(root);
    jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    setAgentSdkLoader(() => Promise.resolve({
      query: () => (async function* () {
        yield { type: 'assistant', message: { role: 'assistant', content: `The word is ${MARKER}` } };
        yield { type: 'result', subtype: 'success', result: '{"status":"success","message":"m"}' };
      })(),
    }));
  });

  afterEach(() => {
    setAgentSdkLoader(undefined);
    jest.restoreAllMocks();
    process.chdir(originalCwd);
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A shell step that prints the marker, an agent step, and a last step that the caller chooses */
  async function writePlan(last = '!true', autonomy?: unknown): Promise<string> {
    const workflow = {
      id: 'archives',
      phases: {
        build: {
          enabled: true,
          steps: [
            { id: 'compile', name: 'Compile', prompt: `!echo ${MARKER}` },
            { id: 'implement', name: 'Implement', prompt: `Implement {work_id}, and say ${MARKER}` },
          ],
        },
        release: { enabled: true, steps: [{ id: 'ship', name: 'Ship', prompt: last }] },
      },
      ...(autonomy !== undefined && { autonomy }),
    };
    const workflows = path.join(root, '.fractary', 'faber', 'workflows');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, 'archives.json'), JSON.stringify(workflow));
    const plan = await new AnthropicClient({}).generatePlan({
      workflow: 'archives', issueTitle: 'Add an export button', issueDescription: '', issueNumber: 7, branch: { name: 'feature/7', status: 'new' },
    });
    const planPath = getPlanPath(plan.id, root);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
    return planPath;
  }

  const configure = (basePath: string, name = 'run-detail') => fs.writeFileSync(path.join(root, '.fractary', 'config.yaml'), [
    'faber:', '  runs:', `    detail_archive: ${name}`,
    'file:', '  schema_version: "2.0"', '  handlers:', '    run-detail:', '      type: local', '      local:', `        base_path: ${basePath}`, '',
  ].join('\n'));

  const execute = (planPath: string, ...options: string[]) =>
    createWorkflowExecuteCommand().parseAsync([planPath, ...options], { from: 'user' });
  const printed = (): string[] => jest.mocked(console.log).mock.calls.map((call) => call.join(' '));

  /** The record of the plan's one run */
  function record(planPath: string) {
    const folder = path.dirname(planPath);
    const [file, ...others] = fs.readdirSync(folder).filter((name) => name.startsWith('state-'));
    expect(others).toEqual([]);
    const suffix = file.slice('state-'.length, -'.json'.length);
    const read = readRecord(path.join(folder, file), path.join(folder, suffix, 'events.jsonl'));
    return { ...read, suffix, detail: path.join(folder, suffix, 'detail') };
  }
  const stops = (events: any[]) => events.flatMap((event) => event.metadata?.detail_archive ?? []);
  const refusals = (events: any[]) => events.filter((event) => event.metadata?.code === 'detail_not_archived').map((event) => event.metadata.reason);

  it('is read back from storage after the run\'s root is deleted', async () => {
    const planPath = await writePlan('!test -e fixed');
    configure('../store');
    await execute(planPath);
    const { state, events, suffix, text } = record(planPath);
    expect(state.status).toBe('failed');
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain(dir);
    const attempt = (phase: string, step: string) => ({ phase, step, attempt: 1, archived: true });
    expect(stops(events)).toEqual([{
      storage: 'run-detail', archived: true, files: 3,
      attempts: [attempt('build', 'compile'), attempt('build', 'implement'), attempt('release', 'ship')],
    }]);
    expect(state.phases.build.steps.implement.detail).toEqual({ archived: true, storage: 'run-detail' });
    expect(printed().filter((line) => line.includes('Detail:'))).toEqual([expect.stringMatching(/archived to run-detail \(3 files sent\)/)]);

    process.chdir(originalCwd);
    fs.rmSync(root, { recursive: true });

    const storage = createStorage({ type: 'local', basePath: store });
    const key = `runs/${state.plan_id}/${suffix}/detail/steps`;
    expect(await storage.read(`${key}/build.compile.1/output.txt`)).toBe(MARKER);
    const transcript = (await storage.read(`${key}/build.implement.1/transcript.jsonl`) ?? '').trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(transcript.map((line) => line.type)).toEqual(['user', 'assistant', 'result']);
    expect(transcript[0].message).toEqual({ role: 'user', content: `Implement 7, and say ${MARKER}` });
    expect(transcript[1].message.content).toBe(`The word is ${MARKER}`);
  });

  it('is archived at a stop for approval and after the resume', async () => {
    const planPath = await writePlan('!true', { level: 'guarded', require_approval_for: ['ship'] });
    configure(store);
    await execute(planPath);
    const waiting = record(planPath);
    expect(waiting.events.slice(-2).map((event) => event.type)).toEqual(['approval_request', 'checkpoint']);
    await execute(planPath, '--resume', waiting.state.run_id, '--approve', 'ship');
    const { state, events } = record(planPath);
    expect(state.status).toBe('completed');
    expect(stops(events).map(({ files, archived }) => ({ files, archived }))).toEqual([{ files: 2, archived: true }, { files: 1, archived: true }]);
    expect(events.at(-1)).toMatchObject({ type: 'checkpoint', source: 'runner' });
  });

  it.each([['.'], ['-A']])('is never staged by git add %s, with no ignore rule in the project', async (what) => {
    const planPath = await writePlan();
    configure(store);
    await execute(planPath);
    const { detail } = record(planPath);
    fs.mkdirSync(path.join(detail, 'notes'));
    fs.writeFileSync(path.join(detail, 'notes', '001-warning.json'), '{}');
    expect(fs.existsSync(path.join(detail, '.archive.json'))).toBe(true);
    expect(fs.existsSync(path.join(detail, 'steps', 'build.implement.1', 'transcript.jsonl'))).toBe(true);

    git('add', what);
    const staged = git('diff', '--cached', '--name-only').trim().split('\n');
    expect(staged.filter((file) => file.includes('/detail/'))).toEqual([]);
    expect(staged.some((file) => file.endsWith('events.jsonl'))).toBe(true);
    expect(execFileSync('git', ['grep', '--cached', '-l', MARKER], { cwd: root, encoding: 'utf-8' }).trim().split('\n').every((file) => /plan\.json|workflows/.test(file))).toBe(true);
  });

  it('is not sent to a folder in the work tree that git does not ignore', async () => {
    const planPath = await writePlan();
    configure('archive');
    await execute(planPath);
    const { state, events } = record(planPath);
    expect(state.status).toBe('completed');
    expect(refusals(events)).toEqual(['local_source_not_ignored']);
    expect(state.phases.build.steps.compile.detail).toEqual({ archived: false, storage: 'run-detail' });
    expect(fs.existsSync(path.join(root, 'archive'))).toBe(false);
    expect(printed().filter((line) => line.includes('Detail:'))).toEqual([expect.stringContaining('not archived')]);
  });

  it('stays on the machine, without a warning, when nothing is configured', async () => {
    const planPath = await writePlan();
    await execute(planPath);
    const { state, events } = record(planPath);
    expect(events.filter((event) => event.type === 'warning')).toEqual([]);
    expect(stops(events)).toEqual([{ storage: null, archived: false, files: 0 }]);
    expect(state.phases.build.steps.compile.detail).toEqual({ archived: false, storage: null });
    expect(printed().filter((line) => line.includes('Detail:'))).toHaveLength(1);
  });

  it('prints nothing beside the result with --json', async () => {
    const planPath = await writePlan();
    configure(store);
    await execute(planPath, '--json');
    expect(JSON.parse(printed().join('\n'))).toMatchObject({ status: 'success', data: { run_status: 'completed' } });
  });

  it.each([
    ['markup', `"<b>${MARKER}</b>"`, 'source_name_form'],
    ['a sentence', `Tell ${MARKER} that it passed`, 'source_name_form'],
    ['a path', `/home/${MARKER}/store`, 'source_name_form'],
    ['an address', `s3://${MARKER}/store`, 'source_name_form'],
    ['a list', `[${MARKER}]`, 'source_name_form'],
    ['a number', '7', 'source_name_form'],
    ['a name that is not there', 'other', 'source_not_found'],
  ])('has no text in the record from a storage name that is %s', async (_label, name, reason) => {
    const planPath = await writePlan();
    configure(store, name);
    await execute(planPath);
    const { state, events, text } = record(planPath);
    expect(state.status).toBe('completed');
    expect(refusals(events)).toEqual([reason]);
    expect(text).not.toContain(MARKER);
    expect(fs.existsSync(store)).toBe(false);
  });

  it.each([
    ['a type', `{type: "${MARKER}"}`, 'source_not_usable'],
    ['a bucket of the wrong type', `{type: s3, bucket: [${MARKER}]}`, 'source_not_usable'],
    ['a bucket whose package is missing', `{type: s3, bucket: ${MARKER}, prefix: /home/${MARKER}}`, 'write_failed'],
    // Its error message names the path
    ['a folder that is a file', `{type: local, local: {base_path: ${REPO_ROOT}/package.json/${MARKER}}}`, 'write_failed'],
  ])('has no text in the record from the handler\'s config: %s', async (_label, handler, reason) => {
    const planPath = await writePlan();
    fs.writeFileSync(path.join(root, '.fractary', 'config.yaml'),
      `faber:\n  runs:\n    detail_archive: run-detail\nfile:\n  handlers:\n    run-detail: ${handler.replace(REPO_ROOT, dir)}\n`);
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    await execute(planPath);
    const { state, events, text } = record(planPath);
    expect(state.status).toBe('completed');
    expect(refusals(events)).toEqual([reason]);
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain(dir);
  });

  it('of an eval trial is not archived', async () => {
    fs.mkdirSync(path.join(root, '.fractary'));
    configure(store);
    const suite = loadEvalSuite(path.join(REPO_ROOT, 'evals', 'fixtures'), ['greet']);
    const { trials } = await runEvalSuite(suite, { trials: 1, outputDir: path.join(dir, 'results'), workDir: path.join(dir, 'work') });
    const artifacts = trials[0].artifacts_dir ?? '';
    const { events } = readRecord(path.join(artifacts, 'state.json'), path.join(artifacts, 'events.jsonl'));
    expect(stops(events)).toEqual([{ storage: null, archived: false, files: 0 }]);
    expect(refusals(events)).toEqual([]);
    expect(fs.existsSync(store)).toBe(false);
  }, 60_000);
});
